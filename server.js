'use strict';
/*
 * «Небесный Дракончик» — онлайн до 5 игроков.
 * Авторитетный сервер: Node.js + WebSocket (ws), симуляция 30 раз/сек
 * (2 физических подшага по 1/60 — как кадры в исходной одиночной игре).
 * Клиент шлёт только ввод; позиции, HP, жизни, очки и рекорды считает сервер.
 * Физика перенесена из sky-dragon-record-reset.html (updatePhysics, spawnChunkAt):
 * пике с прижатыми крыльями, разгон, поворот от скорости до x1.9, комбо за
 * скольжение у земли, сальто назад/вперёд, мясо HP, кольца, бомбы, деревья,
 * HP drain, маркеры высоты. PIXELS_PER_METER=12, земля y=0, высота = -y/12.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const ALLOW_TEST_HOOKS = process.env.ALLOW_TEST_HOOKS === '1';
const MAX_PLAYERS = 5;
const TICK_MS = 1000 / 30;
const SUBSTEPS = 2; // физика 60 Гц подшагами, как кадры в одиночной игре (120 Гц ломало ощущение управления)
const RESPAWN_MS = 2000;
const START_LIVES = 5;
// Маленькое окно прощения при посадке (доля секунды): крылья раздвинуты
// перед землёй, но ввод ещё летит по сети — сервер ждёт его совсем чуть-чуть,
// прежде чем засчитать жёсткую посадку за прижатые крылья.
const LANDING_GRACE_MS = 180;
// Финал: у всех кончились жизни — показываем победителя и итоги, затем
// весь счёт и рекорды сбрасываются и начинается новая игра.
const GAME_OVER_MS = 7000;
// История чата комнаты хранится на сервере, пока комната открыта:
// перезаход/обновление страницы историю не стирает, новый игрок её видит.
const CHAT_HISTORY_LIMIT = 100;

// --- Константы исходной игры ---
const PIXELS_PER_METER = 12;
const GROUND_Y = 0;
const SKIM_ZONE_HEIGHT = 135;
const MAX_HP = 100;
const ALTITUDE_MARKERS = [500, 1000, 1500, 2000, 3000, 4000, 5000, 7500, 10000];
// Реальные id скинов из исходника (чёрно-золотой там 'obsidian');
// 'blackgold' принимаем как алиас и нормализуем в 'obsidian'.
const SKINS = ['fire', 'ice', 'emerald', 'cosmic', 'pink', 'obsidian'];
const SKIN_ALIASES = { blackgold: 'obsidian' };

const rooms = new Map(); // code -> room
const clients = new Set(); // все ws
let nextPlayerId = 1;

const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;

function normalizeAngle(rad) {
  let a = (rad + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}
function isUpsideDownOnBack(rad) {
  return Math.abs(normalizeAngle(rad)) > Math.PI * 0.62;
}
function sanitizeName(raw, lang) {
  const name = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
  return name || (lang === 'en' ? 'Dragon' : 'Дракончик');
}
function sanitizeSkin(raw) {
  const skin = SKIN_ALIASES[raw] || raw;
  return SKINS.includes(skin) ? skin : 'fire';
}
function makeCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 5; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  } while (rooms.has(code));
  return code;
}
function send(ws, obj) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* клиент отвалился */ }
  }
}

// --- Лобби: только публичные (свободные) комнаты, личные не видны ---
function lobbyMessage() {
  const list = [];
  for (const room of rooms.values()) {
    if (!room.public || room.players.size === 0) continue;
    const first = room.players.values().next().value;
    list.push({ code: room.code, creator: first.name, count: room.players.size, max: MAX_PLAYERS });
  }
  return { type: 'lobby', rooms: list };
}
function broadcastLobby() {
  const msg = lobbyMessage();
  for (const ws of clients) {
    if (!ws.room) send(ws, msg); // игрокам в комнате лобби не шлём, чтобы не сбивать экран игры
  }
}

// --- Мир комнаты (spawnChunkAt из исходника, объекты общие на всех) ---
function spawnChunkAt(room, baseX) {
  // Дуга кусочков мяса на косточке
  const arcHeightMeters = 14 + Math.random() * 210;
  const arcBaseY = -arcHeightMeters * PIXELS_PER_METER;
  const count = 2 + Math.floor(Math.random() * 3);
  const arcRadius = 70 + Math.random() * 95;
  for (let i = 0; i < count; i++) {
    const t = (i / Math.max(count - 1, 1)) * Math.PI;
    room.meats.push({
      id: room.nextObjId++, x: baseX + i * 95,
      y: Math.min(-55, arcBaseY - Math.sin(t) * arcRadius),
      radius: 20, prime: false
    });
  }
  // Высотный отборный кусок мяса
  if (Math.random() < 0.65) {
    const highMeters = 280 + Math.random() * 1600;
    room.meats.push({
      id: room.nextObjId++, x: baseX + 120 + Math.random() * 200,
      y: -highMeters * PIXELS_PER_METER, radius: 22, prime: true
    });
  }
  // Воздушное кольцо ускорения
  if (Math.random() < 0.42) {
    const ringMeters = 35 + Math.random() * 360;
    room.rings.push({
      id: room.nextObjId++, x: baseX + 180 + Math.random() * 140,
      y: -ringMeters * PIXELS_PER_METER, radius: 44,
      angle: -0.35 - Math.random() * 0.25
    });
  }
  // Бомбы в воздухе
  const bombCount = Math.random() < 0.65 ? 1 : 2;
  for (let b = 0; b < bombCount; b++) {
    const bombMeters = 32 + Math.random() * 440;
    const bx = baseX + 130 + Math.random() * 250;
    const by = -bombMeters * PIXELS_PER_METER;
    const tooClose = room.meats.some((m) => Math.hypot(m.x - bx, m.y - by) < 85);
    if (!tooClose) {
      room.bombs.push({ id: room.nextObjId++, x: bx, y: by, radius: 22 });
    }
  }
  // Пышные деревья на земле
  if (baseX - room.lastTreeX > 1350 && Math.random() < 0.5) {
    const treeX = baseX + 100 + Math.random() * 180;
    room.lastTreeX = treeX;
    const trunkHeight = 34 + Math.random() * 22;
    const canopyRadiusX = 36 + Math.random() * 18;
    const canopyRadiusY = 30 + Math.random() * 14;
    room.trees.push({
      id: room.nextObjId++, x: treeX,
      trunkWidth: 14 + Math.random() * 6,
      trunkHeight, canopyRadiusX, canopyRadiusY,
      totalHeight: trunkHeight + canopyRadiusY * 1.45,
      hitBy: new Set(), clearedBy: new Set()
    });
  }
}

