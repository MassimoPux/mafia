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

const ROLE_NAMES = { mafia: 'Mafia', nurse: 'Nurse', cop: 'Cop', detective: 'Detective', sniper: 'Sniper', jester: 'Jester', villager: 'Villager' };
// Role counts the host can set in the lobby: [min, max]
const ROLE_LIMITS = { mafia: [1, 6], nurse: [0, 3], cop: [0, 3], detective: [0, 3], sniper: [0, 3], jester: [0, 2] };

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
      nurse: 1,
      cop: 1,
      copPair: false, // Cop checks two people and only learns if at least one is Mafia
      detective: 0, // off by default
      sniper: 0,
      jester: 0,
      sniperBullets: 1, // shots each Sniper gets for the whole game
      jesterEndsGame: true, // false = Jester wins but the game carries on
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
    detResults: [],
    lastSave: null,
    bullets: 0,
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
  const special = s.mafia + s.nurse + s.cop + s.detective + s.sniper + s.jester;
  if (special > n) return `Those roles need ${special} players — you have ${n}.`;
  return null;
}

function startGame(room) {
  const s = room.settings;
  const roles = [];
  for (const r of Object.keys(ROLE_LIMITS)) for (let i = 0; i < s[r]; i++) roles.push(r);
  while (roles.length < room.players.length) roles.push('villager');
  shuffle(roles);
  room.players.forEach((p, i) => {
    p.role = roles[i];
    p.alive = true;
    p.copResults = [];
    p.detResults = [];
    p.lastSave = null;
    p.bullets = p.role === 'sniper' ? s.sniperBullets : 0;
  });
  room.round = 0;
  room.jesterWins = [];
  room.announcement = null;
  room.verdict = null;
  room.winner = null;
  room.log = [];
  room.chat = { town: [], mafia: [], dead: [] };
  const parts = [`${s.mafia} Mafia`];
  for (const r of ['nurse', 'cop', 'detective', 'sniper', 'jester'])
    if (s[r]) parts.push(`${s[r]} ${ROLE_NAMES[r]}${s[r] > 1 ? 's' : ''}`);
  log(room, `The game begins with ${room.players.length} players: ${parts.join(', ')}.`);
  startNight(room);
}

function startNight(room) {
  room.round++;
  room.phase = 'night';
  room.night = { mafia: {}, nurse: {}, cop: {}, detective: {}, sniper: {} };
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
  const n = room.night;
  if (livingRole(room, 'nurse').some((p) => !n.nurse[p.id])) return false;
  const copNeeds = room.settings.copPair ? 2 : 1;
  if (livingRole(room, 'cop').some((p) => (n.cop[p.id] || []).length < copNeeds)) return false;
  if (livingRole(room, 'detective').some((p) => !n.detective[p.id])) return false;
  if (livingRole(room, 'sniper').some((p) => p.bullets > 0 && !n.sniper[p.id])) return false;
  return true;
}

function resolveNight(room, force) {
  if (room.phase !== 'night') return;
  clearTimer(room);
  const n = room.night;

  // Nurses protect their picks from every attack tonight.
  const saved = new Set();
  for (const nurse of livingRole(room, 'nurse')) {
    const t = n.nurse[nurse.id] || null;
    nurse.lastSave = t;
    if (t) saved.add(t);
  }

  for (const cop of livingRole(room, 'cop')) {
    const picks = (n.cop[cop.id] || []).map((id) => findP(room, id)).filter(Boolean);
    if (room.settings.copPair) {
      // Paired check: only learns whether at least one of the two is Mafia — not which.
      if (picks.length === 2)
        cop.copResults.push({ round: room.round, pair: true, ids: picks.map((t) => t.id), names: picks.map((t) => t.name),
          mafia: picks.some((t) => t.role === 'mafia') });
    } else if (picks[0]) {
      const t = picks[0];
      cop.copResults.push({ round: room.round, id: t.id, name: t.name, mafia: t.role === 'mafia' });
    }
  }

  // Detectives learn who the person they followed visited tonight.
  // A "visit" is any night action aimed at someone: a Mafia pick, a save, an investigation, a follow, or a shot.
  const visitsOf = (q) => {
    if (!q.alive) return [];
    if (q.role === 'mafia') return [n.mafia[q.id]];
    if (q.role === 'nurse') return [n.nurse[q.id]];
    if (q.role === 'cop') return n.cop[q.id] || []; // a paired Cop visits both people
    if (q.role === 'detective') return [n.detective[q.id]];
    if (q.role === 'sniper') return q.bullets > 0 && n.sniper[q.id] !== 'hold' ? [n.sniper[q.id]] : [];
    return [];
  };
  for (const det of livingRole(room, 'detective')) {
    const t = findP(room, n.detective[det.id]);
    if (!t) continue;
    const names = visitsOf(t).map((id) => findP(room, id)).filter(Boolean).map((v) => v.name);
    det.detResults.push({ round: room.round, id: t.id, name: t.name, visited: names.length ? names.join(' and ') : null });
  }

  const attacks = []; // { target, by }
  const mafiaId = mafiaTarget(room, force);
  if (mafiaId) attacks.push({ target: mafiaId, by: 'mafia' });
  for (const sniper of livingRole(room, 'sniper')) {
    const t = n.sniper[sniper.id];
    if (t && t !== 'hold' && sniper.bullets > 0) {
      sniper.bullets--;
      attacks.push({ target: t, by: 'sniper' });
    }
  }

  const deaths = [];
  let blocked = false;
  for (const a of attacks) {
    if (saved.has(a.target)) {
      blocked = true;
      continue;
    }
    const v = findP(room, a.target);
    if (!v) continue;
    const existing = deaths.find((d) => d.id === v.id);
    if (existing) {
      if (!existing.by.includes(a.by)) existing.by.push(a.by);
      continue;
    }
    deaths.push({ id: v.id, name: v.name, by: [a.by], role: room.settings.revealRoles ? v.role : null });
  }
  // The town only learns who died — not whether it was the Mafia or the Sniper.
  for (const d of deaths) delete d.by;
  for (const d of deaths) findP(room, d.id).alive = false;

  room.announcement = { round: room.round, deaths, saved: blocked };
  for (const d of deaths)
    log(room, `☠️ ${d.name} died in the night${d.role ? ` — they were ${article(d.role)}.` : '.'}`);
  if (blocked) log(room, '💉 The Nurse saved someone from an attack.');
  if (!deaths.length && !blocked) log(room, 'The night passed quietly. Nobody died.');
  room.night = null;
  if (checkWin(room)) return;
  startDay(room);
}

