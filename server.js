const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const os = require('node:os');

const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const three = fs.readFileSync(path.join(__dirname, 'three.min.js'));
const icon = fs.readFileSync(path.join(__dirname, 'icon.png'));
const manifest = fs.readFileSync(path.join(__dirname, 'manifest.webmanifest'));
const bases = [{ x: 120, y: 298 }, { x: 880, y: 298 }];
const shelters = [{ x: 71, y: 206 }, { x: 929, y: 206 }];
const upgradeCost = 2;
const upgradeDuration = 20000;
const cleanerMaxLevel = 3;
const biteRange = 52;
const botLevels = new Map([
  ['easy', { reaction: 700, range: 150, defenseSpeed: 185 }],
  ['normal', { reaction: 0, range: 200, defenseSpeed: 240 }],
  ['hard', { reaction: 0, range: 275, defenseSpeed: 275 }]
]);
const hideDuration = 15000;
const cleaningSeconds = [23, 18, 14, 11];
const furniture = [
  [134, 135, 'gauč'], [338, 137, 'pelíšek'], [215, 285, 'květina'],
  [340, 438, 'stolek'], [134, 442, 'škrabadlo'],
  [866, 135, 'gauč'], [662, 137, 'pelíšek'], [785, 285, 'květina'],
  [660, 438, 'stolek'], [866, 442, 'škrabadlo']
].map(([x, y, kind], id) => ({ id, x, y, kind, team: Number(id >= 5), marked: false, markKind: null }));
const players = new Map();
let winner = null;
let started = 0;
let ended = 0;
let botSince = 0;
const limit = (n, min, max) => Math.min(max, Math.max(min, n));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const emptyInput = () => ({ x: 0, y: 0, action: null, bite: false });

function newCleaner(team) {
  return { ...shelters[team], team, upgrades: [], mode: 'idle', target: -1,
    progress: 0, hideUntil: 0 };
}
const cleaners = shelters.map((_, team) => newCleaner(team));

function resetPlayer(player) {
  const { x, y } = bases[player.team];
  const peers = [...players.values()].filter(p => p !== player && p.team === player.team).length;
  Object.assign(player, { x, y: y + (peers % 4) * 28, face: player.team ? -1 : 1,
    coins: 0, score: 0, pawUntil: 0, bladderUntil: 0, target: -1, action: null, markStartedAt: 0,
    progress: 0, moving: false, water: true, bittenUntil: 0, input: emptyInput(), inputAt: 0 });
}

function addPlayer(session, name, team, difficulty, bot = false) {
  const player = { id: randomUUID(), session, name, team, bot, difficulty, seen: Date.now() };
  resetPlayer(player);
  players.set(session, player);
  return player;
}

function resetRound() {
  for (const item of furniture) Object.assign(item, { marked: false, markedAt: 0, markKind: null });
  for (const cleaner of cleaners) Object.assign(cleaner, newCleaner(cleaner.team));
  for (const player of players.values()) resetPlayer(player);
  winner = null;
  started = Date.now();
  ended = 0;
  botSince = started;
}

function balanceBot() {
  const humans = [...players.values()].filter(p => !p.bot);
  const bot = players.get('training');
  if (humans.length === 1) {
    const team = 1 - humans[0].team;
    if (bot?.team !== team) {
      addPlayer('training', 'Micka · bot', team, humans[0].difficulty, true);
      botSince = Date.now();
    }
  } else {
    players.delete('training');
  }
  if (humans.length === 0 && started) {
    resetRound();
    started = 0;
  }
}

function buyUpgrade(player, item, now) {
  const home = player.team === 0 ? player.x < 480 : player.x > 520;
  if (!home || player.coins < upgradeCost) return false;
  if (item === 'cleaner') {
    const cleaner = cleaners[player.team];
    cleaner.upgrades = cleaner.upgrades.filter(until => until > now);
    if (cleaner.upgrades.length >= cleanerMaxLevel) return false;
    cleaner.upgrades.push(now + upgradeDuration);
  } else {
    if (item !== 'paw' && item !== 'bladder') return false;
    const until = item + 'Until';
    if (player[until] > now) return false;
    player[until] = now + upgradeDuration;
  }
  player.coins -= upgradeCost;
  return true;
}