function resetWorld(room) {
  room.meats = [];
  room.rings = [];
  room.bombs = [];
  room.trees = [];
  room.lastSpawnX = 400;
  room.lastTreeX = 1200;
  for (let x = 520; x < 3800; x += 400) spawnChunkAt(room, x);
  room.lastSpawnX = 3800;
}

function createRoom(isPublic) {
  const room = {
    code: makeCode(), public: isPublic, players: new Map(),
    meats: [], rings: [], bombs: [], trees: [],
    lastSpawnX: 400, lastTreeX: 1200, nextObjId: 1,
    tick: 0, events: [], gameOver: false, winner: null, gameOverAt: 0,
    chatHistory: [] // последние CHAT_HISTORY_LIMIT сообщений комнаты
  };
  resetWorld(room);
  rooms.set(room.code, room);
  return room;
}

function leaderX(room, except) {
  let best = null;
  for (const p of room.players.values()) {
    if (p === except || !p.alive) continue;
    if (best === null || p.x > best) best = p.x;
  }
  return best;
}

// Стартовая позиция как в startGame исходника: y=-280, vx=430, vy=-50, angle=-0.1
function placeAtStart(room, p, x) {
  p.x = x;
  p.y = -280;
  p.vx = 430;
  p.vy = -50;
  p.angle = -0.1;
  p.airSpinAccum = 0;
  p.pendingBackflips = 0;
  p.pendingFrontflips = 0;
  p.wasAirborne = false;
  p.tuckAmount = 0;
  p.tuckDuration = 0;
  p.wasDescendingInSkim = false;
  p.skimCooldown = 0;
  p.groundHitCooldown = 0;
  p.flashTimer = 0;
  p.tuckReleasedAt = 0;
  p.landingGrace = null;
}

function makePlayer(ws, name, skin) {
  return {
    id: nextPlayerId++, ws, name, skin,
    x: 0, y: -280, vx: 430, vy: -50, angle: -0.1,
    tuckAmount: 0, tuckDuration: 0,
    airSpinAccum: 0, pendingBackflips: 0, pendingFrontflips: 0,
    wasAirborne: false, wasDescendingInSkim: false,
    skimCooldown: 0, groundHitCooldown: 0, flashTimer: 0,
    hp: MAX_HP, lives: START_LIVES, alive: true, spectator: false,
    respawnAt: 0, score: 0, combo: 1, maxAlt: 0,
    recordAlt: 0, recordScore: 0, // рекорды комнаты: живут, пока комната открыта
    passedMarkers: new Set(),
    input: { left: false, right: false, tuck: false },
    tuckReleasedAt: 0, landingGrace: null,
    lastChatAt: 0
  };
}

function addScore(p, pts) {
  p.score += pts;
  if (p.score > p.recordScore) p.recordScore = p.score;
}

// code+params — главный путь: клиент сам собирает надпись на своём языке,
// поэтому в EN кириллица невозможна даже если text/textEn рассинхронятся.
// text/textEn оставлены для старых клиентов.
function pushEvent(room, kind, p, x, y, text, textEn, code, params) {
  room.events.push({ kind, code: code || kind, params: params || {}, playerId: p.id, x: r1(x), y: r1(y), text, textEn: textEn || text });
}

function pushChat(room, msg) {
  room.chatHistory.push(msg);
  if (room.chatHistory.length > CHAT_HISTORY_LIMIT) {
    room.chatHistory.splice(0, room.chatHistory.length - CHAT_HISTORY_LIMIT);
  }
  for (const p of room.players.values()) send(p.ws, msg);
}

function systemChat(room, text, textEn) {
  const msg = { type: 'chat', name: 'Система', nameEn: 'System', text, textEn: textEn || text, time: Date.now(), system: true };
  pushChat(room, msg);
}

// Все жизни кончились: победитель по очкам, при равенстве — по рекорду
// высоты, полное равенство — ничья. Итоги висят GAME_OVER_MS, потом сброс.
function finishGame(room) {
  if (room.gameOver || room.players.size === 0) return;
  const sorted = [...room.players.values()].sort((a, b) =>
    (Math.floor(b.score) - Math.floor(a.score)) ||
    (Math.floor(b.recordAlt) - Math.floor(a.recordAlt)));
  const top = sorted[0];
  const second = sorted[1];
  const draw = !!second &&
    Math.floor(second.score) === Math.floor(top.score) &&
    Math.floor(second.recordAlt) === Math.floor(top.recordAlt);
  room.gameOver = true;
  room.gameOverAt = Date.now();
  room.winner = {
    id: draw ? null : top.id,
    name: top.name,
    names: sorted.filter((p) =>
      Math.floor(p.score) === Math.floor(top.score) &&
      Math.floor(p.recordAlt) === Math.floor(top.recordAlt)).map((p) => p.name),
    score: Math.floor(top.score),
    recordAlt: Math.floor(top.recordAlt),
    draw
  };
  if (draw) {
    systemChat(room, `🏁 Игра окончена! 🤝 Ничья: ${room.winner.names.join(', ')} · ${room.winner.score} очков. Счёт сбросится, новая игра через ${GAME_OVER_MS / 1000} с.`,
      `🏁 Game over! 🤝 Draw: ${room.winner.names.join(', ')} · ${room.winner.score} pts. Score resets, new game in ${GAME_OVER_MS / 1000}s.`);
  } else {
    systemChat(room, `🏁 Игра окончена! 🏆 Победитель: ${top.name} · ${room.winner.score} очков. Счёт сбросится, новая игра через ${GAME_OVER_MS / 1000} с.`,
      `🏁 Game over! 🏆 Winner: ${top.name} · ${room.winner.score} pts. Score resets, new game in ${GAME_OVER_MS / 1000}s.`);
  }
}

function killPlayer(room, p, text, textEn, code) {
  if (!p.alive) return;
  p.landingGrace = null;
  p.alive = false;
  p.hp = 0;
  p.combo = 1;
  p.lives = Math.max(0, p.lives - 1);
  pushEvent(room, 'death', p, p.x, p.y, text, textEn, code || 'death');
  if (p.lives > 0) {
    p.respawnAt = Date.now() + RESPAWN_MS;
  } else {
    p.spectator = true;
    p.respawnAt = 0;
  }
  const allSpectators = room.players.size > 0 &&
    [...room.players.values()].every((pl) => pl.spectator);
  if (allSpectators) finishGame(room);
}

