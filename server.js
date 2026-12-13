'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const TICK_HZ = 30;
const MAX_PLAYERS = 5;
const PLAYER_R = 18;
const PLAYER_SPEED = 245;      // мировых единиц/сек, сервер ограничивает скорость
const RESPAWN_MS = 3000;
const CHAT_MAX_LEN = 200;
const CHAT_INTERVAL_MS = 500;
const COLORS = ['#a78bfa', '#f472b6', '#38bdf8', '#4ade80', '#fbbf24'];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

// --- Карта: большой фэнтезийный мир в рисовке Ultima Online ---
// Храм стихий в центре-севере, двор перед ним, прихрамный домик западнее,
// лес вокруг, пруд на юго-востоке. Мировые координаты, клиент рисует
// военную проекцию. Стены — прямоугольники: сквозь них нельзя пройти,
// шары в них врезаются. Южные/восточные стены зданий клиент рисует низкими
// (разрез как в UO), чтобы было видно внутрь.
const MAP = { w: 2600, h: 2000 };
const POND = { x: 2150, y: 1550, rx: 340, ry: 250 };
const POND_MANA_MULT = 2;       // у пруда мана регенится в 2 раза быстрее
const POND_AURA = 190;          // насколько от берега действует аура пруда
const TREES = [
  [180,180],[420,140],[700,220],[180,520],[520,430],[820,300],
  [1850,220],[2150,160],[2420,300],[1980,520],[2320,620],[2480,900],
  [180,1450],[420,1650],[700,1500],[250,1850],[620,1850],[950,1750],
  [1850,1050],[2250,980],[2480,1250],[1200,1850],[1550,1750],[820,1250],
  [2050,760],[760,620],[1760,420],[1050,120],[1450,130],[350,1250],
].map(([x,y],i)=>({x:x-20,y:y-20,w:40,h:40,kind:i%7===3?'redtree':'tree'}));
const WALLS = [
  // храм: x 950..1650, y 250..850; вход с юга и с востока
  {x:950,y:250,w:700,h:36,kind:'templewall',side:'north'},
  {x:950,y:250,w:36,h:600,kind:'templewall',side:'west'},
  {x:1614,y:250,w:36,h:270,kind:'templewall',side:'east'},
  {x:1614,y:620,w:36,h:230,kind:'templewall',side:'east'},
  {x:950,y:814,w:290,h:36,kind:'templewall',side:'south'},
  {x:1360,y:814,w:290,h:36,kind:'templewall',side:'south'},
  // колонны храма
  {x:1120,y:430,w:56,h:56,kind:'column'},{x:1420,y:430,w:56,h:56,kind:'column'},
  {x:1120,y:650,w:56,h:56,kind:'column'},{x:1420,y:650,w:56,h:56,kind:'column'},
  // прихрамный домик: x 300..760, y 780..1180; вход с востока
  {x:300,y:780,w:460,h:36,kind:'cottagewall',side:'north'},
  {x:300,y:780,w:36,h:400,kind:'cottagewall',side:'west'},
  {x:724,y:780,w:36,h:150,kind:'cottagewall',side:'east'},
  {x:724,y:1030,w:36,h:150,kind:'cottagewall',side:'east'},
  {x:300,y:1144,w:460,h:36,kind:'cottagewall',side:'south'},
  ...TREES,
];
const DECOR = [
  {kind:'arch',x:1300,y:832},{kind:'statue',x:1020,y:1020},{kind:'statue',x:1580,y:1020},
  {kind:'brazier',x:1080,y:360},{kind:'brazier',x:1520,y:360},
  {kind:'brazier',x:1080,y:740},{kind:'brazier',x:1520,y:740},
  {kind:'brazier',x:1130,y:915},{kind:'brazier',x:1470,y:915},
  {kind:'lantern',x:900,y:900},{kind:'lantern',x:1700,y:900},
  {kind:'lantern',x:900,y:1400},{kind:'lantern',x:1700,y:1400},
  {kind:'lantern',x:820,y:895},{kind:'lantern',x:1780,y:1405},
  {kind:'barrels',x:430,y:900},{kind:'barrels',x:1620,y:1300},
  {kind:'barrels',x:650,y:1080},
];
const SPAWNS = [
  {x:1300,y:1080},  // двор перед храмом
  {x:530,y:980},    // прихрамный домик
  {x:350,y:350},    // лес
  {x:1760,y:1550},  // берег пруда
  {x:1300,y:560},   // храм
];
// зоны пола для текстур на клиенте (рисуются по порядку)
const ZONES = [
  {x:0,y:0,w:2600,h:2000,kind:'forestfloor'},
  {x:220,y:220,w:2160,h:1560,kind:'grass'},
  {x:850,y:850,w:900,h:600,kind:'stone'},       // двор
  {x:950,y:250,w:700,h:600,kind:'templefloor'}, // храм
  {x:300,y:780,w:460,h:400,kind:'wood'},        // домик
  {x:1220,y:850,w:160,h:900,kind:'dirt'},       // дорожка от храма на юг
  {x:760,y:930,w:460,h:110,kind:'dirt'},         // дорожка к домику
  {x:1300,y:1450,w:560,h:110,kind:'dirt'},       // дорожка к пруду
];