function nearestOpponent(player, range, latestStart = null) {
  let closest = null;
  for (const opponent of players.values()) {
    if (opponent.team === player.team) continue;
    if (latestStart !== null && (opponent.progress <= 0 || opponent.markStartedAt > latestStart)) continue;
    const gap = distance(player, opponent);
    if (gap < range) {
      closest = opponent;
      range = gap;
    }
  }
  return closest;
}

function cleanerBiteTarget(player) {
  const cleaner = cleaners[1 - player.team];
  if ((cleaner.mode === 'walking' || cleaner.mode === 'cleaning') && distance(player, cleaner) < biteRange) {
    return cleaner;
  }
  return null;
}

function guardedOpponent(player) {
  const unmarked = furniture.filter(item => item.team === player.team && !item.marked);
  return [...players.values()].find(opponent =>
    opponent.team !== player.team && opponent.water && distance(player, opponent) < 280 &&
    unmarked.some(item => distance(item, opponent) < 115));
}

function botShop(player, base, defending, now) {
  if (player.coins < upgradeCost) return;
  const cleaner = cleaners[player.team];
  const marks = furniture.filter(f => f.team === player.team && f.marked).length;
  const needsCleaning = marks > 0 && !cleaner.upgrades.some(until => until > now);
  const byBowl = distance(player, base) < 36;
  if (player.difficulty === 'hard') {
    if (marks >= 2 && cleaner.mode !== 'fleeing' && cleaner.mode !== 'hidden' &&
        cleaner.upgrades.filter(until => until > now).length < marks &&
        buyUpgrade(player, 'cleaner', now)) return;
    if (defending) {
      buyUpgrade(player, 'paw', now);
    } else if (byBowl) {
      ['bladder', 'paw'].some(item => buyUpgrade(player, item, now));
    }
    return;
  }
  if (!byBowl) return;
  const upgrades = needsCleaning ? ['cleaner', 'paw', 'bladder'] : ['paw', 'bladder', 'cleaner'];
  upgrades.some(item => buyUpgrade(player, item, now));
}

function botInput(player, now) {
  const base = bases[player.team];
  const level = botLevels.get(player.difficulty);
  const intruder = nearestOpponent(player, level.range, now - level.reaction);
  const guard = player.difficulty === 'hard' && !intruder && guardedOpponent(player);
  botShop(player, base, Boolean(intruder || guard), now);
  if (intruder) {
    return { x: intruder.x - player.x, y: intruder.y - player.y,
      victim: distance(player, intruder) < biteRange ? intruder : null, defenseSpeed: level.defenseSpeed };
  }
  if (guard) {
    if (distance(player, guard) < 65) return emptyInput();
    return { x: guard.x - player.x, y: guard.y - player.y };
  }
  if (now - botSince < 2500) return emptyInput();
  const victim = cleanerBiteTarget(player);
  if (!player.water) {
    return { x: (base.x - player.x) / 80, y: (base.y - player.y) / 80, victim };
  }
  const available = furniture.filter(item => item.team !== player.team && !item.marked);
  const target = available.sort((a, b) => distance(a, player) - distance(b, player))[0];
  if (!target) return { ...emptyInput(), victim };
  const canTakeLonger = player.difficulty === 'hard' && player.bladderUntil <= now &&
    ![...players.values()].some(opponent => opponent.team !== player.team && distance(target, opponent) < 225);
  return { x: (target.x - player.x) / 80, y: (target.y - player.y) / 80,
    action: player.action ?? (canTakeLonger ? 'poop' : 'pee'), victim };
}

function moveCleaner(cleaner, goal, step) {
  const gap = distance(cleaner, goal);
  if (gap <= step) {
    cleaner.x = goal.x;
    cleaner.y = goal.y;
    return true;
  }
  cleaner.x += (goal.x - cleaner.x) * step / gap;
  cleaner.y += (goal.y - cleaner.y) * step / gap;
  return false;
}