function damage(room, p, amount) {
  p.hp = Math.max(0, p.hp - amount);
  p.flashTimer = 0.4;
  if (p.hp <= 0) killPlayer(room, p, '💀 HP закончилось!', '💀 Out of HP!', 'hpOut');
}

function respawnPlayer(room, p) {
  const lx = leaderX(room, p);
  placeAtStart(room, p, lx === null ? p.x : lx);
  p.hp = MAX_HP;
  p.alive = true;
  p.spectator = false;
  p.respawnAt = 0;
  p.combo = 1;
  p.maxAlt = 0; // максимум высоты текущей жизни — с нуля
  pushEvent(room, 'respawn', p, p.x, p.y, '🐉 Снова в небе!', '🐉 Back in the sky!', 'respawn');
}

// Бонус чистого выхода из сальто (awardPendingTricks из исходника)
function awardPendingTricks(room, p) {
  const totalFlips = p.pendingBackflips + p.pendingFrontflips;
  p.airSpinAccum = 0;
  p.pendingBackflips = 0;
  p.pendingFrontflips = 0;
  if (totalFlips <= 0) return;
  const landingBonus = Math.round((totalFlips > 1 ? totalFlips * 90 : 100) * p.combo);
  addScore(p, landingBonus);
  p.combo = Math.min(p.combo + 1, 15);
  const spd = Math.hypot(p.vx, p.vy);
  const boostedSpd = Math.min(spd + 95 * totalFlips, 1480);
  const safeAngle = normalizeAngle(p.angle);
  const recoveryAngle = Math.abs(safeAngle) < 0.75 ? safeAngle : -0.15;
  p.vx = Math.cos(recoveryAngle) * boostedSpd;
  p.vy = Math.sin(recoveryAngle) * boostedSpd;
  pushEvent(room, 'flip', p, p.x, p.y - 44, `✨ ЧИСТЫЙ ВЫХОД! +${landingBonus}`, `✨ CLEAN EXIT! +${landingBonus}`, 'cleanExit', { bonus: landingBonus });
}

// Мягкое скольжение по земле (бонус и комбо) — общий путь обычной посадки
// и посадки, прощённой окном задержки.
function softGroundSkim(room, p) {
  if (p.skimCooldown <= 0) {
    p.skimCooldown = 0.5;
    p.combo = Math.min(p.combo + 1, 15);
    const bonusPts = 120 * p.combo;
    addScore(p, bonusPts);
    p.vx = Math.min(p.vx * 1.15 + 90, 1400);
    pushEvent(room, 'skim', p, p.x, p.y - 35,
      `Скольжение! +${bonusPts} (x${p.combo})`,
      `Skimming! +${bonusPts} (x${p.combo})`,
      'skim', { bonus: bonusPts, combo: p.combo });
  }
}

// Жёсткая посадка: комбо сброс, скорость режется, -20 HP.
function roughGroundHit(room, p) {
  p.combo = 1;
  p.vx = Math.max(p.vx * 0.52, 230);
  p.vy = -210;
  p.angle = -0.18;
  if (p.groundHitCooldown <= 0) {
    p.groundHitCooldown = 0.65;
    pushEvent(room, 'ground', p, p.x, p.y - 42, 'Жёсткая посадка! -20 HP', 'Rough landing! -20 HP', 'roughLanding', { hp: 20 });
    damage(room, p, 20);
  }
}

// Вердикт по отложенной посадке: крылья раздвинуты (ввод успел дойти в окно
// LANDING_GRACE_MS после касания земли) — мягкое скольжение; окно вышло, а
// крылья всё ещё прижаты — жёсткая посадка как раньше.
function resolveLandingGrace(room, p) {
  const grace = p.landingGrace;
  if (!grace) return;
  if (!p.input.tuck && p.tuckReleasedAt && p.tuckReleasedAt <= grace.until) {
    p.landingGrace = null;
    softGroundSkim(room, p);
  } else if (Date.now() > grace.until) {
    p.landingGrace = null;
    roughGroundHit(room, p);
  }
}

