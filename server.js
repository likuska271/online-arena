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
// Карта лежит в map.json и редактируется страницей /editor. Сервер проверяет
// файл при запуске: если map.json нет, он битый или в нём нет спавнов,
// включается встроенная карта ниже и игра не падает.
const DEFAULT_MAP_DATA = {
  "version": 1,
  "name": "Храм стихий",
  "width": 2600,
  "height": 2000,
  "objects": [
    {
      "id": "o1",
      "type": "zone",
      "x": 0,
      "y": 0,
      "w": 2600,
      "h": 2000,
      "kind": "forestfloor",
      "order": 0
    },
    {
      "id": "o2",
      "type": "zone",
      "x": 220,
      "y": 220,
      "w": 2160,
      "h": 1560,
      "kind": "grass",
      "order": 1
    },
    {
      "id": "o3",
      "type": "zone",
      "x": 850,
      "y": 850,
      "w": 900,
      "h": 600,
      "kind": "stone",
      "order": 2
    },
    {
      "id": "o4",
      "type": "zone",
      "x": 1220,
      "y": 850,
      "w": 160,
      "h": 900,
      "kind": "dirt",
      "order": 3
    },
    {
      "id": "o5",
      "type": "zone",
      "x": 760,
      "y": 930,
      "w": 460,
      "h": 110,
      "kind": "dirt",
      "order": 4
    },
    {
      "id": "o6",
      "type": "zone",
      "x": 1300,
      "y": 1450,
      "w": 560,
      "h": 110,
      "kind": "dirt",
      "order": 5
    },
    {
      "id": "o7",
      "type": "temple",
      "x": 950,
      "y": 250,
      "w": 700,
      "h": 600,
      "southEntranceX": 1300,
      "eastEntranceY": 570,
      "order": 3.5
    },
    {
      "id": "o8",
      "type": "cottage",
      "x": 300,
      "y": 780,
      "w": 460,
      "h": 400,
      "eastEntranceY": 980,
      "order": 4.5
    },
    {
      "id": "o9",
      "type": "column",
      "x": 1148,
      "y": 458
    },
    {
      "id": "o10",
      "type": "column",
      "x": 1448,
      "y": 458
    },
    {
      "id": "o11",
      "type": "column",
      "x": 1148,
      "y": 678
    },
    {
      "id": "o12",
      "type": "column",
      "x": 1448,
      "y": 678
    },
    {
      "id": "o13",
      "type": "tree",
      "x": 180,
      "y": 180
    },
    {
      "id": "o14",
      "type": "tree",
      "x": 420,
      "y": 140
    },
    {
      "id": "o15",
      "type": "tree",
      "x": 700,
      "y": 220
    },
    {
      "id": "o16",
      "type": "redtree",
      "x": 180,
      "y": 520
    },
    {
      "id": "o17",
      "type": "tree",
      "x": 520,
      "y": 430
    },
    {
      "id": "o18",
      "type": "tree",
      "x": 820,
      "y": 300
    },
    {
      "id": "o19",
      "type": "tree",
      "x": 1850,
      "y": 220
    },
    {
      "id": "o20",
      "type": "tree",
      "x": 2150,
      "y": 160
    },
    {
      "id": "o21",
      "type": "tree",
      "x": 2420,
      "y": 300
    },
    {
      "id": "o22",
      "type": "tree",
      "x": 1980,
      "y": 520
    },
    {
      "id": "o23",
      "type": "redtree",
      "x": 2320,
      "y": 620
    },
    {
      "id": "o24",
      "type": "tree",
      "x": 2480,
      "y": 900
    },
    {
      "id": "o25",
      "type": "tree",
      "x": 180,
      "y": 1450
    },
    {
      "id": "o26",
      "type": "tree",
      "x": 420,
      "y": 1650
    },
    {
      "id": "o27",
      "type": "tree",
      "x": 700,
      "y": 1500
    },
    {
      "id": "o28",
      "type": "tree",
      "x": 250,
      "y": 1850
    },
    {
      "id": "o29",
      "type": "tree",
      "x": 620,
      "y": 1850
    },
    {
      "id": "o30",
      "type": "redtree",
      "x": 950,
      "y": 1750
    },
    {
      "id": "o31",
      "type": "tree",
      "x": 1850,
      "y": 1050
    },
    {
      "id": "o32",
      "type": "tree",
      "x": 2250,
      "y": 980
    },
    {
      "id": "o33",
      "type": "tree",
      "x": 2480,
      "y": 1250
    },
    {
      "id": "o34",
      "type": "tree",
      "x": 1200,
      "y": 1850
    },
    {
      "id": "o35",
      "type": "tree",
      "x": 1550,
      "y": 1750
    },
    {
      "id": "o36",
      "type": "tree",
      "x": 820,
      "y": 1250
    },
    {
      "id": "o37",
      "type": "redtree",
      "x": 2050,
      "y": 760
    },
    {
      "id": "o38",
      "type": "tree",
      "x": 760,
      "y": 620
    },
    {
      "id": "o39",
      "type": "tree",
      "x": 1760,
      "y": 420
    },
    {
      "id": "o40",
      "type": "tree",
      "x": 1050,
      "y": 120
    },
    {
      "id": "o41",
      "type": "tree",
      "x": 1450,
      "y": 130
    },
    {
      "id": "o42",
      "type": "tree",
      "x": 350,
      "y": 1250
    },
    {
      "id": "o43",
      "type": "arch",
      "x": 1300,
      "y": 832
    },
    {
      "id": "o44",
      "type": "statue",
      "x": 1020,
      "y": 1020
    },
    {
      "id": "o45",
      "type": "statue",
      "x": 1580,
      "y": 1020
    },
    {
      "id": "o46",
      "type": "brazier",
      "x": 1080,
      "y": 360
    },
    {
      "id": "o47",
      "type": "brazier",
      "x": 1520,
      "y": 360
    },
    {
      "id": "o48",
      "type": "brazier",
      "x": 1080,
      "y": 740
    },
    {
      "id": "o49",
      "type": "brazier",
      "x": 1520,
      "y": 740
    },
    {
      "id": "o50",
      "type": "brazier",
      "x": 1130,
      "y": 915
    },
    {
      "id": "o51",
      "type": "brazier",
      "x": 1470,
      "y": 915
    },
    {
      "id": "o52",
      "type": "lantern",
      "x": 900,
      "y": 900
    },
    {
      "id": "o53",
      "type": "lantern",
      "x": 1700,
      "y": 900
    },
    {
      "id": "o54",
      "type": "lantern",
      "x": 900,
      "y": 1400
    },
    {
      "id": "o55",
      "type": "lantern",
      "x": 1700,
      "y": 1400
    },
    {
      "id": "o56",
      "type": "lantern",
      "x": 820,
      "y": 895
    },
    {
      "id": "o57",
      "type": "lantern",
      "x": 1780,
      "y": 1405
    },
    {
      "id": "o58",
      "type": "barrels",
      "x": 430,
      "y": 900
    },
    {
      "id": "o59",
      "type": "barrels",
      "x": 1620,
      "y": 1300
    },
    {
      "id": "o60",
      "type": "barrels",
      "x": 650,
      "y": 1080
    },
    {
      "id": "o61",
      "type": "pond",
      "x": 2150,
      "y": 1550,
      "rx": 340,
      "ry": 250
    },
    {
      "id": "o62",
      "type": "spawn",
      "x": 1300,
      "y": 1080
    },
    {
      "id": "o63",
      "type": "spawn",
      "x": 530,
      "y": 980
    },
    {
      "id": "o64",
      "type": "spawn",
      "x": 350,
      "y": 350
    },
    {
      "id": "o65",
      "type": "spawn",
      "x": 1760,
      "y": 1550
    },
    {
      "id": "o66",
      "type": "spawn",
      "x": 1300,
      "y": 560
    }
  ]
};
const MAP_POINT_TYPES = new Set(['tree','redtree','column','arch','statue','brazier','lantern','barrels','spawn']);
const MAP_RECT_TYPES = new Set(['zone','wall','temple','cottage']);
const MAP_ZONE_KINDS = new Set(['forestfloor','grass','stone','dirt','templefloor','wood']);
const MAP_WALL_KINDS = new Set(['templewall','cottagewall','stonewall','vinewall']);
const MAP_SIDES = new Set(['north','west','east','south']);
const clampNum = (v, lo, hi, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
};
function sanitizeMapData(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.objects)) return null;
  const width = clampNum(raw.width, 800, 6000, NaN);
  const height = clampNum(raw.height, 600, 5000, NaN);
  if (!Number.isFinite(width) || !Number.isFinite(height) || raw.objects.length > 600) return null;
  const objects = [];
  let ponds = 0, zones = 0, spawns = 0;
  for (const [index, o] of raw.objects.entries()) {
    if (!o || typeof o !== 'object' || typeof o.type !== 'string') continue;
    const base = { id: String(o.id || ('o' + (index + 1))).slice(0, 40), type: o.type };
    if (MAP_POINT_TYPES.has(o.type)) {
      if (o.type === 'spawn' && ++spawns > 20) continue;
      objects.push({ ...base,
        x: Math.round(clampNum(o.x, 24, width - 24, width / 2)),
        y: Math.round(clampNum(o.y, 24, height - 24, height / 2)) });
    } else if (MAP_RECT_TYPES.has(o.type)) {
      const minW = (o.type === 'temple' || o.type === 'cottage') ? 240 : 24;
      const minH = (o.type === 'temple' || o.type === 'cottage') ? 200 : 24;
      const w = Math.round(clampNum(o.w, minW, Math.min(width, 2200), minW));
      const h = Math.round(clampNum(o.h, minH, Math.min(height, 1800), minH));
      const obj = { ...base, w, h,
        x: Math.round(clampNum(o.x, 0, Math.max(0, width - w), 0)),
        y: Math.round(clampNum(o.y, 0, Math.max(0, height - h), 0)) };
      if (o.type === 'zone') {
        if (++zones > 120 || !MAP_ZONE_KINDS.has(o.kind)) continue;
        obj.kind = o.kind;
        obj.order = clampNum(o.order, -100, 1000, index);
      }
      if (o.type === 'wall') {
        obj.kind = MAP_WALL_KINDS.has(o.kind) ? o.kind : 'stonewall';
        obj.side = MAP_SIDES.has(o.side) ? o.side : (obj.h >= obj.w ? 'west' : 'north');
      }
      if (o.type === 'temple' || o.type === 'cottage') {
        obj.order = clampNum(o.order, -100, 1000, index);
        if (Number.isFinite(Number(o.southEntranceX))) obj.southEntranceX = Math.round(clampNum(o.southEntranceX, obj.x + 90, obj.x + obj.w - 90, obj.x + obj.w / 2));
        if (Number.isFinite(Number(o.eastEntranceY))) obj.eastEntranceY = Math.round(clampNum(o.eastEntranceY, obj.y + 80, obj.y + obj.h - 80, obj.y + obj.h / 2));
      }
      objects.push(obj);
    } else if (o.type === 'pond') {
      if (++ponds > 1) continue;
      objects.push({ ...base,
        x: Math.round(clampNum(o.x, 80, width - 80, width / 2)),
        y: Math.round(clampNum(o.y, 80, height - 80, height / 2)),
        rx: Math.round(clampNum(o.rx, 80, 800, 300)),
        ry: Math.round(clampNum(o.ry, 60, 600, 220)) });
    }
    // неизвестные типы просто пропускаем
  }
  if (!objects.some(o => o.type === 'spawn')) return null;
  return { version: 1, name: String(raw.name || 'Карта').slice(0, 60), width, height, objects };
}
function buildingWalls(o) {
  const kind = o.type === 'temple' ? 'templewall' : 'cottagewall';
  const t = 36, walls = [
    { x:o.x, y:o.y, w:o.w, h:t, kind, side:'north' },
    { x:o.x, y:o.y, w:t, h:o.h, kind, side:'west' },
  ];
  // восточная стена с проёмом
  const ey = o.eastEntranceY || (o.y + o.h / 2), gap = 100;
  const e1 = Math.max(0, (ey - gap / 2) - o.y), e2y = ey + gap / 2;
  if (e1 > 0) walls.push({ x:o.x + o.w - t, y:o.y, w:t, h:e1, kind, side:'east' });
  if (o.y + o.h - e2y > 0) walls.push({ x:o.x + o.w - t, y:e2y, w:t, h:o.y + o.h - e2y, kind, side:'east' });
  if (o.type === 'temple') {
    // южная стена храма с широким входом под аркой
    const sx = o.southEntranceX || (o.x + o.w / 2), sgap = 120;
    const s1 = Math.max(0, (sx - sgap / 2) - o.x), s2x = sx + sgap / 2;
    if (s1 > 0) walls.push({ x:o.x, y:o.y + o.h - t, w:s1, h:t, kind, side:'south' });
    if (o.x + o.w - s2x > 0) walls.push({ x:s2x, y:o.y + o.h - t, w:o.x + o.w - s2x, h:t, kind, side:'south' });
  } else {
    walls.push({ x:o.x, y:o.y + o.h - t, w:o.w, h:t, kind, side:'south' });
  }
  return walls;
}
function deriveMap(data) {
  const walls = [], decor = [], zones = [], spawns = [];
  let pond = null;
  for (const o of data.objects) {
    if (o.type === 'zone') zones.push({ x:o.x, y:o.y, w:o.w, h:o.h, kind:o.kind, order:o.order });
    else if (o.type === 'temple' || o.type === 'cottage') {
      walls.push(...buildingWalls(o));
      zones.push({ x:o.x, y:o.y, w:o.w, h:o.h,
        kind:o.type === 'temple' ? 'templefloor' : 'wood', order:o.order });
    }
    else if (o.type === 'wall') walls.push({ x:o.x, y:o.y, w:o.w, h:o.h, kind:o.kind, side:o.side });
    else if (o.type === 'tree' || o.type === 'redtree')
      walls.push({ x:o.x - 20, y:o.y - 20, w:40, h:40, kind:o.type });
    else if (o.type === 'column') walls.push({ x:o.x - 28, y:o.y - 28, w:56, h:56, kind:'column' });
    else if (o.type === 'pond') pond = { x:o.x, y:o.y, rx:o.rx, ry:o.ry };
    else if (o.type === 'spawn') spawns.push({ x:o.x, y:o.y });
    else decor.push({ kind:o.type, x:o.x, y:o.y });
  }
  zones.sort((a, b) => a.order - b.order);
  return { map:{ w:data.width, h:data.height }, walls, decor, zones, spawns, pond };
}
function loadMapData() {
  const file = process.env.MAP_FILE || path.join(__dirname, 'map.json');
  try {
    const data = sanitizeMapData(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (data) { console.log('Карта загружена из map.json:', data.name); return data; }
    console.warn('map.json не прошёл проверку — включена встроенная карта');
  } catch (e) {
    console.warn('map.json не найден или битый — включена встроенная карта');
  }
  return sanitizeMapData(JSON.parse(JSON.stringify(DEFAULT_MAP_DATA)));
}
const MAP_DATA = loadMapData();
const derivedMap = deriveMap(MAP_DATA);
const MAP = derivedMap.map;
const WALLS = derivedMap.walls;
const DECOR = derivedMap.decor;
const ZONES = derivedMap.zones;
const SPAWNS = derivedMap.spawns;
const POND = derivedMap.pond;
const POND_MANA_MULT = 2;       // у пруда мана регенится в 2 раза быстрее
const POND_AURA = 190;          // насколько от берега действует аура пруда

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
function inPond(x, y, pad = 0) {
  return !!POND && Math.hypot((x - POND.x) / (POND.rx + pad), (y - POND.y) / (POND.ry + pad)) < 1;
}
function nearPond(x, y) {
  return !!POND && Math.hypot((x - POND.x) / (POND.rx + POND_AURA), (y - POND.y) / (POND.ry + POND_AURA)) <= 1;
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
let editorHtml = null;
try { editorHtml = fs.readFileSync(path.join(__dirname, 'editor.html')); } catch {}
const httpServer = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(indexHtml);
  } else if ((url === '/editor' || url === '/editor.html') && editorHtml) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(editorHtml);
  } else if (url === '/map.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(MAP_DATA, null, 2));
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
