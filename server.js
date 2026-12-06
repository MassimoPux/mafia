// Mafia — online lobby party game.
// Zero dependencies: Node's http server + Server-Sent Events for live updates.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIN_PLAYERS = Number(process.env.MIN_PLAYERS || 4);
const MAX_PLAYERS = 20;
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;

const rooms = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ROLE_NAMES = { mafia: 'Mafia', nurse: 'Nurse', cop: 'Cop', villager: 'Villager' };

// ---------- helpers ----------
const rid = (n = 8) => crypto.randomBytes(n).toString('hex');
function newCode() {
  for (;;) {
    const c = String(crypto.randomInt(1000, 10000));
    if (!rooms.has(c)) return c;
  }
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 20);
const living = (room) => room.players.filter((p) => p.alive);
const livingRole = (room, role) => living(room).filter((p) => p.role === role);
const findP = (room, id) => room.players.find((p) => p.id === id);
const isTown = (p) => p.role !== 'mafia';

function log(room, text) {
  room.log.push({ t: Date.now(), text });
  if (room.log.length > 200) room.log.shift();
}

// ---------- rooms & players ----------
function createRoom() {
  const room = {
    code: newCode(),
    hostId: null,
    players: [],
    phase: 'lobby', // lobby | night | day | verdict | over
    settings: {
      mafia: 1,
      nurse: true,
      cop: true,
      revealRoles: true, // reveal a player's role when they die
      deadSeeRoles: true, // dead players spectate with all roles visible
      nurseSelf: true, // nurse may save themselves
      nurseRepeat: false, // nurse may save the same person two nights running
      nightSeconds: 0, // 0 = no timer
      daySeconds: 0,
    },
    round: 0,
    night: null,
    day: null,
    lastSave: null,
    announcement: null,
    verdict: null,
    winner: null,
    log: [],
    chat: { town: [], mafia: [], dead: [] },
    deadline: null,
    timer: null,
    lastActive: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function addPlayer(room, name) {
  const p = {
    id: rid(4),
    token: rid(16),
    name,
    alive: true,
    role: null,
    copResults: [],
    clients: new Set(),
  };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function removePlayer(room, p) {
  room.players = room.players.filter((q) => q !== p);
  for (const c of p.clients) {
    try {
      c.write(`event: kicked\ndata: {}\n\n`);
      c.end();
    } catch {}
  }
  p.clients.clear();
  if (room.hostId === p.id) room.hostId = room.players[0] ? room.players[0].id : null;
  if (!room.players.length) {
    clearTimer(room);
    rooms.delete(room.code);
  }
}

// ---------- timers ----------
function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.deadline = null;
}
function setTimer(room, seconds, fn) {
  clearTimer(room);
  if (seconds > 0) {
    room.deadline = Date.now() + seconds * 1000;
    room.timer = setTimeout(() => {
      room.timer = null;
      room.deadline = null;
      fn();
      broadcast(room);
    }, seconds * 1000);
  }
}

// ---------- game flow ----------
function validateSetup(room) {
  const n = room.players.length;
  const s = room.settings;
  if (n < MIN_PLAYERS) return `Need at least ${MIN_PLAYERS} players.`;
  if (s.mafia < 1) return 'Need at least 1 Mafia.';
  if (s.mafia * 2 >= n) return `Too many Mafia for ${n} players — they must be fewer than half.`;
  if (s.mafia + (s.nurse ? 1 : 0) + (s.cop ? 1 : 0) > n) return 'Not enough players for those roles.';
  return null;
}

function startGame(room) {
  const s = room.settings;
  const roles = [];
  for (let i = 0; i < s.mafia; i++) roles.push('mafia');
  if (s.nurse) roles.push('nurse');
  if (s.cop) roles.push('cop');
  while (roles.length < room.players.length) roles.push('villager');
  shuffle(roles);
  room.players.forEach((p, i) => {
    p.role = roles[i];
    p.alive = true;
    p.copResults = [];
  });
  room.round = 0;
  room.lastSave = null;
  room.announcement = null;
  room.verdict = null;
  room.winner = null;
  room.log = [];
  room.chat = { town: [], mafia: [], dead: [] };
  const parts = [`${s.mafia} Mafia`];
  if (s.nurse) parts.push('1 Nurse');
  if (s.cop) parts.push('1 Cop');
  log(room, `The game begins with ${room.players.length} players: ${parts.join(', ')}.`);
  startNight(room);
}

function startNight(room) {
  room.round++;
  room.phase = 'night';
  room.night = { mafia: {}, nurse: null, cop: null };
  room.day = null;
  log(room, `🌙 Night ${room.round} falls.`);
  setTimer(room, room.settings.nightSeconds, () => resolveNight(room, true));
}

// Returns the mafia's target id, null for "no kill", or undefined if they haven't agreed yet.
function mafiaTarget(room, force) {
  const mafia = livingRole(room, 'mafia');
  const picks = mafia.map((p) => room.night.mafia[p.id]).filter(Boolean);
  if (!force) {
    if (picks.length < mafia.length) return undefined;
    if (new Set(picks).size !== 1) return undefined;
    return picks[0];
  }
  if (!picks.length) return null;
  const counts = {};
  for (const t of picks) counts[t] = (counts[t] || 0) + 1;
  const max = Math.max(...Object.values(counts));
  const top = Object.keys(counts).filter((k) => counts[k] === max);
  return top[crypto.randomInt(top.length)];
}

function nightReady(room) {
  if (mafiaTarget(room, false) === undefined) return false;
  if (livingRole(room, 'nurse').length && !room.night.nurse) return false;
  if (livingRole(room, 'cop').length && !room.night.cop) return false;
  return true;
}

function resolveNight(room, force) {
  if (room.phase !== 'night') return;
  clearTimer(room);
  const n = room.night;
  const targetId = mafiaTarget(room, force);
  const savedId = livingRole(room, 'nurse').length ? n.nurse : null;
  room.lastSave = savedId;

  const cop = livingRole(room, 'cop')[0];
  if (cop && n.cop) {
    const t = findP(room, n.cop);
    if (t) cop.copResults.push({ round: room.round, id: t.id, name: t.name, mafia: t.role === 'mafia' });
  }

  let victim = null;
  if (targetId && targetId !== savedId) {
    victim = findP(room, targetId);
    if (victim) victim.alive = false;
  }

  const ann = { round: room.round, kind: 'quiet' };
  if (victim) {
    ann.kind = 'killed';
    ann.id = victim.id;
    ann.name = victim.name;
    ann.role = room.settings.revealRoles ? victim.role : null;
    log(room, `☠️ ${victim.name} was killed in the night${ann.role ? ` — they were ${article(ann.role)}.` : '.'}`);
  } else if (targetId) {
    ann.kind = 'saved';
    log(room, `💉 The Mafia struck, but the Nurse got there in time. Nobody died.`);
  } else {
    log(room, `The night passed quietly. Nobody died.`);
  }
  room.announcement = ann;
  room.night = null;
  if (checkWin(room)) return;
  startDay(room);
}

function article(role) {
  const name = ROLE_NAMES[role];
  return role === 'mafia' ? 'in the Mafia' : `the ${name}`.replace('the Villager', 'a Villager');
}

function startDay(room) {
  room.phase = 'day';
  room.day = { votes: {} };
  room.verdict = null;
  log(room, `☀️ Day ${room.round} — discuss and vote.`);
  setTimer(room, room.settings.daySeconds, () => resolveDay(room));
}

function dayReady(room) {
  return living(room).every((p) => room.day.votes[p.id]);
}

function resolveDay(room) {
  if (room.phase !== 'day') return;
  clearTimer(room);
  const votes = room.day.votes;
  const counts = {};
  let skip = 0;
  for (const p of living(room)) {
    const v = votes[p.id];
    if (!v) continue;
    if (v === 'skip') skip++;
    else counts[v] = (counts[v] || 0) + 1;
  }
  const tally = Object.entries(counts)
    .map(([id, count]) => ({ id, name: (findP(room, id) || {}).name, count }))
    .sort((a, b) => b.count - a.count);
  const max = tally.length ? tally[0].count : 0;
  const top = tally.filter((t) => t.count === max);

  const verdict = { round: room.round, tally, skip, kind: 'none' };
  if (max > 0 && top.length === 1 && max > skip) {
    const p = findP(room, top[0].id);
    p.alive = false;
    verdict.kind = 'eliminated';
    verdict.id = p.id;
    verdict.name = p.name;
    verdict.role = room.settings.revealRoles ? p.role : null;
    log(room, `⚖️ The town voted out ${p.name}${verdict.role ? ` — they were ${article(verdict.role)}.` : '.'}`);
  } else {
    verdict.reason = max === 0 ? 'Everyone skipped.' : top.length > 1 ? 'The vote was tied.' : 'Skip won the vote.';
    log(room, `⚖️ Nobody was voted out. ${verdict.reason}`);
  }
  room.verdict = verdict;
  room.day = { votes, closed: true };
  if (checkWin(room)) return;
  room.phase = 'verdict';
}

function checkWin(room) {
  const m = livingRole(room, 'mafia').length;
  const t = living(room).filter(isTown).length;
  let w = null;
  if (m === 0) w = 'town';
  else if (m >= t) w = 'mafia';
  if (!w) return false;
  room.winner = w;
  room.phase = 'over';
  clearTimer(room);
  log(room, w === 'town' ? '🎉 The Town wins! Every Mafia member is gone.' : '🔪 The Mafia wins! The Town can no longer outvote them.');
  return true;
}

function backToLobby(room) {
  clearTimer(room);
  room.phase = 'lobby';
  for (const p of room.players) {
    p.role = null;
    p.alive = true;
    p.copResults = [];
  }
  room.round = 0;
  room.night = room.day = room.announcement = room.verdict = room.winner = null;
  room.chat = { town: [], mafia: [], dead: [] };
  room.log = [];
}

// ---------- chat ----------
function canRead(room, p, ch) {
  if (ch === 'town') return true;
  const over = room.phase === 'over';
  const spectator = !p.alive && room.settings.deadSeeRoles;
  if (ch === 'mafia') return room.phase !== 'lobby' && (p.role === 'mafia' || over || spectator);
  if (ch === 'dead') return room.phase !== 'lobby' && (!p.alive || over);
  return false;
}
function canWrite(room, p, ch) {
  if (ch === 'town') {
    if (room.phase === 'lobby' || room.phase === 'over') return true;
    return p.alive && (room.phase === 'day' || room.phase === 'verdict');
  }
  if (ch === 'mafia') return room.phase !== 'lobby' && room.phase !== 'over' && p.role === 'mafia' && p.alive;
  if (ch === 'dead') return room.phase !== 'lobby' && !p.alive;
  return false;
}

// ---------- actions ----------
function handleAction(room, p, a) {
  const host = room.hostId === p.id;
  switch (a.type) {
    case 'settings': {
      if (!host) return 'Only the host can change settings.';
      if (room.phase !== 'lobby') return 'Game already started.';
      const s = room.settings;
      const x = a.settings || {};
      if ('mafia' in x) s.mafia = Math.max(1, Math.min(6, parseInt(x.mafia, 10) || 1));
      for (const k of ['nurse', 'cop', 'revealRoles', 'deadSeeRoles', 'nurseSelf', 'nurseRepeat'])
        if (k in x) s[k] = !!x[k];
      for (const k of ['nightSeconds', 'daySeconds'])
        if (k in x) s[k] = Math.max(0, Math.min(1800, parseInt(x[k], 10) || 0));
      return null;
    }
    case 'kick': {
      if (!host) return 'Only the host can remove players.';
      if (room.phase !== 'lobby') return 'You can only remove players in the lobby.';
      const t = findP(room, a.id);
      if (!t || t === p) return 'Player not found.';
      removePlayer(room, t);
      return null;
    }
    case 'leave': {
      if (room.phase !== 'lobby' && room.phase !== 'over') return 'You can’t leave mid-game.';
      removePlayer(room, p);
      return null;
    }
    case 'start': {
      if (!host) return 'Only the host can start.';
      if (room.phase !== 'lobby') return 'Game already started.';
      const err = validateSetup(room);
      if (err) return err;
      startGame(room);
      return null;
    }
    case 'pick': {
      if (room.phase !== 'night') return 'It isn’t night.';
      if (!p.alive) return 'You’re dead.';
      const t = a.id ? findP(room, a.id) : null;
      if (a.id && (!t || !t.alive)) return 'Pick a living player.';
      if (p.role === 'mafia') {
        if (t && t.role === 'mafia') return 'You can’t target your own family.';
        room.night.mafia[p.id] = t ? t.id : undefined;
      } else if (p.role === 'nurse') {
        if (t && t.id === p.id && !room.settings.nurseSelf) return 'You can’t save yourself in this game.';
        if (t && t.id === room.lastSave && !room.settings.nurseRepeat)
          return 'You can’t save the same person two nights in a row.';
        room.night.nurse = t ? t.id : null;
      } else if (p.role === 'cop') {
        if (t && t.id === p.id) return 'You already know you’re innocent.';
        room.night.cop = t ? t.id : null;
      } else return 'You have no night action.';
      if (nightReady(room)) resolveNight(room, false);
      return null;
    }
    case 'vote': {
      if (room.phase !== 'day') return 'Voting isn’t open.';
      if (!p.alive) return 'You’re dead.';
      if (a.id === 'skip') room.day.votes[p.id] = 'skip';
      else if (a.id === null) delete room.day.votes[p.id];
      else {
        const t = findP(room, a.id);
        if (!t || !t.alive) return 'Vote for a living player.';
        if (t.id === p.id) return 'You can’t vote for yourself.';
        room.day.votes[p.id] = t.id;
      }
      if (dayReady(room)) resolveDay(room);
      return null;
    }
    case 'force': {
      if (!host) return 'Only the host can do that.';
      if (room.phase === 'night') resolveNight(room, true);
      else if (room.phase === 'day') resolveDay(room);
      else return 'Nothing to end.';
      return null;
    }
    case 'continue': {
      if (!host) return 'Only the host can continue.';
      if (room.phase !== 'verdict') return 'Nothing to continue.';
      startNight(room);
      return null;
    }
    case 'lobby': {
      if (!host) return 'Only the host can do that.';
      if (room.phase !== 'over') return 'The game isn’t over.';
      backToLobby(room);
      return null;
    }
    case 'chat': {
      const ch = a.channel;
      const text = String(a.text || '').trim().slice(0, 300);
      if (!text) return null;
      if (!room.chat[ch] || !canWrite(room, p, ch)) return 'You can’t talk there right now.';
      room.chat[ch].push({ id: rid(4), from: p.id, name: p.name, text, t: Date.now() });
      if (room.chat[ch].length > 150) room.chat[ch].shift();
      return null;
    }
    default:
      return 'Unknown action.';
  }
}

// ---------- personalised view ----------
function view(room, p) {
  const over = room.phase === 'over';
  const inGame = room.phase !== 'lobby';
  const seeAll = over || (inGame && !p.alive && room.settings.deadSeeRoles);
  const roleVisible = (q) =>
    inGame &&
    (q.id === p.id || seeAll || (p.role === 'mafia' && q.role === 'mafia') || (!q.alive && room.settings.revealRoles));

  const v = {
    code: room.code,
    phase: room.phase,
    round: room.round,
    settings: room.settings,
    minPlayers: MIN_PLAYERS,
    hostId: room.hostId,
    deadline: room.deadline,
    now: Date.now(),
    me: { id: p.id, name: p.name, role: p.role, alive: p.alive },
    players: room.players.map((q) => ({
      id: q.id,
      name: q.name,
      alive: q.alive,
      connected: q.clients.size > 0,
      role: roleVisible(q) ? q.role : null,
    })),
    announcement: room.announcement,
    verdict: room.verdict,
    winner: room.winner,
    log: room.log,
    setupError: room.phase === 'lobby' ? validateSetup(room) : null,
    chat: {},
    canWrite: {},
  };

  if (room.phase === 'night') {
    const n = room.night;
    const night = {};
    if (p.role === 'mafia' || seeAll) night.mafiaPicks = { ...n.mafia };
    if (p.role === 'mafia') night.myPick = n.mafia[p.id] || null;
    if (p.role === 'nurse') {
      night.myPick = n.nurse;
      if (!room.settings.nurseRepeat) night.lastSave = room.lastSave;
    }
    if (p.role === 'cop') night.myPick = n.cop;
    if (seeAll) {
      night.nursePick = n.nurse;
      night.copPick = n.cop;
    }
    v.night = night;
  }
  if (room.day) v.votes = room.day.votes;

  if (p.role === 'cop') v.copResults = p.copResults;
  else if (seeAll) {
    const cop = room.players.find((q) => q.role === 'cop');
    if (cop) v.copResults = cop.copResults;
  }

  for (const ch of ['town', 'mafia', 'dead']) {
    if (canRead(room, p, ch)) v.chat[ch] = room.chat[ch];
    v.canWrite[ch] = canWrite(room, p, ch);
  }
  return v;
}

function send(room, p) {
  if (!p.clients.size) return;
  const data = `data: ${JSON.stringify(view(room, p))}\n\n`;
  for (const c of p.clients) c.write(data);
}
function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players) send(room, p);
}