// Физика одного дракона — построчный перенос updatePhysics из исходника
function updatePlayer(room, p, dt) {
  const keys = p.input;
  const hpDrainRate = keys.tuck ? 2.45 : 1.75;
  p.hp = Math.max(0, p.hp - hpDrainRate * dt);
  if (p.hp <= 0) { killPlayer(room, p, '💀 HP закончилось!', '💀 Out of HP!', 'hpOut'); return; }

  if (p.skimCooldown > 0) p.skimCooldown -= dt;
  if (p.groundHitCooldown > 0) p.groundHitCooldown -= dt;
  if (p.flashTimer > 0) p.flashTimer -= dt;
  resolveLandingGrace(room, p);
  if (!p.alive) return;

  const targetTuck = keys.tuck ? 1 : 0;
  p.tuckAmount += (targetTuck - p.tuckAmount) * Math.min(dt * 11, 1);
  if (keys.tuck) p.tuckDuration += dt;
  else p.tuckDuration = Math.max(0, p.tuckDuration - dt * 2.5);

  // Чем больше скорость, тем резче поворот: потолок x1.9
  const turnSpeed = Math.hypot(p.vx, p.vy);
  const speedT = Math.min(1, Math.max(0, (turnSpeed - 380) / 900));
  const speedTurnBoost = 1 + 0.9 * Math.pow(speedT, 1.1);
  const turnRate = (2.95 - p.tuckAmount * 0.4) * (1 + p.tuckAmount * 0.25) * speedTurnBoost;
  let deltaAngle = 0;
  if (keys.left) deltaAngle -= turnRate * dt;
  if (keys.right) deltaAngle += turnRate * dt;
  p.angle += deltaAngle;

  const distToGround = GROUND_Y - p.y;
  const isInAir = distToGround > 22;
  if (isInAir) {
    p.wasAirborne = true;
    p.airSpinAccum += deltaAngle;
    const fullTurn = Math.PI * 2;
    while (p.airSpinAccum <= -fullTurn) {
      p.airSpinAccum += fullTurn;
      p.pendingBackflips++;
      const flipPts = Math.round(320 * p.combo);
      addScore(p, flipPts);
      pushEvent(room, 'flip', p, p.x, p.y - 36, `🔄 САЛЬТО НАЗАД! +${flipPts}`, `🔄 BACKFLIP! +${flipPts}`, 'backflip', { bonus: flipPts });
    }
    while (p.airSpinAccum >= fullTurn) {
      p.airSpinAccum -= fullTurn;
      p.pendingFrontflips++;
      const flipPts = Math.round(280 * p.combo);
      addScore(p, flipPts);
      pushEvent(room, 'flip', p, p.x, p.y - 36, `🔃 САЛЬТО ВПЕРЁД! +${flipPts}`, `🔃 FRONT FLIP! +${flipPts}`, 'frontflip', { bonus: flipPts });
    }
    const normAirAngle = Math.abs(normalizeAngle(p.angle));
    if ((p.pendingBackflips > 0 || p.pendingFrontflips > 0) &&
        normAirAngle < 0.42 && Math.abs(p.airSpinAccum) < 0.35) {
      awardPendingTricks(room, p);
    }
  } else {
    p.airSpinAccum = 0;
    p.pendingBackflips = 0;
    p.pendingFrontflips = 0;
    p.wasAirborne = false;
  }

  let speed = Math.hypot(p.vx, p.vy);
  const dirX = Math.cos(p.angle);
  const dirY = Math.sin(p.angle);
  const baseGravity = 470;
  const tuckGravityPenalty = p.tuckAmount * (260 + Math.min(p.tuckDuration * 180, 420));
  const gravity = baseGravity + tuckGravityPenalty;
  p.vy += gravity * dt;

  if (p.tuckAmount > 0.5) {
    // Крылья прижаты: скорость выравнивается по носу, пике разгоняет
    const diveAlignment = 4.2 * dt;
    p.vx += (dirX * speed - p.vx) * diveAlignment;
    p.vy += (dirY * speed - p.vy) * diveAlignment;
    if (dirY > 0.08) {
      const diveBoost = dirY * 540 * p.tuckAmount * dt;
      p.vx += dirX * diveBoost;
      p.vy += dirY * diveBoost;
    }
    p.vx *= (1 - 0.06 * dt);
    p.vy *= (1 - 0.06 * dt);
  } else {
    const wingAlignment = 5.4 * (1 - p.tuckAmount * 0.5) * dt;
    const currentSpeed = Math.hypot(p.vx, p.vy);
    p.vx += (dirX * currentSpeed - p.vx) * wingAlignment;
    p.vy += (dirY * currentSpeed - p.vy) * wingAlignment;
    const lift = Math.min(p.vx * 0.55, 340) * (1 - p.tuckAmount);
    p.vy -= lift * dt;
    // На подъёме сопротивление воздуха меньше (0,10 вместо 0,22): разгон
    // после пике сохраняется дольше, скорость не тает сразу в наборе высоты.
    // Пике и снижение не меняются. Клиентское предсказание считает так же.
    const drag = (p.vy < 0 ? 0.10 : 0.22) * (1 - p.tuckAmount * 0.6);
    p.vx *= (1 - drag * dt);
    p.vy *= (1 - drag * dt);
  }

  if (p.vx < 195) p.vx += (195 - p.vx) * 3.0 * dt;
  speed = Math.hypot(p.vx, p.vy);
  const maxSpeed = 1480;
  if (speed > maxSpeed) {
    const ratio = maxSpeed / speed;
    p.vx *= ratio;
    p.vy *= ratio;
    speed = maxSpeed;
  }
  // Срыв на малой скорости: в одиночной нос клюёт вниз на 0,55 рад/с.
  // Онлайн коррекция к запаздывающему серверу раньше загоняла скорость
  // под порог, и клевок ощущался быстрее, чем в одиночной. Смягчаем:
  // 0,28 рад/с и не круче +24° — дракон выравнивается, а не клюёт дальше.
  if (speed < 270 && p.vy > 0 && !keys.left && !keys.right &&
      normalizeAngle(p.angle) < 0.42) {
    p.angle = Math.min(p.angle + 0.28 * dt, p.angle + (0.42 - normalizeAngle(p.angle)));
  }

  // Воздушная подушка у земли на скорости (идея Анжелики): чем быстрее
  // летит дракон, тем дальше от земли он держится и тем раньше начинается
  // скольжение. Работает только с раскрытыми крыльями и нормальным углом:
  // крутой нос в землю и прижатые крылья подушка не спасает. Клиентское
  // предсказание считает так же, иначе картинка спорила бы с сервером.
  const cushionAngleDeg = normalizeAngle(p.angle) * 180 / Math.PI;
  if (p.tuckAmount <= 0.55 && cushionAngleDeg <= 34 && p.vy > 0) {
    const sf = Math.min(1, Math.max(0, (speed - 450) / 750));
    if (sf > 0) {
      const dist = GROUND_Y - p.y;
      const cushionHeight = 30 + 50 * sf; // высота подушки: 30..80 px
      const zone = cushionHeight + 120;
      if (dist < zone) {
        const frac = Math.min(1, Math.max(0, (dist - cushionHeight) / 120));
        const capVy = 15 + 240 * frac; // у земли скорость снижения почти ноль
        if (p.vy > capVy) p.vy += (capVy - p.vy) * Math.min(1, (4 + 7 * sf) * dt);
        if (dist < cushionHeight) p.vy -= 30 * (cushionHeight - dist) * sf * dt;
        // Скорость снижения переходит в скорость вперёд: разгон не тает.
        const forwardVx = Math.sqrt(Math.max(0, speed * speed - p.vy * p.vy));
        if (forwardVx > p.vx) p.vx = forwardVx;
      }
    }
  }

  p.x += p.vx * dt;
  p.y += p.vy * dt;

  const currentMeters = Math.max(0, -p.y / PIXELS_PER_METER);
  if (currentMeters > p.maxAlt) p.maxAlt = currentMeters;
  if (currentMeters > p.recordAlt) p.recordAlt = currentMeters;

  for (const marker of ALTITUDE_MARKERS) {
    if (currentMeters >= marker && !p.passedMarkers.has(marker)) {
      p.passedMarkers.add(marker);
      const bonus = marker * 2;
      addScore(p, bonus);
      pushEvent(room, 'marker', p, p.x + 40, p.y - 50, `🌟 Высота ${marker} м! +${bonus}`, `🌟 Altitude ${marker} m! +${bonus}`, 'altitude', { marker, bonus });
    }
  }

  // Бреющий полёт и выход из петли у земли
  const skimDist = GROUND_Y - p.y;
  const normAngle = normalizeAngle(p.angle);
  const upsideDown = isUpsideDownOnBack(p.angle);
  if (skimDist > 0 && skimDist <= SKIM_ZONE_HEIGHT && !upsideDown) {
    const angleDeg = Math.abs(normAngle * 180 / Math.PI);
    const closenessFactor = 1 - (skimDist / SKIM_ZONE_HEIGHT);
    if (angleDeg < 34 && p.tuckAmount < 0.4) {
      const angleQuality = 1 - (angleDeg / 34);
      addScore(p, (25 + 95 * closenessFactor * angleQuality) * p.combo * dt);
    }
    if (p.vy > 20) {
      p.wasDescendingInSkim = true;
    } else if (p.wasDescendingInSkim && p.vy <= 20 && p.skimCooldown <= 0) {
      p.wasDescendingInSkim = false;
      if (angleDeg <= 26 && p.tuckAmount < 0.45 && skimDist < 95) {
        p.skimCooldown = 0.65;
        p.combo = Math.min(p.combo + 1, 15);
        const precision = Math.round((1 - angleDeg / 26) * 100);
        const bonusPts = Math.round((150 + precision * 2) * p.combo);
        addScore(p, bonusPts);
        const currentSpd = Math.hypot(p.vx, p.vy);
        const boostedSpd = Math.min(currentSpd * 1.24 + 170, 1450);
        const launchAngle = Math.min(normAngle, -0.26);
        p.vx = Math.cos(launchAngle) * boostedSpd;
        p.vy = Math.sin(launchAngle) * boostedSpd;
        p.angle = launchAngle;
        pushEvent(room, 'skim', p, p.x, p.y - 35,
          `ИДЕАЛЬНО (${precision}%)! +${bonusPts} (x${p.combo})`,
          `PERFECT (${precision}%)! +${bonusPts} (x${p.combo})`,
          'perfectSkim', { precision, bonus: bonusPts, combo: p.combo });
      }
    }
  } else {
    p.wasDescendingInSkim = false;
  }

  // Порог жёсткой посадки растёт со скоростью (24° на обычной, до 38° на
  // большой): на скорости угол у сервера отстаёт от картинки игрока на
  // пинг, и «окей угол» превращался в удар. Крутой нос (> порога) и
  // прижатые крылья по-прежнему жёсткая посадка.
  const impactSpeed = Math.hypot(p.vx, p.vy);
  const impactSpeedT = Math.min(1, Math.max(0, (impactSpeed - 380) / 900));
  const roughAngleDeg = 24 + 14 * impactSpeedT;
  const impactAngleDeg = normAngle * 180 / Math.PI;
  const angleRough = impactAngleDeg > roughAngleDeg;
  const tuckRough = p.tuckAmount > 0.55;
  // Мягкое касание на скорости начинается выше пола (подушка): до +18 px.
  const softContactDist = (!upsideDown && !angleRough && !tuckRough)
    ? 12 + 18 * Math.min(1, Math.max(0, (impactSpeed - 500) / 700))
    : 12;
  if (p.y >= GROUND_Y - softContactDist) {
    p.y = GROUND_Y - softContactDist;
    if (upsideDown) {
      killPlayer(room, p, '💀 УПАЛ НА СПИНУ!', '💀 LANDED ON YOUR BACK!', 'landedBack');
      return;
    }
    if (angleRough) {
      // Крутой нос в землю — жёсткая посадка сразу, окно задержки тут не спасает.
      p.landingGrace = null;
      roughGroundHit(room, p);
      if (!p.alive) return;
    } else if (tuckRough && keys.tuck && !p.landingGrace) {
      // Угол пологий, но крылья по серверу ещё прижаты. Игрок мог уже
      // раздвинуть их, а ввод ещё летит: отскакиваем мягко, а вердикт
      // (скольжение или жёсткая посадка) выносим через долю секунды.
      p.landingGrace = { until: Date.now() + LANDING_GRACE_MS };
      p.vy = -Math.max(Math.abs(p.vy) * 0.85, 220);
      p.angle = Math.min(normAngle, -0.15);
    } else if (tuckRough && keys.tuck) {
      // Повторное касание, пока вердикт ещё не вынесен, — жёстко.
      p.landingGrace = null;
      roughGroundHit(room, p);
      if (!p.alive) return;
    } else {
      // Крылья раздвинуты (ввод уже дошёл, tuckAmount просто не успел
      // расправиться) или всё чисто — мягкое скольжение. Отскок на скорости
      // мягче (0,55 вместо 0,85): подушка скользит, а не подбрасывает.
      p.vy = -Math.min(340, Math.max(Math.abs(p.vy) * 0.55, 220));
      p.angle = Math.min(normAngle, -0.15);
      softGroundSkim(room, p);
    }
  }

  // Мясо: сработало у одного — исчезает у всех
  for (let i = room.meats.length - 1; i >= 0; i--) {
    const m = room.meats[i];
    if (Math.abs(m.x - p.x) > 80 || Math.abs(m.y - p.y) > 80) continue;
    if (Math.hypot(p.x - m.x, p.y - m.y) < m.radius + 28) {
      room.meats.splice(i, 1);
      const healAmount = m.prime ? 25 : 20;
      const prevHp = p.hp;
      p.hp = Math.min(MAX_HP, p.hp + healAmount);
      const actualHealed = Math.round(p.hp - prevHp);
      const pts = (m.prime ? 250 : 150) * p.combo;
      addScore(p, pts);
      p.vx = Math.min(p.vx + (m.prime ? 115 : 65), 1450);
      pushEvent(room, 'meat', p, m.x, m.y - 20,
        actualHealed > 0 ? `🍖 +${actualHealed} HP  +${pts}` : `🍖 +${pts} (HP полно!)`,
        actualHealed > 0 ? `🍖 +${actualHealed} HP  +${pts}` : `🍖 +${pts} (HP full!)`,
        actualHealed > 0 ? 'meatHeal' : 'meatFull', { healed: actualHealed, bonus: pts });
    }
  }

  // Воздушные кольца
  for (let i = room.rings.length - 1; i >= 0; i--) {
    const r = room.rings[i];
    if (Math.abs(r.x - p.x) > 100 || Math.abs(r.y - p.y) > 100) continue;
    if (Math.hypot(p.x - r.x, p.y - r.y) < r.radius + 24) {
      room.rings.splice(i, 1);
      const bonus = 180 * p.combo;
      addScore(p, bonus);
      const currentSpd = Math.hypot(p.vx, p.vy);
      const newSpd = Math.min(Math.max(currentSpd * 1.2, 680), 1450);
      p.vx = Math.cos(r.angle) * newSpd;
      p.vy = Math.sin(r.angle) * newSpd;
      p.angle = r.angle;
      pushEvent(room, 'ring', p, r.x, r.y - 30, `🌀 Поток! +${bonus}`, `🌀 Wind stream! +${bonus}`, 'wind', { bonus });
    }
  }

  // Бомбы
  for (let i = room.bombs.length - 1; i >= 0; i--) {
    const b = room.bombs[i];
    if (Math.abs(b.x - p.x) > 80 || Math.abs(b.y - p.y) > 80) continue;
    if (Math.hypot(p.x - b.x, p.y - b.y) < b.radius + 20) {
      room.bombs.splice(i, 1);
      p.combo = 1;
      p.vx *= 0.55;
      p.vy = Math.max(p.vy, 160);
      pushEvent(room, 'bomb', p, b.x, b.y - 25, '💣 БАБАХ! -30 HP', '💣 BOOM! -30 HP', 'bomb', { hp: 30 });
      damage(room, p, 30);
      if (!p.alive) return;
    }
  }

  // Деревья: удар/пролёт засчитывается каждому игроку отдельно, дерево остаётся
  for (const t of room.trees) {
    if (Math.abs(t.x - p.x) > 200) continue;
    if (t.hitBy.has(p.id)) continue;
    // Хитбокс = видимая крона из drawTrees клиента: эллипс с центром
    // -trunkHeight - canopyRadiusY*0.55 и радиусами canopyRadiusX/Y.
    // Раньше центр был выше, а радиусы +12/+10: хитбокс торчал на ~15 px
    // над листвой, и пролёт НАД кроной засчитывался ударом.
    const crownCenterY = GROUND_Y - t.trunkHeight - t.canopyRadiusY * 0.55;
    const crownTopY = crownCenterY - t.canopyRadiusY;
    const dxCrown = (p.x - t.x) / t.canopyRadiusX;
    const dyCrown = (p.y - crownCenterY) / t.canopyRadiusY;
    const hitCrown = (dxCrown * dxCrown + dyCrown * dyCrown) <= 1.0;
    // Ствол по видимой ширине (клиент рисует ±trunkWidth*0.58), +4 на тело
    const hitTrunk = Math.abs(p.x - t.x) < (t.trunkWidth * 0.58 + 4) &&
      p.y + 6 > GROUND_Y - t.trunkHeight;
    if (hitCrown || hitTrunk) {
      t.hitBy.add(p.id);
      if (isUpsideDownOnBack(p.angle)) {
        killPlayer(room, p, '💀 ВРЕЗАЛСЯ НА СПИНЕ!', '💀 CRASHED ON YOUR BACK!', 'crashedBack');
        return;
      }
      // Касание верхней половины кроны сверху/сбоку на уровне — это отскок
      // над деревом, а не удар: без урона, сброса комбо, тряски и звука удара.
      // Клиент на treeclear играет тот же playWindRing, что одиночная версия
      // играет за правильный пролёт/прыжок над кроной.
      // Без условия на vy: подъём над кроной (vy << 0) раньше попадал в удар
      const crownTopContact = hitCrown && !hitTrunk && p.y < crownCenterY;
      if (crownTopContact) {
        t.clearedBy.add(p.id);
        const jumpBonus = 100 * p.combo;
        addScore(p, jumpBonus);
        p.vy = -Math.max(Math.abs(p.vy) * 0.85, 260);
        pushEvent(room, 'treeclear', p, t.x, crownTopY - 32,
          `✨ ПРОЛЁТ НАД КРОНОЙ! +${jumpBonus}`,
          `✨ OVER THE TREETOP! +${jumpBonus}`,
          'treetop', { bonus: jumpBonus });
        continue;
      }
      p.combo = 1;
      p.vx = Math.max(p.vx * 0.58, 220);
      p.vy = Math.min(p.vy, -140);
      pushEvent(room, 'tree', p, t.x, crownTopY - 22, '🌳 Дерево! -22 HP', '🌳 Tree! -22 HP', 'tree', { hp: 22 });
      damage(room, p, 22);
      if (!p.alive) return;
    } else if (!t.clearedBy.has(p.id) && p.x > t.x + t.canopyRadiusX + 14) {
      t.clearedBy.add(p.id);
      const clearance = crownTopY - p.y;
      if (clearance >= 0 && clearance <= 115) {
        const jumpBonus = 100 * p.combo;
        addScore(p, jumpBonus);
        pushEvent(room, 'treeclear', p, t.x, crownTopY - 32,
          `✨ ПРОЛЁТ НАД КРОНОЙ! +${jumpBonus}`,
          `✨ OVER THE TREETOP! +${jumpBonus}`,
          'treetop', { bonus: jumpBonus });
      }
    }
  }
}

