'use strict';
/*
 * Автоматический тест онлайн-«Небесного Дракончика»:
 * лобби, публичные/личные комнаты, лимит 5, движение, рекорды, чат и его
 * изоляция, смерти/респавн/зритель/gameOver, новая игра, удаление комнаты.
 * Запуск: npm test (сервер поднимается на свободном порту с ALLOW_TEST_HOOKS=1).
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const WebSocket = require('ws');

let checks = 0;
let failures = 0;
function check(name, cond) {
  checks++;
  if (cond) {
    console.log(`  ok ${checks}. ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${checks}. ${name}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}
function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

class Client {
  constructor(port) {
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch (e) { return; }
      this.messages.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(msg)) { clearTimeout(w.timer); w.resolve(msg); return false; }
        return true;
      });
    });
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  // Ждать сообщение по предикату; already=true — искать и среди уже полученных
  waitFor(pred, desc, timeoutMs = 7000, already = false) {
    if (already) {
      const found = this.messages.find(pred);
      if (found) return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`Таймаут ожидания: ${desc}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  lastState() {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].type === 'state') return this.messages[i];
    }
    return null;
  }
  meIn(state, id) { return state && state.players.find((p) => p.id === id); }
  waitState(pred, desc, timeoutMs = 7000) {
    return this.waitFor((m) => m.type === 'state' && pred(m), desc, timeoutMs);
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: String(port), ALLOW_TEST_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  const clients = [];
  const mk = async () => {
    const c = new Client(port);
    clients.push(c);
    await c.open();
    return c;
  };

  try {
    // Ждём /health
    let health = null;
    for (let i = 0; i < 50 && !health; i++) {
      try {
        const res = await httpGet(port, '/health');
        if (res.status === 200) health = res;
      } catch (e) { await sleep(100); }
    }
    check('/health отвечает ok', !!health && health.body === 'ok');
    const root = await httpGet(port, '/');
    check('GET / раздаёт index.html (200)', root.status === 200 && root.body.length > 100);
    const notFound = await httpGet(port, '/editor');
    check('GET /editor -> 404', notFound.status === 404);

    // Лобби пустое при подключении
    const a = await mk();
    const lobby0 = await a.waitFor((m) => m.type === 'lobby', 'первое лобби');
    check('лобби пустое при подключении', Array.isArray(lobby0.rooms) && lobby0.rooms.length === 0);

    // Создание публичной комнаты
    a.send({ type: 'create', name: 'Лика', skin: 'fire', public: true });
    const joinedA = await a.waitFor((m) => m.type === 'joined', 'joined создателя');
    check('create: код из 5 символов', typeof joinedA.code === 'string' && joinedA.code.length === 5);
    check('create: public=true, you задан', joinedA.public === true && typeof joinedA.you === 'number');

    // Публичная комната видна в лобби с ником создателя
    const b = await mk();
    const lobby1 = await b.waitFor((m) => m.type === 'lobby', 'лобби второго клиента');
    const roomInLobby = lobby1.rooms.find((r) => r.code === joinedA.code);
    check('публичная комната видна в лобби', !!roomInLobby);
    check('в лобби ник создателя, count=1, max=5',
      !!roomInLobby && roomInLobby.creator === 'Лика' && roomInLobby.count === 1 && roomInLobby.max === 5);

    // Второй игрок входит по коду
    b.send({ type: 'join', code: joinedA.code, name: 'Борис', skin: 'ice' });
    const joinedB = await b.waitFor((m) => m.type === 'joined', 'joined второго');
    check('join по коду: та же комната', joinedB.code === joinedA.code && joinedB.you !== joinedA.you);

    // State приходит, дракон движется
    const state1 = await a.waitState((s) => s.players.length === 2, 'state с двумя игроками');
    check('state: 2 игрока, объекты и события на месте',
      !!state1.objects && Array.isArray(state1.objects.meats) &&
      Array.isArray(state1.objects.trees) && Array.isArray(state1.events) &&
      typeof state1.tick === 'number' && typeof state1.time === 'number');
    const meA1 = a.meIn(state1, joinedA.you);
    check('старт: lives=5, hp около 100, alive', meA1.lives === 5 && meA1.hp > 90 && meA1.alive === true);
    await sleep(800);
    const state2 = a.lastState();
    const meA2 = a.meIn(state2, joinedA.you);
    check('дракон движется (x растёт)', meA2.x > meA1.x + 50);

    // Рекорд высоты > 0 и виден второму игроку
    check('recordAlt > 0 у создателя', meA2.recordAlt > 0);
    const stateB = b.lastState();
    const aSeenByB = b.meIn(stateB, joinedA.you);
    check('recordAlt создателя виден второму игроку',
      !!aSeenByB && aSeenByB.recordAlt > 0 && aSeenByB.name === 'Лика' && aSeenByB.skin === 'fire');

    // Ввод принимается, мусор игнорируется
    a.send({ type: 'input', left: false, right: true, tuck: true });
    a.ws.send('не json');
    a.send({ type: 'какой-то мусор', x: 1 });
    await sleep(300);
    a.send({ type: 'input', left: false, right: false, tuck: false });
    check('мусорные сообщения не роняют сервер', !!a.lastState());

    // Чат: доходит с ником и временем, анти-спам режет второе подряд
    a.send({ type: 'chat', text: 'Привет, драконы!' });
    a.send({ type: 'chat', text: 'спам-спам' });
    const chatMsg = await b.waitFor(
      (m) => m.type === 'chat' && m.text === 'Привет, драконы!', 'чат у второго');
    check('чат доходит с ником и временем',
      chatMsg.name === 'Лика' && typeof chatMsg.time === 'number' && chatMsg.system === false);
    await sleep(700);
    check('анти-спам: второе сообщение за 500 мс отброшено',
      !b.messages.some((m) => m.type === 'chat' && m.text === 'спам-спам'));

    // Личная комната не видна в лобби, но join по коду работает
    const c = await mk();
    c.send({ type: 'create', name: 'Секрет', skin: 'pink', public: false });
    const joinedC = await c.waitFor((m) => m.type === 'joined', 'joined личной комнаты');
    check('личная комната создана, public=false', joinedC.public === false);
    const d = await mk();
    const lobby2 = await d.waitFor((m) => m.type === 'lobby', 'лобби для проверки личной');
    check('личная комната не видна в лобби',
      !lobby2.rooms.some((r) => r.code === joinedC.code) &&
      lobby2.rooms.some((r) => r.code === joinedA.code));
    d.send({ type: 'join', code: joinedC.code.toLowerCase(), name: 'Гость', skin: 'cosmic' });
    const joinedD = await d.waitFor((m) => m.type === 'joined', 'join в личную по коду');
    check('join в личную комнату по коду работает', joinedD.code === joinedC.code);

    // Изоляция чата: чужая комната не получает
    await sleep(600); // переждать анти-спам
    a.send({ type: 'chat', text: 'секрет первой комнаты' });
    await b.waitFor((m) => m.type === 'chat' && m.text === 'секрет первой комнаты', 'чат своей комнаты');
    await sleep(600);
    check('чужая комната чат не получает',
      !c.messages.some((m) => m.type === 'chat' && m.text === 'секрет первой комнаты') &&
      !d.messages.some((m) => m.type === 'chat' && m.text === 'секрет первой комнаты'));

    // Системное сообщение о входе
    check('системное сообщение о входе было',
      b.messages.some((m) => m.type === 'chat' && m.system === true && m.text.includes('Борис')));

    // Заполняем первую комнату до 5 (заодно: обрезка имени и валидация скина)
    const e = await mk();
    e.send({ type: 'join', code: joinedA.code, name: 'ОченьДлинноеИмяИгрока123', skin: 'несуществующий' });
    const joinedE = await e.waitFor((m) => m.type === 'joined', 'join третьего');
    const f = await mk();
    f.send({ type: 'join', code: joinedA.code, name: 'Фёдор', skin: 'emerald' });
    await f.waitFor((m) => m.type === 'joined', 'join четвёртого');
    const g = await mk();
    g.send({ type: 'join', code: joinedA.code, name: 'Галина', skin: 'blackgold' });
    const joinedG = await g.waitFor((m) => m.type === 'joined', 'join пятого');
    const state5 = await a.waitState((s) => s.players.length === 5, 'state с пятью игроками');
    check('в комнате 5 игроков', state5.players.length === 5);
    const eSeen = a.meIn(state5, joinedE.you);
    check('имя обрезано до 16 символов, плохой скин заменён на fire',
      eSeen.name.length === 16 && eSeen.skin === 'fire');
    const gSeen = a.meIn(state5, joinedG.you);
    check('скин blackgold нормализован в obsidian (реальный id исходника)',
      gSeen.skin === 'obsidian');

    // Шестой — отказ; несуществующая комната — отказ
    const h = await mk();
    h.send({ type: 'join', code: joinedA.code, name: 'Шестой', skin: 'fire' });
    const errFull = await h.waitFor((m) => m.type === 'error', 'ошибка полной комнаты');
    check('6-й игрок получает отказ по-русски', /полная/.test(errFull.message));
    h.send({ type: 'join', code: '00000', name: 'Шестой', skin: 'fire' });
    const errNotFound = await h.waitFor(
      (m) => m.type === 'error' && /не найдена/.test(m.message), 'ошибка не найдена');
    check('несуществующая комната — ошибка по-русски', !!errNotFound);

    // Соло-комната для проверки gameOver (умирает параллельно с A)
    const solo = await mk();
    solo.send({ type: 'create', name: 'Соло', skin: 'ice', public: false });
    const joinedSolo = await solo.waitFor((m) => m.type === 'joined', 'joined соло');

    const recordAltBefore = a.meIn(a.lastState(), joinedA.you).recordAlt;
    const recordScoreBefore = a.meIn(a.lastState(), joinedA.you).recordScore;
    check('рекорд высоты зафиксирован до смертей', recordAltBefore > 0);

    // Цикл смертей: testKill отнимает жизнь, респавн через ~2 сек, 5-я смерть — зритель
    async function deathCycle(client, you, label, firstChecks) {
      for (let death = 1; death <= 5; death++) {
        await client.waitState((s) => {
          const me = client.meIn(s, you);
          return me && me.alive;
        }, `${label}: жив перед смертью ${death}`, 9000);
        client.send({ type: 'testKill' });
        const deadState = await client.waitState((s) => {
          const me = client.meIn(s, you);
          return me && !me.alive && me.lives === 5 - death;
        }, `${label}: смерть ${death}`, 9000);
        const me = client.meIn(deadState, you);
        if (death === 1 && firstChecks) {
          check('testKill отнимает жизнь 5->4', me.lives === 4 && me.alive === false);
          check('после смерти respawnIn > 0', me.respawnIn > 0 && me.respawnIn <= 2);
          check('событие death пришло в state',
            deadState.events.some((ev) => ev.kind === 'death' && ev.playerId === you));
        }
        if (death < 5) {
          const backState = await client.waitState((s) => {
            const m2 = client.meIn(s, you);
            return m2 && m2.alive && m2.lives === 5 - death;
          }, `${label}: респавн ${death}`, 9000);
          if (death === 1 && firstChecks) {
            const meBack = client.meIn(backState, you);
            check('респавн: снова alive, HP=100, maxAlt с нуля',
              meBack.alive === true && meBack.hp > 99 && meBack.maxAlt < 30);
          }
        } else {
          check(`${label}: 5 смертей -> spectator, lives=0`,
            me.spectator === true && me.alive === false && me.lives === 0);
        }
      }
    }
    await Promise.all([
      deathCycle(a, joinedA.you, 'создатель', true),
      deathCycle(solo, joinedSolo.you, 'соло', false)
    ]);

    // Все зрители в соло-комнате -> gameOver
    const overState = await solo.waitState((s) => s.gameOver === true, 'gameOver соло', 9000);
    check('все зрители -> gameOver=true', overState.gameOver === true);
    const mainState = a.lastState();
    check('в главной комнате gameOver=false (остальные живы)', mainState.gameOver === false);

    // Новая игра от другого игрока: жизни/очки сброс, рекорды сохранены
    b.send({ type: 'newGame' });
    const freshState = await a.waitState((s) =>
      s.players.length === 5 && s.players.every((p) => p.lives === 5 && p.alive && !p.spectator),
      'state после newGame', 9000);
    const meFresh = a.meIn(freshState, joinedA.you);
    check('newGame: всем lives=5, alive, не зрители', true);
    check('newGame: score=0 и HP=100', meFresh.score === 0 && meFresh.hp > 99);
    check('newGame: рекорды комнаты сохранены',
      meFresh.recordAlt >= recordAltBefore && meFresh.recordAlt > 0 &&
      meFresh.recordScore >= recordScoreBefore);
    check('newGame: gameOver сброшен', freshState.gameOver === false);

    // Все вышли -> комната исчезла из лобби
    for (const cl of [a, b, e, f, g]) cl.send({ type: 'leave' });
    await sleep(500);
    const watcher = await mk();
    const lobby3 = await watcher.waitFor((m) => m.type === 'lobby', 'лобби после выхода всех');
    check('все вышли -> комната исчезла из лобби',
      !lobby3.rooms.some((r) => r.code === joinedA.code));

    // Закрываем остальные комнаты, лобби снова пустое
    for (const cl of [c, d, solo, h, watcher]) cl.close();
    await sleep(500);
    const last = await mk();
    const lobby4 = await last.waitFor((m) => m.type === 'lobby', 'финальное лобби');
    check('все комнаты закрыты -> лобби пустое', lobby4.rooms.length === 0);
  } catch (err) {
    failures++;
    console.log(`  FAIL: исключение: ${err.message}`);
    if (serverLog) console.log('--- лог сервера ---\n' + serverLog);
  } finally {
    for (const cl of clients) cl.close();
    server.kill('SIGTERM');
    await sleep(200);
    try { server.kill('SIGKILL'); } catch (e) {}
  }

  console.log(`\nПроверок: ${checks}, провалено: ${failures}`);
  console.log(failures === 0 ? 'PASS' : 'FAIL');
  process.exit(failures === 0 ? 0 : 1);
}

main();
