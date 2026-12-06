// Plays full games against a local server with simulated players.
// Run: npm test
const http = require('http');
process.env.MIN_PLAYERS = '4';
const { server, rooms } = require('../server');

let BASE;
const assert = (c, m) => { if (!c) throw new Error('Assertion failed: ' + m); };

function shuffleArr(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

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
    else assert(visible.length === 1 && visible[0] === p.id, `${p.name} (${roleOf(p)}) sees only own role: ${JSON.stringify(p.state.players.map(q=>q.role))} phase ${p.state.phase}`);
  }

  for (const p of players)
    if (roleOf(p) === 'sniper') assert(p.state.me.bullets === (settings.sniperBullets || 1), 'sniper bullets');

  const detCheck = [];
  const copCheck = [];
  let guard = 0;
  while (room.phase !== 'over' && guard++ < 30) {
    if (room.phase === 'night') {
      const alive = players.filter((p) => room.players.find((q) => q.id === p.id).alive);
      const town = alive.filter((p) => roleOf(p) !== 'mafia');
      const target = strategy.mafiaTarget(town, alive, roleOf);
      const order = [...alive.filter((p) => roleOf(p) === 'cop'), ...alive.filter((p) => roleOf(p) !== 'cop')];
      for (const p of order) {
        const r = roleOf(p);
        if (r === 'mafia') await act(p, 'pick', { id: target.id });
        if (r === 'nurse') {
          const last = room.players.find((q) => q.id === p.id).lastSave;
          const opts = alive.filter((q) => q.id !== last);
          const pick = strategy.nurse(opts, p);
          const res = await act(p, 'pick', { id: pick.id });
          assert(res.ok, 'nurse pick: ' + res.error);
        }
        if (r === 'cop') {
          const others = shuffleArr(alive.filter((q) => q.id !== p.id));
          const n = settings.copPair ? 2 : 1;
          if (settings.copPair) {
            // Pick one, try a third to check the oldest gets swapped out, then settle on two.
            await act(p, 'pick', { id: others[0].id });
            if (others[2]) await act(p, 'pick', { id: others[2].id });
            if (others[2]) await act(p, 'pick', { id: others[2].id }); // tap again = unpick
            const mid = room.night.cop[p.id];
            assert(mid.length === 1 && mid[0] === others[0].id, 'cop toggle: ' + JSON.stringify(mid));
          }
          for (const t of others.slice(settings.copPair ? 1 : 0, n)) await act(p, 'pick', { id: t.id });
          copCheck.push({ cop: p, targets: others.slice(0, n) });
        }
        if (r === 'detective') {
          // Follow a Mafia member: they should be seen visiting the Mafia's target.
          const m = alive.find((q) => roleOf(q) === 'mafia');
          const res = await act(p, 'pick', { id: m.id });
          assert(res.ok, 'detective: ' + res.error);
          detCheck.push({ det: p, mafia: m, target });
        }
        if (r === 'sniper' && room.players.find((q) => q.id === p.id).bullets > 0) {
          const shot = strategy.sniper ? strategy.sniper(alive, roleOf, p) : null;
          const res = await act(p, 'pick', shot ? { id: shot.id } : { hold: true });
          assert(res.ok, 'sniper: ' + res.error);
        }
      }
      await wait();
      assert(room.phase !== 'night', 'night resolved once everyone acted');
      for (const c of copCheck.splice(0)) {
        const cp = room.players.find((q) => q.id === c.cop.id);
        const last = cp.copResults[cp.copResults.length - 1];
        const expect = c.targets.some((t) => roleOf(t) === 'mafia');
        assert(last && last.round === room.round - (room.phase === 'night' ? 1 : 0) && last.mafia === expect, 'cop result correct');
        if (settings.copPair) assert(last.pair && last.names.length === 2 && !('id' in last), 'paired result hides which');
        const view = c.cop.state.copResults || [];
        assert(view.length === cp.copResults.length, 'cop sees their results');
      }
      for (const c of detCheck.splice(0)) {
        const d = room.players.find((q) => q.id === c.det.id);
        const last = d.detResults[d.detResults.length - 1];
        assert(last && last.name === c.mafia.name && last.visited === c.target.name,
          `detective saw ${c.mafia.name} visit ${c.target.name}: ${JSON.stringify(last)}`);
      }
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
  if (strategy.check) strategy.check(room);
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

  const names = ['Massimo', 'Gina', 'Luca', 'Rosa', 'Tony', 'Sal', 'Vito', 'Carmela'];
  const show = (label, g) => console.log(`${label} → ${g.winner}\n  ` + g.log.join('\n  '));

  // Settings validation: roles that don't fit are rejected.
  {
    const hh = await post('/api/create', { name: 'A' });
    for (const n of ['B', 'C', 'D']) await post('/api/join', { code: hh.code, name: n });
    await act(hh, 'settings', { settings: { mafia: 1, nurse: 1, cop: 1, sniper: 1, jester: 1 } });
    const bad = await act(hh, 'start');
    assert(bad.error && /need 5 players/.test(bad.error), 'too many roles rejected: ' + bad.error);
    await act(hh, 'settings', { settings: { nurse: 0, cop: 0, sniper: 0, jester: 0, mafia: 9 } });
    assert(rooms.get(hh.code).settings.mafia === 6, 'mafia clamped');
  }

  // 1. Town wins with perfect votes; Sniper shoots a Mafia member.
  const g1 = await playGame(names, { mafia: 2, nurse: 1, cop: 1, sniper: 1, jester: 0, sniperBullets: 1 }, {
    mafiaTarget: (town) => town.find((p) => true),
    nurse: (opts, me) => (opts.includes(me) ? me : opts[0]),
    sniper: (alive, roleOf) => alive.find((p) => roleOf(p) === 'mafia'),
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) === 'mafia'),
  });
  show('Game 1 (sniper)', g1);
  assert(g1.winner === 'town', 'town should win');
  assert(g1.log.some((l) => /died in the night — they were in the Mafia/.test(l)), 'sniper killed a mafia member');
  assert(!g1.log.some((l) => /shot by|killed by/.test(l)), 'cause of death hidden');

  // 2. Mafia wins when town votes innocents (no Jester).
  const g2 = await playGame(names, { mafia: 2, nurse: 1, cop: 1, sniper: 0, jester: 0 }, {
    mafiaTarget: (town) => town[town.length - 1],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) !== 'mafia'),
  });
  show('Game 2', g2);
  assert(g2.winner === 'mafia', 'mafia should win');

  // 3. Jester gets voted out → Jester wins.
  const g3 = await playGame(names, { mafia: 1, nurse: 0, cop: 2, detective: 1, sniper: 1, jester: 1, sniperBullets: 2 }, {
    mafiaTarget: (town, alive, roleOf) => town.find((p) => roleOf(p) !== 'jester'),
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) === 'jester'),
    check: (room) => assert(room.players.filter((p) => p.role === 'cop').length === 2, 'two cops'),
  });
  show('Game 3 (jester)', g3);
  assert(g3.winner === 'jester', 'jester should win');

  // 3b. Jester win doesn't end the game when that's turned off.
  let votedJester = false;
  const g3b = await playGame(names, { mafia: 1, nurse: 0, cop: 1, sniper: 0, jester: 1, jesterEndsGame: false }, {
    mafiaTarget: (town, alive, roleOf) => town.find((p) => roleOf(p) !== 'jester'),
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => {
      const j = alive.find((p) => roleOf(p) === 'jester');
      if (j && !votedJester) { votedJester = true; return j; }
      return alive.find((p) => roleOf(p) === 'mafia');
    },
    check: (room) => assert(room.jesterWins.length === 1, 'jester win recorded'),
  });
  show('Game 3b (jester, game continues)', g3b);
  assert(g3b.winner === 'town', 'town still wins after jester');

  // 3c. Detective game over several nights.
  const g3c = await playGame(names, { mafia: 2, nurse: 1, cop: 0, detective: 2, sniper: 0, jester: 0 }, {
    mafiaTarget: (town) => town[town.length - 1],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) !== 'mafia' && roleOf(p) !== 'detective') || alive[0],
    check: (room) => assert(room.players.some((p) => p.detResults.length), 'detectives got results'),
  });
  show('Game 3c (detectives)', g3c);

  // 3d. Paired Cop: checks two players and learns only whether at least one is Mafia.
  const g3d = await playGame(names, { mafia: 2, nurse: 1, cop: 2, copPair: true, detective: 1, sniper: 0, jester: 0 }, {
    mafiaTarget: (town) => town[town.length - 1],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) === 'mafia'),
    check: (room) => assert(room.players.some((p) => p.copResults.some((r) => r.pair)), 'paired cop results'),
  });
  show('Game 3d (paired cop)', g3d);

  // 4. Every optional role off: just Mafia vs Villagers.
  const g4 = await playGame(names.slice(0, 5), { mafia: 1, nurse: 0, cop: 0, sniper: 0, jester: 0 }, {
    mafiaTarget: (town) => town[0],
    nurse: (opts) => opts[0],
    dayTarget: (alive, roleOf) => alive.find((p) => roleOf(p) === 'mafia'),
    check: (room) => assert(room.players.every((p) => ['mafia', 'villager'].includes(p.role)), 'only mafia/villagers'),
  });
  show('Game 4 (roles off)', g4);
  assert(g4.winner === 'town', 'town wins game 4');

  console.log('\nAll checks passed ✔');
  server.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