// Генерация впереди самого дальнего, уборка далеко позади всех
function updateWorld(room) {
  const alive = [...room.players.values()].filter((p) => p.alive);
  const ref = alive.length ? alive : [...room.players.values()];
  if (!ref.length) return;
  const maxX = Math.max(...ref.map((p) => p.x));
  const minX = Math.min(...ref.map((p) => p.x));
  while (room.lastSpawnX < maxX + 2800) {
    room.lastSpawnX += 380 + Math.random() * 140;
    spawnChunkAt(room, room.lastSpawnX);
  }
  const cleanupX = minX - 1400;
  room.meats = room.meats.filter((m) => m.x > cleanupX);
  room.rings = room.rings.filter((r) => r.x > cleanupX);
  room.bombs = room.bombs.filter((b) => b.x > cleanupX);
  room.trees = room.trees.filter((t) => t.x > cleanupX);
}

function publicPlayer(p, now) {
  return {
    id: p.id, name: p.name, skin: p.skin,
    x: r1(p.x), y: r1(p.y), vx: r1(p.vx), vy: r1(p.vy),
    angle: r2(p.angle), tuck: r2(p.tuckAmount),
    hp: r1(p.hp), lives: p.lives, alive: p.alive, spectator: p.spectator,
    score: Math.floor(p.score), combo: p.combo,
    maxAlt: r1(p.maxAlt), recordAlt: r1(p.recordAlt),
    recordScore: Math.floor(p.recordScore),
    respawnIn: (!p.alive && !p.spectator && p.respawnAt > now)
      ? r1((p.respawnAt - now) / 1000) : 0
  };
}