function updateCleaner(cleaner, dt, now) {
  cleaner.upgrades = cleaner.upgrades.filter(until => until > now);
  const level = cleaner.upgrades.length;
  const shelter = shelters[cleaner.team];
  if (cleaner.mode === 'fleeing') {
    if (moveCleaner(cleaner, shelter, 265 * dt)) {
      cleaner.mode = 'hidden';
      cleaner.hideUntil = now + hideDuration;
    }
    return;
  }
  if (cleaner.mode === 'hidden' && now < cleaner.hideUntil) return;
  cleaner.hideUntil = 0;
  let item = furniture[cleaner.target];
  if (!item?.marked) {
    item = furniture.filter(f => f.team === cleaner.team && f.marked)
      .sort((a, b) => a.markedAt - b.markedAt)[0];
    cleaner.target = item?.id ?? -1;
    cleaner.progress = 0;
  }
  if (!item) {
    cleaner.mode = moveCleaner(cleaner, shelter, (88 + 19 * level) * dt) ? 'idle' : 'walking';
    return;
  }
  const goal = { x: item.x + (cleaner.team === 0 ? 39 : -39), y: item.y + 13 };
  const arrived = moveCleaner(cleaner, goal, (88 + 19 * level) * dt);
  cleaner.mode = arrived ? 'cleaning' : 'walking';
  if (!arrived) return;
  const duration = cleaningSeconds[level] * (item.markKind === 'poop' ? 2 : 1);
  cleaner.progress += dt / duration;
  if (cleaner.progress >= 1) {
    Object.assign(item, { marked: false, markedAt: 0, markKind: null });
    cleaner.target = -1;
    cleaner.progress = 0;
  }
}

function canMove(x, y) {
  return !furniture.some(item => Math.hypot((x - item.x) / (item.kind === 'gauč' ? 45 : 28),
    (y - item.y) / 26) < 1);
}

let previous = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.08, (now - previous) / 1000);
  previous = now;
  for (const [id, player] of players) if (!player.bot && now - player.seen > 25000) players.delete(id);
  balanceBot();
  if (winner !== null) return;
  const inputs = new Map();
  const bitten = new Set();
  for (const p of players.values()) {
    const input = p.bot ? botInput(p, now) : now - p.inputAt < 400 ? p.input : emptyInput();
    inputs.set(p, input);
    const victim = p.bot ? input.victim : input.bite &&
      (nearestOpponent(p, biteRange) || cleanerBiteTarget(p));
    if (!p.bot) input.bite = false;
    if (victim) {
      bitten.add(victim);
      if (!victim.mode) bitten.add(p);
    }
  }
  for (const victim of bitten) {
    Object.assign(victim, { target: -1, progress: 0 });
    if (victim.mode) {
      victim.mode = 'fleeing';
    } else {
      victim.water = false;
      victim.action = null;
      victim.bittenUntil = now + 2400;
    }
  }
  for (const [p, input] of inputs) {
    const target = p.water && input.action && furniture
      .filter(item => item.team !== p.team && !item.marked && distance(item, p) < 62)
      .sort((a, b) => distance(a, p) - distance(b, p))[0];
    const action = target ? input.action : null;
    if ((target?.id ?? -1) !== p.target || action !== p.action) {
      p.progress = 0;
      p.markStartedAt = target ? now : 0;
    }
    p.target = target ? target.id : -1;
    p.action = action;
    p.moving = false;
    if (target) {
      if (Math.abs(target.x - p.x) > 4) p.face = Math.sign(target.x - p.x);
      const baseDuration = p.bot ? 2.2 : 1.65;
      const duration = action === 'poop' ? baseDuration * 2 :
        p.bladderUntil > now ? (p.bot ? 1.1 : 0.85) : baseDuration;
      p.progress += dt / duration;
      if (p.progress >= 1) {
        target.marked = true;
        target.markedAt = now;
        target.markKind = action;
        p.water = false;
        p.coins += action === 'poop' ? 2 : 1;
        p.score++;
        p.progress = 0;
        p.target = -1;
        p.action = null;
        if (furniture.every(item => item.team === p.team || item.marked)) {
          winner = p.team;
          ended = now;
          for (const other of players.values()) Object.assign(other, { moving: false, progress: 0, target: -1, action: null });
          break;
        }
      }
      continue;
    }
    const baseSpeed = p.bot ? (input.defenseSpeed ?? 135) : 220;
    const speed = baseSpeed * (p.pawUntil > now ? 290 / 220 : 1);
    const step = speed * dt / (Math.hypot(input.x, input.y) || 1);
    const x = limit(p.x + input.x * step, 55, 945);
    const y = limit(p.y + input.y * step, 68, 505);
    if (Math.abs(input.x) > 0.03) p.face = Math.sign(input.x);
    if (canMove(x, p.y) || p.bot) { p.moving ||= x !== p.x; p.x = x; }
    if (canMove(p.x, y) || p.bot) { p.moving ||= y !== p.y; p.y = y; }
    if (!p.water && !bitten.has(p) && distance(p, bases[p.team]) < 36) p.water = true;
  }
  if (winner === null) for (const cleaner of cleaners) updateCleaner(cleaner, dt, now);
}, 35).unref();