// --- Магия: 4 стихии. Цена маны и кулдаун (КД) в мс ---
const SPELLS = {
  fire:  { mana: 15, cd: 800 },   // 🔥 огненный шар, урон 20
  earth: { mana: 25, cd: 4000 },  // 🪨 каменная стенка, 60 HP
  air:   { mana: 20, cd: 5000 },  // 💨 отражение атаки на 1 сек
  water: { mana: 15, cd: 4000 },  // 💧 всплеск: тушит шары рядом + защита 1.2 сек
};
const FIRE_DMG = 20;
const FIRE_SPEED = 540;
const FIRE_LIFE_MS = 1600;
const MANA_MAX = 100;
const MANA_REGEN = 7;            // маны в секунду
const HP_MAX = 100;
const HP_REGEN = 3;              // HP/сек, но только вне боя
const HP_REGEN_DELAY_MS = 6000;  // после последнего урона
const EARTH_HP = 60;
const EARTH_SIZE = 56;           // стенка — каменный блок 56x56
const EARTH_DIST = 78;           // на каком расстоянии перед магом поднимается
const EARTH_MAX_PER_PLAYER = 3;  // старая стенка исчезает
const AIR_SHIELD_MS = 1000;
const WATER_RADIUS = 150;        // радиус всплеска
const WATER_SHIELD_MS = 1200;
const JUMP_MS = 620;             // время прыжка в воздухе
const JUMP_HEIGHT = 64;          // высота дуги в экранных единицах (клиент рисует подъём)
const JUMP_LAND_COOLDOWN_MS = 120; // маленькая пауза после приземления

const rooms = new Map(); // code -> { code, players, balls, earthWalls, events, isPublic }
let nextId = 1;

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}
function cleanName(name) {
  const s = String(name || '').trim().slice(0, 16);
  return s || 'Котик';
}
function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}
function broadcastChat(room, obj) {
  const raw = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.ws.readyState === p.ws.OPEN) p.ws.send(raw);
  }
}

// --- Лобби: список открытых комнат для тех, кто ещё не в игре ---
function lobbyRooms() {
  return [...rooms.values()]
    .filter(room => room.players.size > 0 && room.isPublic)
    .map(room => {
      const creator = room.players.values().next().value;
      return {
        code: room.code,
        creator: creator.name,
        creatorColor: creator.color,
        players: room.players.size,
        maxPlayers: MAX_PLAYERS,
        full: room.players.size >= MAX_PLAYERS,
      };
    });
}
function sendLobby(ws) { send(ws, { type: 'lobby', rooms: lobbyRooms() }); }
function broadcastLobby() {
  const raw = JSON.stringify({ type: 'lobby', rooms: lobbyRooms() });
  for (const client of wss.clients) {
    if (!client.playerId && client.readyState === client.OPEN) client.send(raw);
  }
}