function stateMessage(room) {
  const now = Date.now();
  const players = [...room.players.values()];
  const alive = players.filter((p) => p.alive);
  const ref = alive.length ? alive : players;
  const minX = ref.length ? Math.min(...ref.map((p) => p.x)) : 0;
  const maxX = ref.length ? Math.max(...ref.map((p) => p.x)) : 0;
  // Объекты — только в разумном окне вокруг игроков
  const lo = minX - 1700;
  const hi = maxX + 3300;
  const inWindow = (o) => o.x >= lo && o.x <= hi;
  const cap = (arr, n) => (arr.length <= n ? arr : arr
    .map((o) => ({ o, d: Math.min(...ref.map((p) => Math.abs(p.x - o.x))) }))
    .sort((a, b) => a.d - b.d).slice(0, n).map((e) => e.o));
  return {
    type: 'state', tick: room.tick, time: now, gameOver: room.gameOver,
    winner: room.winner || null,
    gameOverIn: room.gameOver
      ? Math.max(0, Math.ceil((room.gameOverAt + GAME_OVER_MS - now) / 1000)) : 0,
    players: players.map((p) => publicPlayer(p, now)),
    objects: {
      meats: cap(room.meats.filter(inWindow), 250)
        .map((m) => ({ id: m.id, x: r1(m.x), y: r1(m.y), prime: m.prime })),
      rings: cap(room.rings.filter(inWindow), 100)
        .map((r) => ({ id: r.id, x: r1(r.x), y: r1(r.y), angle: r2(r.angle) })),
      bombs: cap(room.bombs.filter(inWindow), 100)
        .map((b) => ({ id: b.id, x: r1(b.x), y: r1(b.y) })),
      trees: cap(room.trees.filter(inWindow), 100)
        .map((t) => ({
          id: t.id, x: r1(t.x), trunkHeight: r1(t.trunkHeight),
          canopyRadiusX: r1(t.canopyRadiusX), canopyRadiusY: r1(t.canopyRadiusY),
          totalHeight: r1(t.totalHeight)
        }))
    },
    events: room.events
  };
}

