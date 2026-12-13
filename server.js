'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const TICK_HZ = 30;
const ARENA = { w: 960, h: 640 };
const MAX_PLAYERS = 5;
const PLAYER_R = 18;
const PLAYER_SPEED = 230;      // px/s, сервер ограничивает скорость
const BULLET_SPEED = 560;      // px/s
const BULLET_DMG = 20;
const FIRE_INTERVAL_MS = 170;  // лимит частоты стрельбы на сервере (~6/сек)
const RESPAWN_MS = 3000;
const CHAT_MAX_LEN = 200;      // длиннее обрезаем
const CHAT_INTERVAL_MS = 500;  // анти-спам: не чаще 1 сообщения в 500 мс
const COLORS = ['#a78bfa', '#f472b6', '#38bdf8', '#4ade80', '#fbbf24'];
const SPAWNS = [
  { x: 120, y: 120 }, { x: 840, y: 120 }, { x: 120, y: 520 },
  { x: 840, y: 520 }, { x: 480, y: 320 },
];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // без похожих символов

const rooms = new Map(); // code -> { code, players: Map<id, player>, bullets: [] }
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
    .filter(room => room.players.size > 0 && room.isPublic) // приватные в список не попадают
    .map(room => {
      // создатель — первый вошедший; если он вышел, следующий по старшинству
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
function sendLobby(ws) {
  send(ws, { type: 'lobby', rooms: lobbyRooms() });
}
function broadcastLobby() {
  const raw = JSON.stringify({ type: 'lobby', rooms: lobbyRooms() });
  for (const client of wss.clients) {
    if (!client.playerId && client.readyState === client.OPEN) client.send(raw);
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
  sendLobby(ws); // сразу показываем список комнат на первой странице

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }        // мусор игнорируем
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'lobby') { // клиент может попросить список ещё раз
      if (!ws.playerId) sendLobby(ws);
      return;
    }

    if (msg.type === 'create' || msg.type === 'join') {
      if (ws.playerId) return; // уже в комнате
      let room;
      if (msg.type === 'create') {
        const code = makeCode();
        // свободная комната видна в списке; личная (public:false) — только по коду
        room = { code, players: new Map(), bullets: [], isPublic: msg.public !== false };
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
        x: spawn.x, y: spawn.y, hp: 100, alive: true, respawnAt: 0,
        kills: 0, deaths: 0, aim: 0, lastShot: 0, lastChat: 0,
        input: { mx: 0, my: 0, aim: 0, firing: false },
      };
      room.players.set(player.id, player);
      ws.playerId = player.id;
      ws.roomCode = room.code;
      send(ws, { type: 'joined', id: player.id, code: room.code, arena: ARENA, maxPlayers: MAX_PLAYERS });
      broadcastChat(room, { type: 'chat', system: true, text: `${player.name} теперь в игре 🐱`, t: Date.now() });
      broadcastLobby(); // в лобби обновились создатель/число игроков
      return;
    }

    if (msg.type === 'input') {
      const room = rooms.get(ws.roomCode);
      const p = room && room.players.get(ws.playerId);
      if (!p) return;
      // Клиент шлёт ТОЛЬКО ввод. Позицию от клиента не принимаем вообще.
      let mx = Number(msg.mx), my = Number(msg.my), aim = Number(msg.aim);
      if (!Number.isFinite(mx) || !Number.isFinite(my) || !Number.isFinite(aim)) return;
      const len = Math.hypot(mx, my);
      if (len > 1) { mx /= len; my /= len; } // нельзя бежать быстрее максимума
      p.input = { mx, my, aim, firing: msg.firing === true };
      return;
    }

    if (msg.type === 'chat') {
      const room = rooms.get(ws.roomCode);
      const p = room && room.players.get(ws.playerId);
      if (!p) return; // писать могут только игроки в комнате
      const text = String(msg.text || '').trim().slice(0, CHAT_MAX_LEN);
      if (!text) return;
      const now = Date.now();
      if (now - p.lastChat < CHAT_INTERVAL_MS) return; // анти-спам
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
      room.bullets = room.bullets.filter(b => b.owner !== ws.playerId);
      if (p && room.players.size > 0) {
        broadcastChat(room, { type: 'chat', system: true, text: `${p.name} больше не в игре`, t: Date.now() });
      }
      if (room.players.size === 0) rooms.delete(room.code); // пустая комната удаляется
      broadcastLobby(); // комната изменилась или исчезла из списка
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
    // движение и стрельба
    for (const p of room.players.values()) {
      if (!p.alive) {
        if (now >= p.respawnAt) {
          const s = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
          p.x = s.x; p.y = s.y; p.hp = 100; p.alive = true;
        }
        continue;
      }
      p.x += p.input.mx * PLAYER_SPEED * dt;
      p.y += p.input.my * PLAYER_SPEED * dt;
      p.x = Math.max(PLAYER_R, Math.min(ARENA.w - PLAYER_R, p.x));
      p.y = Math.max(PLAYER_R, Math.min(ARENA.h - PLAYER_R, p.y));
      p.aim = p.input.aim;

      if (p.input.firing && now - p.lastShot >= FIRE_INTERVAL_MS) {
        p.lastShot = now;
        room.bullets.push({
          owner: p.id,
          x: p.x + Math.cos(p.aim) * (PLAYER_R + 6),
          y: p.y + Math.sin(p.aim) * (PLAYER_R + 6),
          vx: Math.cos(p.aim) * BULLET_SPEED,
          vy: Math.sin(p.aim) * BULLET_SPEED,
          born: now,
        });
      }
    }

    // пули и попадания — считает только сервер
    room.bullets = room.bullets.filter(b => {
      b.x += b.vx * dt; b.y += b.vy * dt;
      if (now - b.born > 1400 || b.x < 0 || b.x > ARENA.w || b.y < 0 || b.y > ARENA.h) return false;
      for (const p of room.players.values()) {
        if (!p.alive || p.id === b.owner) continue;
        if (Math.hypot(p.x - b.x, p.y - b.y) <= PLAYER_R + 4) {
          p.hp -= BULLET_DMG;
          if (p.hp <= 0) {
            p.hp = 0; p.alive = false; p.deaths++; p.respawnAt = now + RESPAWN_MS;
            const shooter = room.players.get(b.owner);
            if (shooter) shooter.kills++;
          }
          return false; // пуля потрачена
        }
      }
      return true;
    });

    // снапшот всем в комнате
    const snapshot = JSON.stringify({
      type: 'state', t: now,
      players: [...room.players.values()].map(p => ({
        id: p.id, name: p.name, color: p.color, x: Math.round(p.x), y: Math.round(p.y),
        hp: p.hp, alive: p.alive, aim: p.aim, kills: p.kills, deaths: p.deaths,
        respawnIn: p.alive ? 0 : Math.max(0, Math.ceil((p.respawnAt - now) / 1000)),
      })),
      bullets: room.bullets.map(b => ({ x: Math.round(b.x), y: Math.round(b.y) })),
    });
    for (const p of room.players.values()) {
      if (p.ws.readyState === p.ws.OPEN) p.ws.send(snapshot);
    }
  }
}, 1000 / TICK_HZ);

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Онлайн-арена запущена: http://0.0.0.0:${PORT} (тик ${TICK_HZ} Гц)`);
});
