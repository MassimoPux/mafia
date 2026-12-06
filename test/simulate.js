// Plays full games against a local server with simulated players.
// Run: npm test
const http = require('http');
process.env.MIN_PLAYERS = '4';
const { server, rooms } = require('../server');

let BASE;
const assert = (c, m) => { if (!c) throw new Error('Assertion failed: ' + m); };

function post(path, body) {
  return fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, ...(await r.json()) }));
}

// Minimal SSE client that keeps the latest state.
function listen(player) {
  return new Promise((resolve) => {
    const req = http.get(`${BASE}/api/events?code=${player.code}&token=${player.token}`, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (line) {
            player.state = JSON.parse(line.slice(6));
            resolve();
          }
        }
      });
    });
    player.req = req;
  });
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const act = (p, type, extra = {}) => post('/api/action', { code: p.code, token: p.token, type, ...extra });

async function playGame(names, settings, strategy) {
  const host = { name: names[0] };
  Object.assign(host, await post('/api/create', { name: host.name }));
  const players = [host];
  for (const name of names.slice(1)) {
    const p = { name };
    Object.assign(p, await post('/api/join', { code: host.code, name }));
    assert(p.token, 'joined ' + name);
    players.push(p);
  }
  await Promise.all(players.map(listen));
  await act(host, 'settings', { settings });
  const st = await act(host, 'start');
  assert(st.ok, 'start: ' + st.error);
  await wait();

  const room = rooms.get(host.code);
  const roleOf = (p) => room.players.find((q) => q.id === p.id).role;

  // Privacy checks
  for (const p of players) {
    const visible = p.state.players.filter((q) => q.role).map((q) => q.id);
    if (roleOf(p) === 'mafia') assert(visible.length === settings.mafia, 'mafia see family');
    else assert(visible.length === 1 && visible[0] === p.id, `${p.name} sees only own role`);
  }

  let guard = 0;
  while (room.phase !== 'over' && guard++ < 30) {
    if (room.phase === 'night') {
      const alive = players.filter((p) => room.players.find((q) => q.id === p.id).alive);
      const town = alive.filter((p) => roleOf(p) !== 'mafia');
      const target = strategy.mafiaTarget(town, alive);
      for (const p of alive) {
        const r = roleOf(p);
        if (r === 'mafia') await act(p, 'pick', { id: target.id });
        if (r === 'nurse') {
          const opts = alive.filter((q) => q.id !== room.lastSave);
          const pick = strategy.nurse(opts, p);
          const res = await act(p, 'pick', { id: pick.id });
          assert(res.ok, 'nurse pick: ' + res.error);
        }
        if (r === 'cop') {
          const others = alive.filter((q) => q.id !== p.id);
          await act(p, 'pick', { id: others[Math.floor(Math.random() * others.length)].id });
        }
      }
      await wait();
      assert(room.phase !== 'night', 'night resolved once everyone acted');
    } else if (room.phase === 'day') {
      const alive = players.filter((p) => room.players.find((q) => q.id === p.id).alive);
      const suspect = strategy.dayTarget(alive, roleOf);
      for (const p of alive) {
        const id = p.id === suspect.id ? 'skip' : suspect.id;
        await act(p, 'vote', { id });
      }
      await wait();
    } else if (room.phase === 'verdict') {
      await act(host, 'continue');
      await wait();
    }
  }
  assert(room.phase === 'over', 'game finished');
  await wait();
  // Everyone sees all roles at game over
  for (const p of players) assert(p.state.players.every((q) => q.role), 'all roles revealed at end');
  const winner = room.winner;
  const log = room.log.map((l) => l.text);
  // Play again returns to lobby
  await act(host, 'lobby');
  await wait();
  assert(room.phase === 'lobby', 'back to lobby');
  players.forEach((p) => p.req.destroy());
  return { winner, log };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  BASE = `http://localhost:${server.address().port}`;

  // Validation checks
  const h = await post('/api/create', { name: 'Solo' });
  let r = await act(h, 'start');
  assert(r.error && /at least/.test(r.error), 'min players enforced');
  r = await post('/api/join', { code: h.code, name: 'solo' });
  assert(r.status === 409, 'duplicate names rejected');
  r = await post('/api/join', { code: '0000', name: 'X' });
  assert(r.status === 404 || r.status === 409, 'bad code rejected');

  const names = ['Massimo', 'Gina', 'Luca', 'Rosa', 'Tony', 'Sal', 'Vito'];

  // Town strategy: town votes out a mafia member (perfect info) → Town should win
  const townWin = await playGame(names, { mafia: 2, nurse: true, cop: true }, {
    mafiaTarget: (town) => town[0],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) === 'mafia'),
  });
  console.log('Game 1 →', townWin.winner);
  console.log('  ' + townWin.log.join('\n  '));
  assert(townWin.winner === 'town', 'town should win with perfect votes');

  // Mafia strategy: town votes out innocents → Mafia should win
  const mafiaWin = await playGame(names, { mafia: 2, nurse: true, cop: true }, {
    mafiaTarget: (town) => town[town.length - 1],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) !== 'mafia'),
  });
  console.log('Game 2 →', mafiaWin.winner);
  console.log('  ' + mafiaWin.log.join('\n  '));
  assert(mafiaWin.winner === 'mafia', 'mafia should win when town votes innocents');

  console.log('\nAll checks passed ✔');
  server.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