// --- Геометрия: круг игрока против прямоугольников стен ---
function circleHitsRect(x, y, r, rect) {
  const cx = Math.max(rect.x, Math.min(x, rect.x + rect.w));
  const cy = Math.max(rect.y, Math.min(y, rect.y + rect.h));
  return Math.hypot(x - cx, y - cy) < r;
}
function pointInRect(x, y, rect, pad = 0) {
  return x >= rect.x - pad && x <= rect.x + rect.w + pad &&
         y >= rect.y - pad && y <= rect.y + rect.h + pad;
}
function pondDist(x, y) {
  return Math.hypot((x - POND.x) / POND.rx, (y - POND.y) / POND.ry);
}
function inPond(x, y, pad = 0) {
  return Math.hypot((x - POND.x) / (POND.rx + pad), (y - POND.y) / (POND.ry + pad)) < 1;
}
function nearPond(x, y) {
  return Math.hypot((x - POND.x) / (POND.rx + POND_AURA), (y - POND.y) / (POND.ry + POND_AURA)) <= 1;
}
function obstacles(room) {
  // стены карты + поднятые магами каменные стенки
  return room.earthWalls.length
    ? WALLS.concat(room.earthWalls.map(w => ({ x: w.x - EARTH_SIZE / 2, y: w.y - EARTH_SIZE / 2, w: EARTH_SIZE, h: EARTH_SIZE, earth: w })))
    : WALLS;
}

// --- Заклинания: всё считает сервер, клиент шлёт только действие и прицел ---
function castSpell(room, p, spell, aim, now) {
  const cfg = SPELLS[spell];
  if (!cfg || !p.alive) return;
  if (!Number.isFinite(aim)) aim = p.aim;
  if (now - p.lastCast[spell] < cfg.cd) return;  // КД ещё не прошёл
  if (p.mana < cfg.mana) return;                  // не хватает маны

  if (spell === 'fire') {
    p.mana -= cfg.mana; p.lastCast.fire = now; p.aim = aim;
    room.balls.push({
      owner: p.id,
      x: p.x + Math.cos(aim) * (PLAYER_R + 10),
      y: p.y + Math.sin(aim) * (PLAYER_R + 10),
      vx: Math.cos(aim) * FIRE_SPEED,
      vy: Math.sin(aim) * FIRE_SPEED,
      born: now,
    });
    room.events.push({ kind: 'castFire', x: Math.round(p.x), y: Math.round(p.y), aim });
  } else if (spell === 'earth') {
    const wx = p.x + Math.cos(aim) * EARTH_DIST;
    const wy = p.y + Math.sin(aim) * EARTH_DIST;
    const rect = { x: wx - EARTH_SIZE / 2, y: wy - EARTH_SIZE / 2, w: EARTH_SIZE, h: EARTH_SIZE };
    // нельзя поднять стенку внутри стены карты, на другом маге или за краем
    if (wx < EARTH_SIZE / 2 || wy < EARTH_SIZE / 2 || wx > MAP.w - EARTH_SIZE / 2 || wy > MAP.h - EARTH_SIZE / 2) return;
    if (inPond(wx, wy, EARTH_SIZE / 2)) return;
    if (WALLS.some(w => rect.x < w.x + w.w && rect.x + rect.w > w.x && rect.y < w.y + w.h && rect.y + rect.h > w.y)) return;
    for (const other of room.players.values()) {
      if (other.alive && circleHitsRect(other.x, other.y, PLAYER_R, rect)) return;
    }
    p.mana -= cfg.mana; p.lastCast.earth = now; p.aim = aim;
    const mine = room.earthWalls.filter(w => w.owner === p.id);
    if (mine.length >= EARTH_MAX_PER_PLAYER) {
      const oldest = mine[0];
      room.earthWalls = room.earthWalls.filter(w => w !== oldest);
      room.events.push({ kind: 'earthCrumble', x: Math.round(oldest.x), y: Math.round(oldest.y) });
    }
    room.earthWalls.push({ id: nextId++, owner: p.id, x: wx, y: wy, hp: EARTH_HP, maxHp: EARTH_HP });
    room.events.push({ kind: 'castEarth', x: Math.round(wx), y: Math.round(wy) });
  } else if (spell === 'air') {
    p.mana -= cfg.mana; p.lastCast.air = now;
    p.shieldUntil = now + AIR_SHIELD_MS;
    room.events.push({ kind: 'castAir', x: Math.round(p.x), y: Math.round(p.y) });
  } else if (spell === 'water') {
    p.mana -= cfg.mana; p.lastCast.water = now;
    p.waterUntil = now + WATER_SHIELD_MS;
    // всплеск тушит чужие огненные шары рядом
    room.balls = room.balls.filter(b => {
      if (b.owner !== p.id && Math.hypot(b.x - p.x, b.y - p.y) <= WATER_RADIUS) {
        room.events.push({ kind: 'extinguish', x: Math.round(b.x), y: Math.round(b.y) });
        return false;
      }
      return true;
    });
    room.events.push({ kind: 'castWater', x: Math.round(p.x), y: Math.round(p.y) });
  }
}