function article(role) {
  return role === 'mafia' ? 'in the Mafia' : `${role === 'jester' ? 'the' : 'a'} ${ROLE_NAMES[role]}`;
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
    if (p.role === 'jester') {
      verdict.jesterWin = true;
      verdict.role = 'jester';
      room.jesterWins.push({ id: p.id, name: p.name });
      if (room.settings.jesterEndsGame) {
        room.verdict = verdict;
        room.day = { votes, closed: true };
        room.winner = 'jester';
        room.phase = 'over';
        log(room, `🃏 ${p.name} was the Jester — they wanted to be voted out. The Jester wins!`);
        return;
      }
      log(room, `🃏 ${p.name} was the Jester — they win! The game carries on.`);
    }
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
    p.detResults = [];
    p.lastSave = null;
    p.bullets = 0;
  }
  room.round = 0;
  room.jesterWins = [];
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
      for (const [k, [lo, hi]] of Object.entries(ROLE_LIMITS))
        if (k in x) s[k] = Math.max(lo, Math.min(hi, parseInt(x[k], 10) || 0));
      if ('sniperBullets' in x) s.sniperBullets = Math.max(1, Math.min(5, parseInt(x.sniperBullets, 10) || 1));
      for (const k of ['revealRoles', 'deadSeeRoles', 'nurseSelf', 'nurseRepeat', 'jesterEndsGame', 'copPair'])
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
        if (t && t.id === p.lastSave && !room.settings.nurseRepeat)
          return 'You can’t save the same person two nights in a row.';
        if (t) room.night.nurse[p.id] = t.id;
        else delete room.night.nurse[p.id];
      } else if (p.role === 'cop') {
        if (t && t.id === p.id) return 'You already know you’re innocent.';
        const cur = room.night.cop[p.id] || [];
        if (!t) delete room.night.cop[p.id];
        else if (!room.settings.copPair) room.night.cop[p.id] = [t.id];
        else if (cur.includes(t.id)) room.night.cop[p.id] = cur.filter((id) => id !== t.id); // tap again to unpick
        else room.night.cop[p.id] = [...cur, t.id].slice(-2); // picking a third swaps out the oldest
      } else if (p.role === 'detective') {
        if (t && t.id === p.id) return 'You can’t follow yourself.';
        if (t) room.night.detective[p.id] = t.id;
        else delete room.night.detective[p.id];
      } else if (p.role === 'sniper') {
        if (p.bullets <= 0) return 'You’re out of bullets.';
        if (a.hold) room.night.sniper[p.id] = 'hold';
        else if (t) {
          if (t.id === p.id) return 'You can’t shoot yourself.';
          room.night.sniper[p.id] = t.id;
        } else delete room.night.sniper[p.id];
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
    me: { id: p.id, name: p.name, role: p.role, alive: p.alive, bullets: p.bullets },
    jesterWins: room.jesterWins || [],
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
      night.myPick = n.nurse[p.id] || null;
      if (!room.settings.nurseRepeat) night.lastSave = p.lastSave;
    }
    if (p.role === 'cop') night.myPicks = n.cop[p.id] || [];
    if (p.role === 'sniper') night.myPick = n.sniper[p.id] || null;
    if (p.role === 'detective') night.myPick = n.detective[p.id] || null;
    if (seeAll) {
      night.nursePicks = { ...n.nurse };
      night.copPicks = { ...n.cop };
      night.detectivePicks = { ...n.detective };
      night.sniperPicks = { ...n.sniper };
    }
    v.night = night;
  }
  if (room.day) v.votes = room.day.votes;

  if (p.role === 'cop') v.copResults = p.copResults;
  else if (seeAll) {
    v.copResults = room.players
      .filter((q) => q.role === 'cop')
      .flatMap((q) => q.copResults.map((r) => ({ ...r, cop: q.name })));
  }

  if (p.role === 'detective') v.detResults = p.detResults;
  else if (seeAll) {
    v.detResults = room.players
      .filter((q) => q.role === 'detective')
      .flatMap((q) => q.detResults.map((r) => ({ ...r, det: q.name })));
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