function state() {
  const now = Date.now();
  const secondsLeft = until => Math.max(0, Math.ceil((until - now) / 1000));
  return {
    furniture, winner, seconds: started ? Math.floor(((ended || now) - started) / 1000) : 0,
    cleaners: cleaners.map(({ upgrades, ...cleaner }) => {
      const timers = upgrades.map(secondsLeft).filter(Boolean);
      return { ...cleaner, level: timers.length, upgradeSeconds: timers[0] ?? 0 };
    }),
    players: [...players.values()].map(({ session, seen, input, inputAt, markStartedAt, pawUntil, bladderUntil, bittenUntil, ...player }) => ({
      ...player, pawSeconds: secondsLeft(pawUntil), bladderSeconds: secondsLeft(bladderUntil), bitten: bittenUntil > now
    }))
  };
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2048) return {};
  }
  return JSON.parse(raw || '{}') ?? {};
}

const server = http.createServer(async (req, res) => {
  const route = req.url.split('?', 1)[0];
  if (req.method === 'GET' && (route === '/icon.png' || route === '/manifest.webmanifest')) {
    const isIcon = route === '/icon.png';
    res.writeHead(200, { 'Content-Type': isIcon ? 'image/png' : 'application/manifest+json; charset=utf-8' });
    return res.end(isIcon ? icon : manifest);
  }
  if (req.method === 'GET' && route === '/three.min.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=86400' });
    return res.end(three);
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && route === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (req.method === 'GET' && route === '/state') return json(res, 200, state());
  if (req.method !== 'POST' || !['/join', '/play', '/leave'].includes(route)) {
    return json(res, 404, { error: 'Nenalezeno' });
  }
  let body;
  try { body = await readBody(req); } catch { return json(res, 400, { error: 'Neplatný požadavek' }); }
  if (route === '/join') {
    const humans = [...players.values()].filter(p => !p.bot);
    if (humans.length >= 12) return json(res, 409, { error: 'Aréna je plná.' });
    const team = Number(humans.filter(p => p.team === 0).length > humans.filter(p => p.team === 1).length);
    const name = (typeof body.name === 'string' ? body.name.trim().slice(0, 18) : '') || 'Kočka';
    const token = randomUUID();
    const difficulty = botLevels.has(body.difficulty) ? body.difficulty : 'normal';
    const player = addPlayer(token, name, team, difficulty);
    if (!started) resetRound();
    balanceBot();
    return json(res, 200, { id: player.id, token, ...state() });
  }
  const player = players.get(body.token);
  if (!player || player.bot) return json(res, 410, { error: 'Připoj se znovu.' });
  if (route === '/leave') {
    players.delete(player.session);
    balanceBot();
    return json(res, 200, {});
  }
  player.seen = Date.now();
  if (body.restart && winner !== null) resetRound();
  if (winner === null) {
    player.input = { x: limit(Number(body.x) || 0, -1, 1), y: limit(Number(body.y) || 0, -1, 1),
      action: body.poop === true ? 'poop' : body.mark === true ? 'pee' : null, bite: body.bite === true };
    player.inputAt = player.seen;
    if (body.buy) buyUpgrade(player, body.buy, player.seen);
  }
  return json(res, 200, state());
});

server.listen(Number(process.env.PORT) || 3000, '0.0.0.0', () => {
  const port = server.address().port;
  console.log(`Kočičí rajón: http://localhost:${port}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const ip of addresses || []) {
      if (ip.family === 'IPv4' && !ip.internal) console.log(`Ve stejné síti: http://${ip.address}:${port}`);
    }
  }
});