// ---------- HTTP ----------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10000) {
        reject(new Error('too big'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function auth(body) {
  const room = rooms.get(String(body.code || ''));
  if (!room) return {};
  const p = room.players.find((q) => q.token === body.token);
  return { room, p };
}

function serveStatic(req, res, pathname) {
  let file = pathname === '/' ? '/index.html' : pathname;
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(full, (err, buf) => {
    if (err) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC, 'index.html'), (e2, html) => {
        if (e2) return json(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const route = url.pathname;

  try {
    if (req.method === 'GET' && route === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });

    if (req.method === 'GET' && route === '/api/events') {
      const { room, p } = auth({ code: url.searchParams.get('code'), token: url.searchParams.get('token') });
      if (!room || !p) return json(res, 404, { error: 'Game not found.' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      p.clients.add(res);
      broadcast(room);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(ping);
        p.clients.delete(res);
        if (rooms.get(room.code) === room) broadcast(room);
      });
      return;
    }

    if (req.method === 'POST' && route.startsWith('/api/')) {
      let body;
      try {
        body = await readBody(req);
      } catch {
        return json(res, 400, { error: 'Bad request.' });
      }

      if (route === '/api/create') {
        const name = cleanName(body.name);
        if (!name) return json(res, 400, { error: 'Enter your name.' });
        const room = createRoom();
        const p = addPlayer(room, name);
        return json(res, 200, { code: room.code, token: p.token, id: p.id });
      }

      if (route === '/api/join') {
        const name = cleanName(body.name);
        const room = rooms.get(String(body.code || '').trim());
        if (!name) return json(res, 400, { error: 'Enter your name.' });
        if (!room) return json(res, 404, { error: 'No game with that code.' });
        if (room.phase !== 'lobby') return json(res, 409, { error: 'That game has already started.' });
        if (room.players.length >= MAX_PLAYERS) return json(res, 409, { error: 'That game is full.' });
        if (room.players.some((q) => q.name.toLowerCase() === name.toLowerCase()))
          return json(res, 409, { error: 'Someone already has that name.' });
        const p = addPlayer(room, name);
        broadcast(room);
        return json(res, 200, { code: room.code, token: p.token, id: p.id });
      }

      if (route === '/api/check') {
        const { room, p } = auth(body);
        return room && p ? json(res, 200, { ok: true }) : json(res, 404, { error: 'Game not found.' });
      }

      if (route === '/api/action') {
        const { room, p } = auth(body);
        if (!room || !p) return json(res, 404, { error: 'Game not found.' });
        const err = handleAction(room, p, body);
        if (rooms.get(room.code) === room) broadcast(room);
        if (err) return json(res, 400, { error: err });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'Not found.' });
    }

    if (req.method === 'GET') return serveStatic(req, res, route);
    json(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' });
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const connected = room.players.some((p) => p.clients.size);
    if (!connected && now - room.lastActive > ROOM_IDLE_MS) {
      clearTimer(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Mafia running on http://localhost:${PORT}`));
}

module.exports = { server, rooms };
