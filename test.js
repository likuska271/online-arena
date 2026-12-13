'use strict';
// Автоматический тест: поднимает сервер на отдельном порту и проверяет онлайн логику.
// Запуск: npm test
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3456;
const URL = `ws://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const http = require('http');
function httpGet(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({host:'127.0.0.1',port,path:pathName}, res => {
      let body=''; res.on('data',d=>body+=d); res.on('end',()=>resolve({status:res.statusCode,body}));
    }).on('error',reject);
  });
}
function clientAt(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const c = { ws, joined:null, state:null };
  ws.on('message', raw => { const msg=JSON.parse(raw); if(msg.type==='joined')c.joined=msg; if(msg.type==='state')c.state=msg; });
  c.open = new Promise(r=>ws.on('open',r)); c.send = obj=>ws.send(JSON.stringify(obj)); return c;
}
let failures = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? '✓' : '✗ FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
}

function client() {
  const ws = new WebSocket(URL);
  const c = { ws, joined: null, error: null, state: null, chats: [], lobby: null };
  ws.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'joined') c.joined = msg;
    if (msg.type === 'error') c.error = msg.message;
    if (msg.type === 'state') c.state = msg;
    if (msg.type === 'chat') c.chats.push(msg);
    if (msg.type === 'lobby') c.lobby = msg.rooms;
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

    // 0) лобби: наблюдатель на первой странице видит пустой список
    const watcher = client(); await watcher.open;
    check('лобби: сначала список комнат пуст',
      await waitFor(() => watcher.lobby) && watcher.lobby.length === 0);

    // 1) создание комнаты
    const host = client(); await host.open;
    host.send({ type: 'create', name: 'Хост' });
    check('комната создана, код из 5 символов',
      await waitFor(() => host.joined) && /^[A-Z2-9]{5}$/.test(host.joined.code),
      host.joined && host.joined.code);
    const code = host.joined.code;
    check('лобби: комната появилась с ником создателя и 1 игроком',
      await waitFor(() => watcher.lobby && watcher.lobby.length === 1 &&
        watcher.lobby[0].code === code && watcher.lobby[0].creator === 'Хост' &&
        watcher.lobby[0].players === 1 && watcher.lobby[0].full === false),
      JSON.stringify(watcher.lobby));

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
    check('лобби: полная комната помечена (5/5, full)',
      await waitFor(() => watcher.lobby && watcher.lobby[0] &&
        watcher.lobby[0].players === 5 && watcher.lobby[0].full === true),
      JSON.stringify(watcher.lobby));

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

    // 5) стрельба и стихии проверяются ниже в отдельной дуэли двух магов

    // 6) мусор не роняет сервер
    host.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    await sleep(150);
    const stoppedX = host.state.players.find(p => p.id === host.joined.id).x;
    host.ws.send('это не json {{{');
    host.send({ type: 'input', mx: 'вверх', my: null, aim: NaN, firing: 'да' });
    host.send({ type: 'teleport', x: 0, y: 0 }); // позицию от клиента не принимаем
    await sleep(200);
    const still = host.state.players.find(p => p.id === host.joined.id);
    check('мусорные сообщения игнорируются, телепорт не работает',
      Math.abs(still.x - stoppedX) < 5, `x=${still.x}`);

    // 7) чат: сообщение получают все в комнате, с ником, цветом и временем
    const other = client(); await other.open;
    other.send({ type: 'create', name: 'Чужой' });
    await waitFor(() => other.joined);
    check('лобби: вторая комната тоже в списке, со своим создателем',
      await waitFor(() => watcher.lobby && watcher.lobby.length === 2 &&
        watcher.lobby.some(r => r.code === other.joined.code && r.creator === 'Чужой')),
      JSON.stringify(watcher.lobby));

    // личная комната: в списке её нет, но вход по коду работает
    const priv = client(); await priv.open;
    priv.send({ type: 'create', name: 'Секрет', public: false });
    await waitFor(() => priv.joined);
    await sleep(300);
    check('лобби: личная комната в списке отсутствует',
      watcher.lobby.length === 2 && !watcher.lobby.some(r => r.code === priv.joined.code),
      JSON.stringify(watcher.lobby));
    const privGuest = client(); await privGuest.open;
    privGuest.send({ type: 'join', name: 'ГостьСекрета', code: priv.joined.code });
    check('личная комната: вход по коду работает',
      await waitFor(() => privGuest.joined) && privGuest.joined.code === priv.joined.code);
    priv.ws.close(); privGuest.ws.close();

    // поиск: проверяем настоящую клиентскую функцию из index.html
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const fnSrc = html.match(/function roomMatches[\s\S]*?\n}/)[0];
    const roomMatches = eval('(' + fnSrc.replace('function roomMatches', 'function') + ')');
    const sample = { code: 'AB3CD', creator: 'Анжелика' };
    check('поиск: по коду и нику, без учёта регистра',
      roomMatches(sample, 'ab3') && roomMatches(sample, 'АНЖЕ') &&
      roomMatches(sample, '') && !roomMatches(sample, 'xyz'));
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

    // 12) вход из списка: наблюдатель жмёт «Войти» (тот же join по коду комнаты)
    watcher.send({ type: 'join', name: 'Наблюдатель', code });
    check('лобби: вход в комнату из списка работает',
      await waitFor(() => watcher.joined) && watcher.joined.code === code);
    watcher.ws.close();
    await waitFor(() => host.state.players.length === 4);

    // 13) создатель вышел — в списке следующий по старшинству; все вышли — комната исчезла
    const watcher2 = client(); await watcher2.open;
    await waitFor(() => watcher2.lobby && watcher2.lobby.some(r => r.code === code));
    host.ws.close();
    check('лобби: создатель вышел — показан следующий игрок',
      await waitFor(() => {
        const r = watcher2.lobby.find(r => r.code === code);
        return r && r.creator === 'Гость1' && r.players === 3;
      }), JSON.stringify(watcher2.lobby));
    for (const c of [other, ...guests]) { try { c.ws.close(); } catch {} }
    check('лобби: после выхода всех список пуст',
      await waitFor(() => watcher2.lobby && watcher2.lobby.length === 0),
      JSON.stringify(watcher2.lobby));
    watcher2.ws.close();

    // ===== Дуэль магов: стихии, мана, КД, стенки, отражение, вода =====
    const A = client(); await A.open;
    A.send({ type: 'create', name: 'МагА' });
    await waitFor(() => A.joined);
    const B = client(); await B.open;
    B.send({ type: 'join', name: 'МагБ', code: A.joined.code });
    await waitFor(() => B.joined && A.state && A.state.players.length === 2);
    const pA = () => A.state.players.find(p => p.id === A.joined.id);
    const pB = () => A.state.players.find(p => p.id === B.joined.id);
    const aimAt = (from, to) => Math.atan2(to.y - from.y, to.x - from.x);
    async function moveTo(c, getMe, tx, ty, timeout = 14000) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        const me = getMe();
        const dx = tx - me.x, dy = ty - me.y, d = Math.hypot(dx, dy);
        if (d < 26) break;
        c.send({ type: 'input', mx: dx / d, my: dy / d, aim: Math.atan2(dy, dx), firing: false });
        await sleep(90);
      }
      c.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
      await sleep(120);
    }

    // спавны разнесены по большой карте
    check('спавны разнесены (двор и домик)', Math.hypot(pA().x-pB().x, pA().y-pB().y) > 500,
      `А=(${pA().x},${pA().y}) Б=(${pB().x},${pB().y})`);
    check('карта большая, с прудом и декором', A.joined.map.w === 2600 && A.joined.map.h === 2000 &&
      !!A.joined.map.pond && A.joined.map.decor.length > 10,
      `${A.joined.map.w}x${A.joined.map.h}`);

    // стена храма: А идёт на север в южную стену храма и упирается
    await moveTo(A, pA, 1100, 1080);
    for (let i = 0; i < 24; i++) { A.send({ type: 'input', mx: 0, my: -1, aim: -Math.PI/2, firing: false }); await sleep(90); }
    A.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    await sleep(200);
    check('сквозь стену храма не пройти', pA().y > 850 && pA().y < 950, `y=${pA().y} (стена 814..850)`);

    // прыжок: сервер поднимает по дуге и возвращает на землю, спам не даёт летать,
    // а в прыжке сквозь стену храма всё равно не пройти (А стоит у южной стены)
    let maxZ = 0, sawJumping = false;
    const zWatch = setInterval(() => {
      const me = pA(); if (!me) return;
      maxZ = Math.max(maxZ, me.z || 0);
      if (me.jumping) sawJumping = true;
    }, 20);
    for (let i = 0; i < 12; i++) {
      A.send({ type: 'jump' }); // спам прыжком в воздухе
      A.send({ type: 'input', mx: 0, my: -1, aim: -Math.PI/2, firing: false });
      await sleep(70);
    }
    A.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    const landed = await waitFor(() => pA().z === 0 && pA().jumping === false, 3000);
    clearInterval(zWatch);
    check('прыжок: маг поднялся по дуге и приземлился', sawJumping && maxZ >= 40 && landed,
      `max z=${maxZ}`);
    check('прыжок: спам не даёт летать и сквозь стену в прыжке не пройти',
      pA().y > 850 && pA().y < 950, `y=${pA().y} (стена 814..850)`);
    // повторный прыжок после приземления снова работает
    await sleep(200);
    A.send({ type: 'jump' });
    check('прыжок: после приземления можно прыгнуть снова',
      await waitFor(() => pA().jumping === true && pA().z > 5, 2000), `z=${pA().z}`);
    await waitFor(() => pA().jumping === false && pA().z === 0, 3000);

    // вход в храм через южный проём и выход Б из домика через восточный проём
    await moveTo(A, pA, 1300, 1080);
    await moveTo(A, pA, 1300, 700);
    check('в храм можно войти через проём', pA().y < 800, `А=(${pA().x},${pA().y})`);
    await moveTo(A, pA, 1300, 1080);
    await moveTo(B, pB, 850, 980);
    check('из домика можно выйти через проём', pB().x > 760, `Б=(${pB().x},${pB().y})`);

    // дерево — препятствие: Б бежит на восток в дерево у дорожки
    await moveTo(B, pB, 700, 1250);
    for (let i = 0; i < 16; i++) { B.send({ type: 'input', mx: 1, my: 0, aim: 0, firing: false }); await sleep(90); }
    B.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    await sleep(200);
    check('сквозь дерево не пройти', pB().x < 805, `x=${pB().x} (ствол на 800..840)`);

    // сходимся во дворе: А слева, Б справа, ~200 единиц друг от друга
    await Promise.all([
      moveTo(A, pA, 1300, 1080),
      (async () => { await moveTo(B, pB, 1100, 1250); await moveTo(B, pB, 1500, 1080); })(),
    ]);
    check('маги сошлись во дворе', Math.abs(pA().x - 1300) < 45 && Math.abs(pB().x - 1500) < 45,
      `А=(${pA().x},${pA().y}) Б=(${pB().x},${pB().y})`);

    // 🔥 огонь: тратит ману и снимает 20 HP
    A.send({ type: 'cast', spell: 'fire', aim: aimAt(pA(), pB()) });
    check('огонь: шар снял 20 HP цели', await waitFor(() => pB().hp === 80), `HP Б=${pB().hp}`);
    check('огонь: мана потрачена (15)', pA().mana <= 88, `мана А=${pA().mana}`);

    // КД огня: спам сразу после выстрела не даёт второй шар и не тратит ману
    const manaBeforeSpam = pA().mana;
    for (let i = 0; i < 4; i++) A.send({ type: 'cast', spell: 'fire', aim: aimAt(pA(), pB()) });
    await sleep(250);
    check('КД: спам огнём в кулдауне не стреляет и не тратит ману',
      A.state.balls.length === 0 && pA().mana >= manaBeforeSpam - 1,
      `шаров=${A.state.balls.length}, мана ${manaBeforeSpam} → ${pA().mana}`);

    // 🪨 земля: стенка перед А блокирует шары Б и разбивается за 3 попадания (60 HP / 20)
    await waitFor(() => pA().mana >= 25 && pA().cd.earth === 0);
    A.send({ type: 'cast', spell: 'earth', aim: 0 });
    check('земля: каменная стенка поднялась (60 HP)',
      await waitFor(() => A.state.earthWalls.length === 1 && A.state.earthWalls[0].hp === 60),
      JSON.stringify(A.state.earthWalls));
    for (const expectedHp of [40, 20]) {
      await waitFor(() => pB().cd.fire === 0 && pB().mana >= 15);
      B.send({ type: 'cast', spell: 'fire', aim: aimAt(pB(), pA()) });
      await waitFor(() => A.state.earthWalls.length === 1 && A.state.earthWalls[0].hp === expectedHp);
    }
    check('земля: стенка держит шары (HP 60→40→20), маг за ней цел',
      A.state.earthWalls[0].hp === 20 && pA().hp === 100,
      `стенка HP=${A.state.earthWalls[0] && A.state.earthWalls[0].hp}, HP А=${pA().hp}`);
    await waitFor(() => pB().cd.fire === 0 && pB().mana >= 15);
    B.send({ type: 'cast', spell: 'fire', aim: aimAt(pB(), pA()) });
    check('земля: третий шар разбивает стенку',
      await waitFor(() => A.state.earthWalls.length === 0) && pA().hp === 100);

    // 💨 воздух: отражение возвращает шар в стрелявшего
    await waitFor(() => pA().mana >= 20 && pA().cd.air === 0 && pB().mana >= 15 && pB().cd.fire === 0);
    const hpBbeforeReflect = pB().hp;
    A.send({ type: 'cast', spell: 'air', aim: 0 });
    await sleep(70);
    B.send({ type: 'cast', spell: 'fire', aim: aimAt(pB(), pA()) });
    check('воздух: отражённый шар ранит стрелявшего',
      await waitFor(() => pB().hp === hpBbeforeReflect - 20) && pA().hp === 100,
      `HP Б ${hpBbeforeReflect} → ${pB().hp}, HP А=${pA().hp}`);

    // 💧 вода: всплеск тушит летящий шар
    await waitFor(() => pA().mana >= 15 && pA().cd.water === 0 && pB().mana >= 15 && pB().cd.fire === 0);
    B.send({ type: 'cast', spell: 'fire', aim: aimAt(pB(), pA()) });
    await sleep(170); // шар уже в радиусе всплеска
    A.send({ type: 'cast', spell: 'water', aim: 0 });
    await sleep(800);
    check('вода: всплеск потушил шар, урона нет',
      pA().hp === 100 && A.state.balls.length === 0,
      `HP А=${pA().hp}, шаров=${A.state.balls.length}`);

    // без маны не стреляет: сливаем ману А огнём на север, пока её не станет < 15
    let noManaOk = false, manaAtFail = null;
    for (let i = 0; i < 10 && !noManaOk; i++) {
      await waitFor(() => pA().cd.fire === 0);
      const manaBefore = pA().mana;
      A.send({ type: 'cast', spell: 'fire', aim: -Math.PI / 2 });
      await sleep(250);
      if (manaBefore < 15) {
        manaAtFail = manaBefore;
        noManaOk = pA().mana >= manaBefore - 1; // мана не потратилась — выстрела не было
      }
    }
    check('без маны огонь не стреляет', noManaOk, `мана при отказе=${manaAtFail}`);

    // 💧 пруд: у берега мана регенится в 2 раза быстрее, в воду зайти нельзя
    await moveTo(A, pA, 1760, 1550, 20000);
    check('маг у пруда (аура включена)', pA().nearPond === true, `А=(${pA().x},${pA().y})`);
    await waitFor(() => pA().mana <= 60, 6000);
    const manaPond0 = pA().mana;
    await sleep(2000);
    const pondGain = pA().mana - manaPond0;
    check('у пруда мана регенится быстрее (x2: ~28 за 2 сек вместо 14)',
      pondGain >= 23, `мана ${manaPond0} → ${pA().mana} (+${pondGain})`);
    for (let i = 0; i < 16; i++) { A.send({ type: 'input', mx: 1, my: 0, aim: 0, firing: false }); await sleep(90); }
    A.send({ type: 'input', mx: 0, my: 0, aim: 0, firing: false });
    await sleep(200);
    check('в пруд зайти нельзя', pA().x < 1830, `x=${pA().x} (берег ~1810)`);
    A.ws.close(); B.ws.close();

    // ===== Редактор карты: /editor, своя map.json и битая карта =====
    const editorPage = await httpGet(PORT, '/editor');
    check('редактор отдаётся по /editor', editorPage.status === 200 && /Редактор карты/.test(editorPage.body),
      `HTTP ${editorPage.status}, ${editorPage.body.length} байт`);
    const mapPage = await httpGet(PORT, '/map.json');
    check('текущая карта отдаётся по /map.json', mapPage.status === 200 && JSON.parse(mapPage.body).objects.length > 50);

    const customMap = JSON.parse(fs.readFileSync(path.join(__dirname,'map.json'),'utf8'));
    customMap.name = 'Тестовая карта';
    customMap.objects.push({id:'test-tree',type:'tree',x:1450,y:1080});
    const customPath = '/tmp/online-arena-custom-map.json';
    fs.writeFileSync(customPath, JSON.stringify(customMap));
    const customServer = spawn('node',['server.js'],{cwd:__dirname,
      env:{...process.env,PORT:'3457',MAP_FILE:customPath},stdio:'ignore'});
    try {
      await sleep(600);
      const c = clientAt(3457); await c.open;
      c.send({type:'create',name:'Картограф'});
      await waitFor(()=>c.joined && c.state);
      check('своя map.json применяется (дерево из редактора на карте)',
        c.joined.map.walls.some(w=>w.kind==='tree' && w.x===1430 && w.y===1060));
      for(let i=0;i<18;i++){c.send({type:'input',mx:1,my:0,aim:0,firing:false});await sleep(90);}
      c.send({type:'input',mx:0,my:0,aim:0,firing:false}); await sleep(200);
      const me=c.state.players[0];
      check('дерево из своей карты блокирует движение', me.x < 1425, `x=${me.x} (ствол 1430..1470)`);
      c.ws.close();
    } finally { customServer.kill(); }

    const brokenPath = '/tmp/online-arena-broken-map.json';
    fs.writeFileSync(brokenPath, '{это не json');
    const brokenServer = spawn('node',['server.js'],{cwd:__dirname,
      env:{...process.env,PORT:'3458',MAP_FILE:brokenPath},stdio:'ignore'});
    try {
      await sleep(600);
      const health = await httpGet(3458,'/health');
      const c = clientAt(3458); await c.open;
      c.send({type:'create',name:'Живучий'});
      const joinedOk = await waitFor(()=>c.joined && c.joined.map.w===2600 && c.joined.map.pond);
      check('битый map.json не роняет сервер, встроенная карта включена',
        health.status===200 && health.body==='ok' && joinedOk);
      c.ws.close();
    } finally { brokenServer.kill(); }
  } finally {
    server.kill();
  }
  console.log(failures === 0 ? '\nВсе проверки пройдены ✓' : `\nПровалено проверок: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
})();