// --- Прыжок: сервер считает дугу, клиент шлёт только действие ---
function jumpHeight(p, now) {
  if (!p.alive || !p.jumpStartAt || now >= p.jumpUntil) return 0;
  const t = Math.max(0, Math.min(1, (now - p.jumpStartAt) / JUMP_MS));
  return Math.round(Math.sin(t * Math.PI) * JUMP_HEIGHT);
}
function tryJump(room, p, now) {
  if (!p.alive) return;
  if (now < p.jumpUntil) return;                    // уже в воздухе — летать нельзя
  if (now - p.jumpUntil < JUMP_LAND_COOLDOWN_MS && p.jumpUntil) return; // только приземлился
  p.jumpStartAt = now;
  p.jumpUntil = now + JUMP_MS;
  room.events.push({ kind: 'jump', x: Math.round(p.x), y: Math.round(p.y) });
}

function damagePlayer(room, p, dmg, attackerId, now) {
  p.hp -= dmg;
  p.lastDamageAt = now;
  room.events.push({ kind: 'hit', x: Math.round(p.x), y: Math.round(p.y) });
  if (p.hp <= 0) {
    p.hp = 0; p.alive = false; p.deaths++; p.respawnAt = now + RESPAWN_MS;
    p.shieldUntil = 0; p.waterUntil = 0; p.jumpStartAt = 0; p.jumpUntil = 0;
    const killer = room.players.get(attackerId);
    if (killer && killer.id !== p.id) killer.kills++;
    room.events.push({ kind: 'death', x: Math.round(p.x), y: Math.round(p.y) });
  }
}

// --- HTTP: раздаём клиент, чтобы один сервис обслуживал и страницу, и WebSocket ---
const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'));
const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(indexHtml);
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Не найдено');
  }
});

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  ws.playerId = null;
  ws.roomCode = null;
  sendLobby(ws);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'lobby') {
      if (!ws.playerId) sendLobby(ws);
      return;
    }

    if (msg.type === 'create' || msg.type === 'join') {
      if (ws.playerId) return;
      let room;
      if (msg.type === 'create') {
        const code = makeCode();
        room = { code, players: new Map(), balls: [], earthWalls: [], events: [], isPublic: msg.public !== false };
        rooms.set(code, room);
      } else {
        const code = String(msg.code || '').trim().toUpperCase();
        room = rooms.get(code);
        if (!room) return send(ws, { type: 'error', message: 'Комната не найдена. Проверь код.' });
        if (room.players.size >= MAX_PLAYERS) {
          return send(ws, { type: 'error', message: 'Комната заполнена (уже 5 игроков).' });
        }
      }
      const idx = room.players.size;
      const spawn = SPAWNS[idx % SPAWNS.length];
      const player = {
        id: nextId++, ws, name: cleanName(msg.name), color: COLORS[idx % COLORS.length],
        x: spawn.x, y: spawn.y, hp: HP_MAX, mana: MANA_MAX, alive: true, respawnAt: 0,
        kills: 0, deaths: 0, aim: 0, lastChat: 0, lastDamageAt: 0,
        shieldUntil: 0, waterUntil: 0, jumpStartAt: 0, jumpUntil: 0,
        lastCast: { fire: 0, earth: 0, air: 0, water: 0 },
        input: { mx: 0, my: 0, aim: 0, firing: false },
      };
      room.players.set(player.id, player);
      ws.playerId = player.id;
      ws.roomCode = room.code;
      send(ws, {
        type: 'joined', id: player.id, code: room.code, maxPlayers: MAX_PLAYERS,
        map: { w: MAP.w, h: MAP.h, walls: WALLS, zones: ZONES, pond: POND, decor: DECOR },
        spells: SPELLS,
      });
      broadcastChat(room, { type: 'chat', system: true, text: `${player.name} теперь в игре 🧙`, t: Date.now() });
      broadcastLobby();
      return;
    }

    const room = rooms.get(ws.roomCode);
    const p = room && room.players.get(ws.playerId);
    if (!p) return;

    if (msg.type === 'input') {
      // Клиент шлёт ТОЛЬКО ввод. Позицию от клиента не принимаем вообще.
      let mx = Number(msg.mx), my = Number(msg.my), aim = Number(msg.aim);
      if (!Number.isFinite(mx) || !Number.isFinite(my) || !Number.isFinite(aim)) return;
      const len = Math.hypot(mx, my);
      if (len > 1) { mx /= len; my /= len; }
      p.input = { mx, my, aim, firing: msg.firing === true };
      return;
    }

    if (msg.type === 'jump') {
      tryJump(room, p, Date.now());
      return;
    }

    if (msg.type === 'cast') {
      // действие стихии: сервер сам проверит ману и КД
      castSpell(room, p, String(msg.spell || ''), Number(msg.aim), Date.now());
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, CHAT_MAX_LEN);
      if (!text) return;
      const now = Date.now();
      if (now - p.lastChat < CHAT_INTERVAL_MS) return;
      p.lastChat = now;
      broadcastChat(room, {
        type: 'chat', system: false, id: p.id, name: p.name, color: p.color, text, t: now,
      });
    }
    // любые другие типы сообщений игнорируем
  });

  const leave = () => {
    const room = rooms.get(ws.roomCode);
    if (room && ws.playerId) {
      const p = room.players.get(ws.playerId);
      room.players.delete(ws.playerId);
      room.balls = room.balls.filter(b => b.owner !== ws.playerId);
      room.earthWalls = room.earthWalls.filter(w => w.owner !== ws.playerId);
      if (p && room.players.size > 0) {
        broadcastChat(room, { type: 'chat', system: true, text: `${p.name} больше не в игре`, t: Date.now() });
      }
      if (room.players.size === 0) rooms.delete(room.code);
      broadcastLobby();
    }
    ws.playerId = null; ws.roomCode = null;
  };
  ws.on('close', leave);
  ws.on('error', leave);
});

