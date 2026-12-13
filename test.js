'use strict';
// Автоматический тест: поднимает сервер на отдельном порту и проверяет онлайн логику.
// Запуск: npm test
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 3456;
const URL = `ws://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
}

function client() {
  const ws = new WebSocket(URL);
  const c = { ws, joined: null, error: null, state: null, chats: [] };
  ws.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'joined') c.joined = msg;
    if (msg.type === 'error') c.error = msg.message;
    if (msg.type === 'state') c.state = msg;
    if (msg.type === 'chat') c.chats.push(msg);
  });
  c.open = new Promise(r => ws.on('open', r));
  c.send = obj => ws.send(JSON.stringify(obj));
  return c;
}
async function waitFor(fn, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (fn()) return true; await sleep(30); }
  return false;
}

(async () => {
  const server = spawn('node', ['server.js'], {
    cwd: __dirname, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
  });
  try {
    await sleep(600);

    // 1) создание комнаты
    const host = client(); await host.open;
    host.send({ type: 'create', name: 'Хост' });
    check('комната создана, код из 5 символов',
      await waitFor(() => host.joined) && /^[A-Z2-9]{5}$/.test(host.joined.code),
      host.joined && host.joined.code);
    const code = host.joined.code;

    // 2) ещё 4 игрока = всего 5
    const guests = [];
    for (let i = 0; i < 4; i++) {
      const g = client(); await g.open;
      g.send({ type: 'join', name: 'Гость' + (i + 1), code });
      guests.push(g);
    }
    check('5 игроков в комнате',
      await waitFor(() => host.state && host.state.players.length === 5),
      host.state && String(host.state.players.length));

    // 3) 6-й отклонён
    const sixth = client(); await sixth.open;
    sixth.send({ type: 'join', name: 'Шестой', code });
    check('6-й игрок отклонён («комната заполнена»)',
      await waitFor(() => sixth.error) && /заполнена/.test(sixth.error), sixth.error || '');
    sixth.ws.close();

    // 4) движение: хост идёт вправо, позиция на сервере меняется
    const before = host.state.players.find(p => p.id === host.joined.id);
    for (let i = 0; i < 15; i++) { host.send({ type: 'input', mx: 1, my: 0, aim: 0, firing: false }); await sleep(33); }
    const after = host.state.players.find(p => p.id === host.joined.id);
    check('движение меняет позицию на сервере', after.x > before.x + 40, `x ${before.x} → ${after.x}`);

    // 5) стрельба: хост целится точно в гостя, HP гостя падает
    const target = guests[0];
    const targetId = target.joined.id;
    const hpBefore = host.state.players.find(p => p.id === targetId).hp;
    let hpAfter = hpBefore;
    for (let i = 0; i < 60 && hpAfter >= hpBefore; i++) {
      const me = host.state.players.find(p => p.id === host.joined.id);
      const tg = host.state.players.find(p => p.id === targetId);
      const aim = Math.atan2(tg.y - me.y, tg.x - me.x);
      host.send({ type: 'input', mx: 0, my: 0, aim, firing: true });
      await sleep(50);
      hpAfter = host.state.players.find(p => p.id === targetId).hp;
    }
    host.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    check('выстрел снимает HP другому игроку', hpAfter < hpBefore, `HP ${hpBefore} → ${hpAfter}`);

    // 6) мусор не роняет сервер
    host.ws.send('это не json {{{');
    host.send({ type: 'input', mx: 'вверх', my: null, aim: NaN, firing: 'да' });
    host.send({ type: 'teleport', x: 0, y: 0 }); // позицию от клиента не принимаем
    await sleep(200);
    const still = host.state.players.find(p => p.id === host.joined.id);
    check('мусорные сообщения игнорируются, телепорт не работает',
      still.x === after.x || Math.abs(still.x - after.x) < 30, `x=${still.x}`);

    // 7) чат: сообщение получают все в комнате, с ником, цветом и временем
    const other = client(); await other.open;
    other.send({ type: 'create', name: 'Чужой' });
    await waitFor(() => other.joined);
    host.send({ type: 'chat', text: 'Привет, котики!' });
    const gotChat = await waitFor(() =>
      guests[0].chats.some(m => !m.system && m.text === 'Привет, котики!'));
    const chatMsg = guests[0].chats.find(m => m.text === 'Привет, котики!');
    check('чат: сообщение пришло другому игроку с ником, цветом и временем',
      gotChat && chatMsg.name === 'Хост' && !!chatMsg.color && typeof chatMsg.t === 'number',
      chatMsg && `${chatMsg.name} ${chatMsg.color} t=${chatMsg.t}`);
    await sleep(200);
    check('чат: чужая комната сообщение не получила',
      !other.chats.some(m => m.text === 'Привет, котики!'));

    // 8) чат: длинное сообщение обрезается до 200 символов
    await sleep(550); // анти-спам лимит 500 мс
    host.send({ type: 'chat', text: 'я'.repeat(300) });
    check('чат: сообщение длиннее 200 символов обрезано',
      await waitFor(() => guests[0].chats.some(m => m.text.length === 200)));

    // 9) чат: спам режется (из пачки проходит только первое)
    await sleep(550);
    for (let i = 0; i < 5; i++) host.send({ type: 'chat', text: 'burst' + i });
    await sleep(350);
    const bursts = guests[0].chats.filter(m => /^burst\d$/.test(m.text));
    check('чат: анти-спам пропускает 1 сообщение из пачки', bursts.length === 1,
      `прошло: ${bursts.length}`);

    // 10) чат: пустое сообщение игнорируется, системные о входе есть
    await sleep(550);
    const chatsBefore = guests[0].chats.length;
    host.send({ type: 'chat', text: '   ' });
    await sleep(250);
    check('чат: пустое сообщение не рассылается', guests[0].chats.length === chatsBefore);
    check('чат: есть системное сообщение о входе игрока',
      host.chats.some(m => m.system && /теперь в игре/.test(m.text)));

    // 11) отключение убирает игрока + системное сообщение о выходе
    guests[3].ws.close();
    check('отключение убирает игрока из комнаты',
      await waitFor(() => host.state.players.length === 4), String(host.state.players.length));
    check('чат: есть системное сообщение о выходе игрока',
      await waitFor(() => host.chats.some(m => m.system && /больше не в игре/.test(m.text))));

    for (const c of [host, other, ...guests]) { try { c.ws.close(); } catch {} }
  } finally {
    server.kill();
  }
  console.log(failures === 0 ? '\nВсе проверки пройдены ✓' : `\nПровалено проверок: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
})();