function tickRoom(room) {
  room.tick++;
  const now = Date.now();
  if (room.gameOver && now - room.gameOverAt >= GAME_OVER_MS) {
    startNewGame(room, null); // итоги показали — весь счёт сброшен, игра заново
  }
  for (const p of room.players.values()) {
    if (!p.alive && !p.spectator && p.respawnAt && now >= p.respawnAt) {
      respawnPlayer(room, p);
    }
  }
  const dt = (TICK_MS / 1000) / SUBSTEPS;
  for (let s = 0; s < SUBSTEPS; s++) {
    for (const p of room.players.values()) {
      if (p.alive) updatePlayer(room, p, dt);
    }
  }
  updateWorld(room);
  const msg = stateMessage(room);
  room.events = [];
  for (const p of room.players.values()) send(p.ws, msg);
}

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.players.size > 0) tickRoom(room);
  }
}, TICK_MS);

// --- Вход/выход ---
function leaveRoom(ws, silent) {
  const room = ws.room;
  const player = ws.player;
  ws.room = null;
  ws.player = null;
  if (!room || !player) return;
  room.players.delete(player.id);
  if (room.players.size === 0) {
    rooms.delete(room.code); // пустая комната удаляется вместе с рекордами
  } else if ([...room.players.values()].every((pl) => pl.spectator)) {
    finishGame(room); // остался только ждущий зритель — финал по оставшимся
    if (!silent) systemChat(room, `👋 ${player.name} вышел из комнаты`, `👋 ${player.name} left the room`);
  } else if (!silent) {
    systemChat(room, `👋 ${player.name} вышел из комнаты`, `👋 ${player.name} left the room`);
  }
  broadcastLobby();
}

function joinRoom(ws, room, name, skin) {
  const player = makePlayer(ws, name, skin);
  const lx = leaderX(room, null);
  placeAtStart(room, player, lx === null ? 0 : lx);
  if (room.gameOver) { // зашёл на итоги — ждёт сброса вместе со всеми
    player.alive = false;
    player.spectator = true;
    player.lives = 0;
    player.hp = 0;
  }
  room.players.set(player.id, player);
  ws.room = room;
  ws.player = player;
  // Историю чата отдаём до системного «вошёл в комнату», чтобы клиент
  // сначала восстановил переписку, а сообщение о входе пришло следом.
  send(ws, {
    type: 'joined', code: room.code, you: player.id, public: room.public,
    chatHistory: room.chatHistory.slice()
  });
  systemChat(room, `🐉 ${player.name} вошёл в комнату`, `🐉 ${player.name} joined the room`);
  broadcastLobby();
}

// Новая игра после финала: весь счёт и рекорды обнуляются, жизни снова 5.
function startNewGame(room, byPlayer) {
  resetWorld(room);
  room.gameOver = false;
  room.winner = null;
  room.gameOverAt = 0;
  let i = 0;
  for (const p of room.players.values()) {
    p.lives = START_LIVES;
    p.score = 0;
    p.recordAlt = 0;
    p.recordScore = 0;
    p.hp = MAX_HP;
    p.alive = true;
    p.spectator = false;
    p.respawnAt = 0;
    p.combo = 1;
    p.maxAlt = 0;
    p.passedMarkers.clear();
    p.input = { left: false, right: false, tuck: false };
    placeAtStart(room, p, -i * 70);
    p.y = -280 - i * 45;
    i++;
  }
  if (byPlayer) {
    systemChat(room, `🔄 ${byPlayer.name} начал новую игру! Счёт с нуля, у всех 5 жизней.`, `🔄 ${byPlayer.name} started a new game! Score reset, everyone has 5 lives.`);
  } else {
    systemChat(room, '🔄 Новая игра! Счёт с нуля, у всех 5 жизней.', '🔄 New game! Score reset, everyone has 5 lives.');
  }
}