// --- Игровой цикл: авторитетная симуляция 30 Гц ---
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;

  for (const room of rooms.values()) {
    const obs = obstacles(room);

    for (const p of room.players.values()) {
      if (!p.alive) {
        if (now >= p.respawnAt) {
          const s = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
          p.x = s.x; p.y = s.y; p.hp = HP_MAX; p.mana = MANA_MAX; p.alive = true;
          p.jumpStartAt = 0; p.jumpUntil = 0;
          room.events.push({ kind: 'respawn', x: p.x, y: p.y });
        }
        continue;
      }
      // движение с коллизиями: отдельно по осям, чтобы скользить вдоль стен
      const nx = Math.max(PLAYER_R, Math.min(MAP.w - PLAYER_R, p.x + p.input.mx * PLAYER_SPEED * dt));
      if (!obs.some(r => circleHitsRect(nx, p.y, PLAYER_R, r)) && !inPond(nx, p.y, PLAYER_R)) p.x = nx;
      const ny = Math.max(PLAYER_R, Math.min(MAP.h - PLAYER_R, p.y + p.input.my * PLAYER_SPEED * dt));
      if (!obs.some(r => circleHitsRect(p.x, ny, PLAYER_R, r)) && !inPond(p.x, ny, PLAYER_R)) p.y = ny;
      p.aim = p.input.aim;
      p.moving = Math.hypot(p.input.mx, p.input.my) > 0.1;
      // приземление: событие для пыли на клиенте (коллизии в прыжке те же,
      // стены/деревья/воду прыжком не перепрыгнуть)
      if (p.jumpStartAt && now >= p.jumpUntil) {
        p.jumpStartAt = 0;
        room.events.push({ kind: 'land', x: Math.round(p.x), y: Math.round(p.y) });
      }

      // мана регенится всегда, HP — только вне боя
      p.mana = Math.min(MANA_MAX, p.mana + MANA_REGEN * (nearPond(p.x, p.y) ? POND_MANA_MULT : 1) * dt);
      if (now - p.lastDamageAt > HP_REGEN_DELAY_MS) {
        p.hp = Math.min(HP_MAX, p.hp + HP_REGEN * dt);
      }

      // зажатый огонь (правый джойстик / ЛКМ / кнопка 🔥) — то же заклинание огня
      if (p.input.firing) castSpell(room, p, 'fire', p.input.aim, now);
    }

    // огненные шары: движение, стены, стенки, отражения, попадания
    room.balls = room.balls.filter(b => {
      // два подшага, чтобы быстрый шар не пролетал сквозь тонкие стенки
      for (let step = 0; step < 2; step++) {
        b.x += b.vx * dt / 2; b.y += b.vy * dt / 2;
        if (now - b.born > FIRE_LIFE_MS || b.x < 0 || b.x > MAP.w || b.y < 0 || b.y > MAP.h) return false;

        // стена карты или каменная стенка
        for (const r of obs) {
          if (pointInRect(b.x, b.y, r, 3)) {
            if (r.earth) {
              r.earth.hp -= FIRE_DMG;
              room.events.push({ kind: 'earthHit', x: Math.round(b.x), y: Math.round(b.y) });
              if (r.earth.hp <= 0) {
                room.earthWalls = room.earthWalls.filter(w => w !== r.earth);
                room.events.push({ kind: 'earthCrumble', x: Math.round(r.earth.x), y: Math.round(r.earth.y) });
              }
            } else {
              room.events.push({ kind: 'wallHit', x: Math.round(b.x), y: Math.round(b.y) });
            }
            return false;
          }
        }

        // маги
        for (const p of room.players.values()) {
          if (!p.alive || p.id === b.owner) continue;
          if (Math.hypot(p.x - b.x, p.y - b.y) > PLAYER_R + 6) continue;

          if (now < p.shieldUntil) {
            // 💨 отражение: шар летит обратно в стрелявшего и теперь принадлежит отразившему
            const shooter = room.players.get(b.owner);
            let ang;
            if (shooter && shooter.alive) ang = Math.atan2(shooter.y - b.y, shooter.x - b.x);
            else ang = Math.atan2(-b.vy, -b.vx);
            const speed = Math.hypot(b.vx, b.vy) * 1.1;
            b.vx = Math.cos(ang) * speed; b.vy = Math.sin(ang) * speed;
            b.owner = p.id; b.born = now; // отражённому шару даём полное время жизни
            // отодвигаем шар от мага, чтобы он сразу не врезался обратно
            b.x = p.x + Math.cos(ang) * (PLAYER_R + 14);
            b.y = p.y + Math.sin(ang) * (PLAYER_R + 14);
            room.events.push({ kind: 'reflect', x: Math.round(p.x), y: Math.round(p.y) });
            return true; // шар жив, дальше летит в другую сторону
          }
          if (now < p.waterUntil) {
            // 💧 водная защита тушит шар без урона
            room.events.push({ kind: 'extinguish', x: Math.round(b.x), y: Math.round(b.y) });
            return false;
          }
          damagePlayer(room, p, FIRE_DMG, b.owner, now);
          return false;
        }
      }
      return true;
    });

    // снапшот всем в комнате
    const snapshot = JSON.stringify({
      type: 'state', t: now,
      players: [...room.players.values()].map(p => ({
        id: p.id, name: p.name, color: p.color, x: Math.round(p.x), y: Math.round(p.y),
        hp: Math.round(p.hp), mana: Math.round(p.mana), alive: p.alive, aim: p.aim,
        moving: !!p.moving, kills: p.kills, deaths: p.deaths, nearPond: nearPond(p.x, p.y),
        z: jumpHeight(p, now), jumping: now < p.jumpUntil,
        shield: Math.max(0, p.shieldUntil - now), water: Math.max(0, p.waterUntil - now),
        cd: {
          fire: Math.max(0, SPELLS.fire.cd - (now - p.lastCast.fire)),
          earth: Math.max(0, SPELLS.earth.cd - (now - p.lastCast.earth)),
          air: Math.max(0, SPELLS.air.cd - (now - p.lastCast.air)),
          water: Math.max(0, SPELLS.water.cd - (now - p.lastCast.water)),
        },
        respawnIn: p.alive ? 0 : Math.max(0, Math.ceil((p.respawnAt - now) / 1000)),
      })),
      balls: room.balls.map(b => ({ x: Math.round(b.x), y: Math.round(b.y) })),
      earthWalls: room.earthWalls.map(w => ({
        id: w.id, x: Math.round(w.x), y: Math.round(w.y), hp: w.hp, maxHp: w.maxHp,
      })),
      events: room.events,
    });
    room.events = [];
    for (const p of room.players.values()) {
      if (p.ws.readyState === p.ws.OPEN) p.ws.send(snapshot);
    }
  }
}, 1000 / TICK_HZ);

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Магическая арена запущена: http://0.0.0.0:${PORT} (тик ${TICK_HZ} Гц)`);
});