// Вручную новую игру можно начать только после финала. Посреди игры
// выбывший ждёт остальных — сбросить чужую игру кнопкой нельзя.
function newGame(room, byPlayer) {
  if (!room.gameOver) return;
  startNewGame(room, byPlayer);
}

// --- HTTP: игра на '/', /health -> ok ---
const indexPath = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  if (url === '/' || url === '/index.html') {
    fs.readFile(indexPath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html not found / не найден');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found / Не найдено');
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

wss.on('connection', (ws) => {
  ws.room = null;
  ws.player = null;
  ws.isAlive = true;
  clients.add(ws);
  send(ws, lobbyMessage());
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (e) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'create': {
        leaveRoom(ws, true);
        const room = createRoom(msg.public !== false);
        joinRoom(ws, room, sanitizeName(msg.name, msg.lang), sanitizeSkin(msg.skin));
        break;
      }
      case 'join': {
        const code = String(msg.code == null ? '' : msg.code).trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          send(ws, { type: 'error', message: 'Комната не найдена. Проверь код.', messageEn: 'Room not found 😢 Check the code.' });
          break;
        }
        if (ws.room !== room && room.players.size >= MAX_PLAYERS) {
          send(ws, { type: 'error', message: 'Комната полная: уже 5 игроков.', messageEn: 'This room is full 😢' });
          break;
        }
        leaveRoom(ws, true);
        joinRoom(ws, room, sanitizeName(msg.name, msg.lang), sanitizeSkin(msg.skin));
        break;
      }
      case 'input': {
        if (ws.player) {
          const prevTuck = ws.player.input.tuck;
          const nextTuck = msg.tuck === true;
          if (prevTuck && !nextTuck) ws.player.tuckReleasedAt = Date.now();
          if (nextTuck) ws.player.tuckReleasedAt = 0; // снова прижал — прощения нет
          ws.player.input = {
            left: msg.left === true,
            right: msg.right === true,
            tuck: nextTuck
          };
        }
        break;
      }
      case 'chat': {
        const room = ws.room;
        const p = ws.player;
        if (!room || !p) break;
        const text = String(msg.text == null ? '' : msg.text)
          .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
        if (!text) break;
        const now = Date.now();
        if (now - p.lastChatAt < 500) break; // анти-спам: 1 сообщение / 500 мс
        p.lastChatAt = now;
        const out = { type: 'chat', name: p.name, text, time: now, system: false };
        pushChat(room, out);
        break;
      }
      case 'newGame': {
        if (ws.room && ws.player) newGame(ws.room, ws.player);
        break;
      }
      case 'leave': {
        leaveRoom(ws, false);
        send(ws, lobbyMessage());
        break;
      }
      case 'testKill': {
        if (ALLOW_TEST_HOOKS && ws.room && ws.player && ws.player.alive) {
          killPlayer(ws.room, ws.player, '💀 Тестовая смерть', '💀 Test death', 'testDeath');
        }
        break;
      }
      case 'testTree': {
        // Только для тестов: детерминированное дерево и позиция дракона
        // относительно видимого верха кроны (over/top/trunk).
        if (ALLOW_TEST_HOOKS && ws.room && ws.player && ws.player.alive) {
          const room = ws.room;
          const p = ws.player;
          const tree = {
            id: room.nextObjId++, x: p.x + 600,
            trunkWidth: 17, trunkHeight: 45,
            canopyRadiusX: 45, canopyRadiusY: 37,
            totalHeight: 45 + 37 * 1.45,
            hitBy: new Set(), clearedBy: new Set()
          };
          room.trees = [tree];
          const crownTopY = GROUND_Y - tree.trunkHeight - tree.canopyRadiusY * 1.55;
          p.hp = MAX_HP; p.combo = 1; p.angle = 0; p.tuckAmount = 0;
          p.input = { left: false, right: false, tuck: false };
          if (msg.mode === 'over') {
            p.x = tree.x; p.y = crownTopY - 10; p.vx = 500; p.vy = -300;
          } else if (msg.mode === 'top') {
            p.x = tree.x; p.y = crownTopY + 5; p.vx = 300; p.vy = 200;
          } else if (msg.mode === 'trunk') {
            p.x = tree.x - 30; p.y = -20; p.vx = 500; p.vy = 0;
          }
        }
        break;
      }
      case 'testLanding': {
        // Только для тестов: дракон впритык над землёй с прижатыми крыльями
        // (tucked/held) или крутым носом (steep), HP и кулдауны сброшены.
        if (ALLOW_TEST_HOOKS && ws.room && ws.player && ws.player.alive) {
          const p = ws.player;
          p.hp = MAX_HP; p.combo = 3; p.skimCooldown = 0; p.groundHitCooldown = 0;
          p.landingGrace = null; p.tuckReleasedAt = 0;
          p.y = GROUND_Y - 14; p.vx = 600; p.vy = 320;
          if (msg.mode === 'steep') {
            p.angle = 0.7; p.tuckAmount = 0;
            p.input = { left: false, right: false, tuck: false };
          } else if (msg.mode === 'fast') {
            // Большая скорость, угол 30° вниз, крылья раскрыты: подушка и
            // порог от скорости должны дать скольжение, а не удар.
            p.y = GROUND_Y - 90; p.vx = 1150; p.vy = 380;
            p.angle = 0.52; p.tuckAmount = 0;
            p.input = { left: false, right: false, tuck: false };
          } else {
            p.angle = 0; p.tuckAmount = 1; p.tuckDuration = 1;
            p.input = { left: false, right: false, tuck: true };
          }
        }
        break;
      }
      case 'testScore': {
        // Только для тестов: детерминированные очки/рекорд для финала.
        if (ALLOW_TEST_HOOKS && ws.room && ws.player) {
          const p = ws.player;
          if (typeof msg.score === 'number') {
            p.score = msg.score;
            p.recordScore = Math.max(p.recordScore, msg.score);
          }
          if (typeof msg.recordAlt === 'number') p.recordAlt = msg.recordAlt;
        }
        break;
      }
      default:
        break; // мусорные сообщения игнорируем
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    leaveRoom(ws, false);
  });
  ws.on('error', () => { /* close придёт следом */ });
});

// Держим соединения живыми (Render/прокси любят рвать тихие сокеты)
setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) { try { ws.terminate(); } catch (e) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Небесный Дракончик онлайн: порт ${PORT}`);
});
