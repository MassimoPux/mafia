'use strict';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

const ROLES = {
  mafia: { name: 'Mafia', emoji: '🔪', desc: 'Each night, agree with your family on someone to kill. Blend in by day.' },
  nurse: { name: 'Nurse', emoji: '💉', desc: 'Each night, choose someone to protect from the Mafia.' },
  cop: { name: 'Cop', emoji: '🕵️', desc: 'Each night, investigate someone to learn whether they’re Mafia.' },
  detective: { name: 'Detective', emoji: '🔎', desc: 'Each night, follow someone and learn who they visited. Work out what each visit means.' },
  sniper: { name: 'Sniper', emoji: '🎯', desc: 'You’re on the Town’s side with limited bullets. At night you may shoot someone — make it count.' },
  jester: { name: 'Jester', emoji: '🃏', desc: 'Get the Town to vote you out during the day and you win alone. Act suspicious — but not too suspicious.' },
  villager: { name: 'Villager', emoji: '🧑', desc: 'No night power. Find the Mafia and vote them out.' },
};
const CHANNELS = { town: 'Town', mafia: '🔪 Mafia', dead: '👻 Graveyard' };

let session = loadSession();
let state = null;
let es = null;
let clockOffset = 0;
const ui = { reveal: false, tab: 'town', seen: { town: 0, mafia: 0, dead: 0 }, logOpen: false, rulesOpen: false, lastPhaseKey: '' };

// ---------- utils ----------
function loadSession() {
  try { return JSON.parse(localStorage.getItem('mafia-session')) || null; } catch { return null; }
}
function saveSession(s) {
  session = s;
  try { s ? localStorage.setItem('mafia-session', JSON.stringify(s)) : localStorage.removeItem('mafia-session'); } catch {}
}
function getName() { try { return localStorage.getItem('mafia-name') || ''; } catch { return ''; } }
function setName(n) { try { localStorage.setItem('mafia-name', n); } catch {} }

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function hue(str) {
  let h = 0;
  for (const ch of str) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
function avatar(name) {
  return `<span class="avatar" style="background:hsl(${hue(name)} 65% 68%)">${esc(name.slice(0, 1).toUpperCase())}</span>`;
}

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3200);
}

async function api(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { error: data.error || 'Something went wrong.', status: r.status };
    return data;
  } catch {
    return { error: 'Can’t reach the server.' };
  }
}

async function act(type, extra = {}) {
  if (!session) return;
  const r = await api('/api/action', { code: session.code, token: session.token, type, ...extra });
  if (r.error) toast(r.error);
  return r;
}

// ---------- connection ----------
function connect() {
  if (es) es.close();
  if (!session) return render();
  es = new EventSource(`/api/events?code=${encodeURIComponent(session.code)}&token=${encodeURIComponent(session.token)}`);
  es.onmessage = (e) => {
    const prev = state;
    state = JSON.parse(e.data);
    if (prev && prev.phase === 'lobby' && state.phase !== 'lobby') ui.reveal = false;
    if (!prev || prev.phase !== state.phase) {
      if (state.phase === 'night' && state.me.role === 'mafia' && state.me.alive) ui.tab = 'mafia';
      else if (state.phase === 'day') ui.tab = state.me.alive ? 'town' : 'dead';
    }
    clockOffset = state.now - Date.now();
    render();
  };
  es.addEventListener('kicked', () => {
    es.close();
    leaveLocal('You left the game.');
  });
  es.onerror = async () => {
    if (es.readyState !== EventSource.CLOSED) return; // browser will retry
    const r = await api('/api/check', { code: session.code, token: session.token });
    if (r.status === 404) leaveLocal('That game no longer exists.');
    else setTimeout(connect, 2000);
  };
}

function leaveLocal(msg) {
  if (es) es.close();
  es = null;
  state = null;
  saveSession(null);
  ui.reveal = false;
  render();
  if (msg) toast(msg);
}

// ---------- render orchestration ----------
function render() {
  // Preserve focused input & chat scroll across re-renders.
  const active = document.activeElement;
  const activeId = active && active.id;
  const selStart = active && active.selectionStart;
  const drafts = {};
  app.querySelectorAll('input[data-keep]').forEach((i) => (drafts[i.id] = i.value));
  const chatLog = app.querySelector('.chat-log');
  const stick = !chatLog || chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 40;
  const logOpen = app.querySelector('details.log-box');
  if (logOpen) ui.logOpen = logOpen.open;
  const rules = app.querySelector('details.rules');
  if (rules) ui.rulesOpen = rules.open;

  document.body.className = state && session ? `phase-${state.phase}` : '';

  if (!session || !state) app.innerHTML = session ? `<p class="center muted" style="margin-top:40vh">Connecting…</p>` : homeView();
  else if (state.phase === 'lobby') app.innerHTML = lobbyView();
  else app.innerHTML = gameView();

  for (const [id, v] of Object.entries(drafts)) {
    const el = document.getElementById(id);
    if (el) el.value = v;
  }
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) {
      el.focus();
      try { if (selStart != null) el.setSelectionRange(selStart, selStart); } catch {}
    }
  }
  const newLog = app.querySelector('.chat-log');
  if (newLog && (stick || !chatLog)) newLog.scrollTop = newLog.scrollHeight;
  if (state && state.chat && state.chat[ui.tab]) ui.seen[ui.tab] = state.chat[ui.tab].length;
  tick();
}

// ---------- home ----------
function homeView() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code') || '';
  return `
  <div class="hero fade-in">
    <img class="hat" src="/icon.svg" alt="" />
    <h1>MAF<span>I</span>A</h1>
    <div class="tag">Kill. Save. Accuse. Trust no one.</div>
  </div>
  <div class="card stack">
    <div>
      <label class="field" for="name">Your name</label>
      <input id="name" data-keep type="text" maxlength="20" autocomplete="nickname" placeholder="e.g. Massimo" value="${esc(getName())}" />
    </div>
    <div>
      <label class="field" for="code">Game code</label>
      <input id="code" data-keep class="code-input" type="tel" inputmode="numeric" maxlength="4" placeholder="····" value="${esc(code)}" />
    </div>
    <button class="btn" onclick="joinGame()">Join game</button>
    <div class="divider">or</div>
    <button class="btn secondary" onclick="createGame()">Host a new game</button>
  </div>`;
}

window.createGame = async () => {
  const name = document.getElementById('name').value.trim();
  if (!name) return toast('Enter your name first.');
  setName(name);
  const r = await api('/api/create', { name });
  if (r.error) return toast(r.error);
  saveSession({ code: r.code, token: r.token });
  history.replaceState(null, '', `/?code=${r.code}`);
  connect();
};

window.joinGame = async () => {
  const name = document.getElementById('name').value.trim();
  const code = document.getElementById('code').value.trim();
  if (!name) return toast('Enter your name first.');
  if (!/^\d{4}$/.test(code)) return toast('Enter the 4-digit game code.');
  setName(name);
  const r = await api('/api/join', { name, code });
  if (r.error) return toast(r.error);
  saveSession({ code: r.code, token: r.token });
  history.replaceState(null, '', `/?code=${r.code}`);
  connect();
};

// ---------- lobby ----------
function isHost() { return state && state.hostId === state.me.id; }

function lobbyView() {
  const s = state.settings;
  const host = isHost();
  const n = state.players.length;
  const dis = host ? '' : 'disabled';

  const players = state.players.map((p) => `
    <li>
      ${avatar(p.name)}
      <span class="name">${esc(p.name)}${p.id === state.me.id ? ' <span class="muted small">(you)</span>' : ''}</span>
      ${p.id === state.hostId ? '<span class="badge host">Host</span>' : ''}
      <span class="dot ${p.connected ? '' : 'off'}" title="${p.connected ? 'Online' : 'Offline'}"></span>
      ${host && p.id !== state.me.id ? `<button class="x" onclick="kick('${p.id}')" aria-label="Remove">×</button>` : ''}
    </li>`).join('');

  const toggle = (key, label, hint) => `
    <div class="set">
      <div><div class="lbl">${label}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>
      <label class="toggle"><input type="checkbox" ${s[key] ? 'checked' : ''} ${dis} onchange="setSetting('${key}', this.checked)" /><span class="slider"></span></label>
    </div>`;
  const timerSel = (key, label, opts) => `
    <div class="set">
      <div class="lbl">${label}</div>
      <select ${dis} onchange="setSetting('${key}', this.value)">
        ${opts.map(([v, t]) => `<option value="${v}" ${s[key] == v ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
    </div>`;

  const villagers = Math.max(0, n - s.mafia - s.nurse - s.cop - s.detective - s.sniper - s.jester);
  const stepper = (key, label, hint, min, max) => `
    <div class="set ${s[key] ? '' : 'off'}">
      <div><div class="lbl">${label}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>
      <div class="stepper">
        <button ${dis || s[key] <= min ? 'disabled' : ''} onclick="setSetting('${key}', ${s[key] - 1})">−</button>
        <span>${s[key] || (min === 0 ? 'Off' : s[key])}</span>
        <button ${dis || s[key] >= max ? 'disabled' : ''} onclick="setSetting('${key}', ${s[key] + 1})">+</button>
      </div>
    </div>`;

  return `
  <div class="topbar">
    <div><div class="phase">Lobby</div><div class="sub">${n} player${n === 1 ? '' : 's'} joined</div></div>
    <button class="btn ghost small" onclick="leave()">Leave</button>
  </div>

  <div class="card code-big">
    <div class="label">Game code</div>
    <div class="digits">${state.code}</div>
    <button class="btn secondary small" onclick="share()">Share invite link</button>
  </div>

  <div class="card">
    <h3>Players</h3>
    <ul class="plist">${players}</ul>
  </div>

  <div class="card settings">
    <h3>Setup ${host ? '' : '<span class="muted small">— host decides</span>'}</h3>
    ${stepper('mafia', '🔪 Mafia', 'Agree on one kill each night', 1, 6)}
    ${stepper('nurse', '💉 Nurse', 'Saves one player each night', 0, 3)}
    ${stepper('cop', '🕵️ Cop', s.copPair ? 'Checks two people at once' : 'Learns if someone is Mafia', 0, 3)}
    ${s.cop ? toggle('copPair', '　Cop checks two people', 'Picks two players and only learns if at least one is Mafia — not which') : ''}
    ${stepper('detective', '🔎 Detective', 'Learns who someone visited', 0, 3)}
    ${stepper('sniper', '🎯 Sniper', 'Town gunman with limited bullets', 0, 3)}
    ${s.sniper ? stepper('sniperBullets', '　Bullets per Sniper', 'Shots for the whole game', 1, 5) : ''}
    ${stepper('jester', '🃏 Jester', 'Wins alone if voted out', 0, 2)}
    <div class="set"><div class="lbl">🧑 Villagers</div><span style="font-weight:700">${villagers}</span></div>
    <details class="rules"${ui.rulesOpen ? ' open' : ''} style="padding-top:10px">
      <summary>More options</summary>
      ${toggle('revealRoles', 'Reveal roles on death', 'Show what someone was when they die')}
      ${toggle('deadSeeRoles', 'Dead can spectate', 'Dead players see every role and night choice')}
      ${s.jester ? toggle('jesterEndsGame', 'Jester win ends the game', 'Off: the Jester wins, but everyone else keeps playing') : ''}
      ${s.nurse ? toggle('nurseSelf', 'Nurse can save self', '') : ''}
      ${s.nurse ? toggle('nurseRepeat', 'Nurse can repeat', 'Save the same person two nights running') : ''}
      ${timerSel('nightSeconds', '🌙 Night timer', [[0, 'Off'], [30, '30 sec'], [45, '45 sec'], [60, '1 min'], [90, '1.5 min'], [120, '2 min']])}
      ${timerSel('daySeconds', '☀️ Day timer', [[0, 'Off'], [60, '1 min'], [120, '2 min'], [180, '3 min'], [300, '5 min'], [480, '8 min']])}
    </details>
    ${state.setupError ? `<p class="warn">${esc(state.setupError)}</p>` : ''}
    <div class="spacer"></div>
    ${host
      ? `<button class="btn" ${state.setupError ? 'disabled' : ''} onclick="act('start')">Start game</button>`
      : `<p class="center muted small">Waiting for the host to start…</p>`}
  </div>

  ${chatView()}
  ${howToPlay()}`;
}

function howToPlay() {
  return `
  <div class="card">
    <details class="log-box"${ui.logOpen ? ' open' : ''}>
      <summary>How to play</summary>
      <div class="rules">
        <p>🌙 <b>Night:</b> the Mafia agree on someone to kill, the Nurse picks someone to save, the Cop picks someone to investigate, and the Sniper can spend a bullet to shoot someone. Everyone else sleeps.</p>
        <p>🔎 <b>Detective:</b> follows one player each night and learns who they visited — the Mafia visit their victim, the Nurse visits who they save, and so on. Villagers stay home.</p>
        <p>🃏 <b>Jester:</b> wins alone — and ends the game — if the Town votes them out.</p>
        <p>☀️ <b>Day:</b> find out who died, argue it out, then vote to eliminate a suspect. Most votes goes — ties or a winning Skip mean nobody does.</p>
        <p>🏆 <b>Win:</b> the Town wins when every Mafia member is gone. The Mafia win once they match or outnumber everyone else.</p>
      </div>
    </details>
  </div>`;
}

window.setSetting = (key, value) => act('settings', { settings: { [key]: value } });
window.kick = (id) => act('kick', { id });
window.leave = async () => {
  const r = await act('leave');
  if (r && !r.error) leaveLocal();
};
window.share = async () => {
  const url = `${location.origin}/?code=${state.code}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'Join my Mafia game', text: `Join my Mafia game — code ${state.code}`, url }); return; } catch {}
  }
  try { await navigator.clipboard.writeText(url); toast('Invite link copied!'); } catch { toast(url); }
};

// ---------- game ----------
function phaseTitle() {
  switch (state.phase) {
    case 'night': return `Night ${state.round}`;
    case 'day': return `Day ${state.round}`;
    case 'verdict': return `Day ${state.round}`;
    case 'over': return 'Game over';
  }
  return '';
}

function gameView() {
  const key = state.phase + state.round;
  const fresh = key !== ui.lastPhaseKey;
  ui.lastPhaseKey = key;
  const alive = state.players.filter((p) => p.alive).length;
  const timer = state.deadline ? `<span class="pill timer" data-deadline="${state.deadline}">0:00</span>` : '';
  return `
  <div class="topbar">
    <div><div class="phase">${phaseTitle()}</div><div class="sub">Code ${state.code} · ${alive} alive</div></div>
    ${timer}
  </div>
  ${roleCard()}
  <div class="spacer"></div>
  <div class="${fresh ? 'fade-in' : ''}">${phasePanel()}</div>
  ${copCard()}
  ${detCard()}
  ${hostBar()}
  ${playersCard()}
  ${chatView()}
  <div class="card">
    <details class="log-box"${ui.logOpen ? ' open' : ''}>
      <summary>Game log</summary>
      <ul class="log">${state.log.slice().reverse().map((l) => `<li>${esc(l.text)}</li>`).join('')}</ul>
    </details>
  </div>`;
}

function roleCard() {
  const me = state.me;
  const r = ROLES[me.role];
  if (!r) return '';
  if (!me.alive && state.phase !== 'over') {
    return `<div class="role-card"><div class="emoji">👻</div><div><div class="rname">You’re dead</div>
      <div class="rdesc">You were the ${r.name}. Watch quietly — you can still chat in the Graveyard.</div></div></div>`;
  }
  if (!ui.reveal && state.phase !== 'over') {
    return `<div class="role-card hidden" onclick="toggleReveal()"><div class="emoji">🂠</div>
      <div><div class="rname">?????</div><div class="rdesc">Tap to see your role — keep your screen hidden.</div></div></div>`;
  }
  let extra = '';
  if (me.role === 'mafia') {
    const fam = state.players.filter((p) => p.role === 'mafia' && p.id !== me.id).map((p) => p.name + (p.alive ? '' : ' ☠️'));
    extra = fam.length ? `<div class="rdesc">Your family: <b>${esc(fam.join(', '))}</b></div>` : `<div class="rdesc">You work alone.</div>`;
  }
  if (me.role === 'sniper') extra = `<div class="rdesc">Bullets left: <b>${'🎯'.repeat(me.bullets) || 'none'}</b></div>`;
  return `<div class="role-card ${me.role}" onclick="toggleReveal()">
    <span class="peek">${state.phase === 'over' ? '' : 'tap to hide'}</span>
    <div class="emoji">${r.emoji}</div>
    <div><div class="rname">${r.name}</div><div class="rdesc">${r.desc}</div>${extra}</div></div>`;
}
window.toggleReveal = () => { ui.reveal = !ui.reveal; render(); };

const nameOf = (id) => (state.players.find((p) => p.id === id) || {}).name || '?';

function phasePanel() {
  switch (state.phase) {
    case 'night': return nightPanel();
    case 'day': return announcementBanner() + '<div class="spacer"></div>' + votePanel();
    case 'verdict': return verdictBanner();
    case 'over': return overPanel();
  }
  return '';
}

function nightPanel() {
  const me = state.me;
  const n = state.night || {};
  const living = state.players.filter((p) => p.alive);

  if (!me.alive) {
    if (!n.mafiaPicks) return sleepBox('👻', 'The town sleeps', 'Waiting for the night to end…');
    const picks = Object.entries(n.mafiaPicks).filter(([, t]) => t).map(([m, t]) => `${esc(nameOf(m))} → ${esc(nameOf(t))}`);
    return `<div class="card"><h3>Spectating the night</h3>
      <ul class="results">
        <li><span>🔪 Mafia</span><span>${picks.length ? picks.join('<br>') : '<span class="muted">deciding…</span>'}</span></li>
        ${spectateRole('nurse', '💉', n.nursePicks)}
        ${spectateRole('cop', '🕵️', n.copPicks)}
        ${spectateRole('detective', '🔎', n.detectivePicks)}
        ${spectateRole('sniper', '🎯', n.sniperPicks)}
      </ul></div>`;
  }

  if (me.role === 'mafia') {
    const picks = n.mafiaPicks || {};
    const mafia = living.filter((p) => p.role === 'mafia');
    const targets = living.filter((p) => p.role !== 'mafia');
    const agreed = mafia.every((m) => picks[m.id]) && new Set(mafia.map((m) => picks[m.id])).size === 1;
    const grid = targets.map((t) => {
      const who = mafia.filter((m) => picks[m.id] === t.id).map((m) => (m.id === me.id ? 'You' : m.name));
      return targetBtn(t, n.myPick === t.id, who.length ? `🔪 ${who.join(', ')}` : '', `pick('${t.id}')`);
    }).join('');
    return `<div class="card"><h3>Who should the Mafia kill?</h3>
      <p class="muted small">${mafia.length > 1 ? 'Everyone in the family must pick the same target.' : 'Pick your victim.'}
      ${n.myPick && !agreed && mafia.length > 1 ? ' <b style="color:var(--gold)">Not agreed yet.</b>' : ''}
      ${n.myPick && (agreed || mafia.length === 1) ? ' Waiting for the night to end…' : ''}</p>
      <div class="grid">${grid}</div></div>`;
  }

  if (me.role === 'nurse') {
    const grid = living.map((t) => {
      const blockedSelf = t.id === me.id && !state.settings.nurseSelf;
      const blockedRepeat = n.lastSave && t.id === n.lastSave;
      const meta = blockedRepeat ? 'Saved last night' : blockedSelf ? 'Can’t save yourself' : t.id === me.id ? 'You' : '';
      return targetBtn(t, n.myPick === t.id, meta, `pick('${t.id}')`, blockedSelf || blockedRepeat);
    }).join('');
    return `<div class="card"><h3>Who will you save?</h3>
      <p class="muted small">${n.myPick ? `Protecting <b>${esc(nameOf(n.myPick))}</b>. You can change your mind until the night ends.` : 'If the Mafia target them, they survive.'}</p>
      <div class="grid">${grid}</div></div>`;
  }

  if (me.role === 'cop') {
    const picks = n.myPicks || [];
    const pair = state.settings.copPair;
    const checked = {};
    for (const r of state.copResults || []) {
      if (r.pair) r.ids.forEach((id, i) => (checked[id] = `With ${r.names[1 - i]}: ${r.mafia ? 'Mafia among them' : 'both innocent'}`));
      else checked[r.id] = r.mafia ? 'Checked: MAFIA' : 'Checked: innocent';
    }
    const grid = living.filter((t) => t.id !== me.id)
      .map((t) => targetBtn(t, picks.includes(t.id), checked[t.id] || '', `pick('${t.id}')`)).join('');
    const names = picks.map((id) => `<b>${esc(nameOf(id))}</b>`);
    let status;
    if (!pair) status = picks.length ? `Investigating ${names[0]}. You’ll learn the result at dawn.` : 'You’ll find out whether they’re in the Mafia.';
    else if (picks.length === 2) status = `Checking ${names[0]} and ${names[1]}. At dawn you’ll learn if at least one is Mafia — not which.`;
    else if (picks.length === 1) status = `${names[0]} picked — <b style="color:var(--gold)">pick one more.</b>`;
    else status = 'Pick <b>two</b> players. You’ll learn if at least one of them is Mafia, but not which one.';
    return `<div class="card"><h3>${pair ? 'Which two will you investigate?' : 'Who will you investigate?'}</h3>
      <p class="muted small">${status}</p>
      <div class="grid">${grid}</div></div>`;
  }

  if (me.role === 'detective') {
    const seen = {};
    for (const r of state.detResults || []) seen[r.id] = r.visited ? `Night ${r.round}: visited ${r.visited}` : `Night ${r.round}: stayed home`;
    const grid = living.filter((t) => t.id !== me.id)
      .map((t) => targetBtn(t, n.myPick === t.id, seen[t.id] || '', `pick('${t.id}')`)).join('');
    return `<div class="card"><h3>Who will you follow?</h3>
      <p class="muted small">${n.myPick ? `Following <b>${esc(nameOf(n.myPick))}</b>. At dawn you’ll learn who they visited.` : 'You’ll see who they went to see tonight — or that they stayed home.'}</p>
      <div class="grid">${grid}</div></div>`;
  }

  if (me.role === 'sniper') {
    if (!me.bullets) return sleepBox('🎯', 'Out of bullets', 'You’ve used every shot. Sleep tight — and keep helping the Town by day.');
    const grid = living.filter((t) => t.id !== me.id).map((t) => targetBtn(t, n.myPick === t.id, '', `pick('${t.id}')`)).join('');
    const status = n.myPick === 'hold' ? 'Holding fire tonight.'
      : n.myPick ? `Aiming at <b>${esc(nameOf(n.myPick))}</b>. The shot fires at dawn.`
      : `You have <b>${me.bullets}</b> bullet${me.bullets > 1 ? 's' : ''} left for the whole game. Shoot someone, or hold fire.`;
    return `<div class="card"><h3>🎯 Take a shot?</h3>
      <p class="muted small">${status}</p>
      <div class="grid">${grid}
        <button class="target skip ${n.myPick === 'hold' ? 'selected' : ''}" onclick="holdFire()"><span class="tname">Hold fire</span>
        <span class="tmeta">Save your bullet</span></button></div></div>`;
  }

  if (me.role === 'jester')
    return sleepBox('🃏', 'The Jester sleeps', 'Plan your act for tomorrow. Make them want to vote you out…');
  return sleepBox('🌙', 'You’re asleep', 'The night roles are making their moves. Wait for morning…');
}

function spectateRole(role, emoji, picks = {}) {
  return state.players.filter((p) => p.role === role && p.alive).map((p) => {
    const t = picks[p.id];
    const empty = !t || (Array.isArray(t) && !t.length);
    const what = empty ? '<span class="muted">deciding…</span>' : t === 'hold' ? '<span class="muted">holding fire</span>'
      : esc([].concat(t).map(nameOf).join(' + '));
    return `<li><span>${emoji} ${esc(p.name)}</span><span>${what}</span></li>`;
  }).join('');
}

function sleepBox(emoji, title, text) {
  return `<div class="card sleep"><div class="moon">${emoji}</div><h3>${title}</h3><p class="muted">${text}</p></div>`;
}

function targetBtn(p, selected, meta, onclick, disabled = false, count = null) {
  return `<button class="target ${selected ? 'selected' : ''}" ${disabled ? 'disabled' : ''} onclick="${onclick}">
    ${count ? `<span class="count">${count}</span>` : ''}
    <span class="tname">${esc(p.name)}</span><span class="tmeta">${esc(meta)}</span></button>`;
}

window.holdFire = () => {
  const n = state.night || {};
  if (n.myPick === 'hold') act('pick', { id: null });
  else act('pick', { hold: true });
};

window.pick = (id) => {
  const n = state.night || {};
  if (state.me.role === 'cop' && state.settings.copPair) return act('pick', { id }); // server toggles each of the two
  if (state.me.role === 'cop') return act('pick', { id: (n.myPicks || [])[0] === id ? null : id });
  act('pick', { id: n.myPick === id ? null : id });
};

function roleLabel(role) {
  if (!role) return '';
  if (role === 'mafia') return 'They were in the <b>Mafia</b>.';
  return `They were ${role === 'jester' ? 'the' : 'a'} <b>${ROLES[role].name}</b>.`;
}

function announcementBanner() {
  const a = state.announcement;
  if (!a) return '';
  const deaths = a.deaths || [];
  const savedLine = a.saved ? '<div class="muted small" style="margin-top:6px">💉 The Nurse also saved someone from an attack.</div>' : '';
  if (deaths.length) {
    const rows = deaths.map((d) => `<div style="margin:8px 0"><div class="big">☠️ ${esc(d.name)}</div>
        <div class="muted">${d.id === state.me.id ? 'That’s you — you' : 'They'} didn’t survive the night. ${roleLabel(d.role)}</div></div>`).join('');
    return `<div class="banner killed"><div class="muted small">Last night…</div>${rows}${savedLine}</div>`;
  }
  if (a.saved)
    return `<div class="banner saved"><div class="emoji">💉</div><div class="big">Nobody died</div>
      <div class="muted">Someone was attacked, but the Nurse got there in time.</div></div>`;
  return `<div class="banner"><div class="emoji">🌅</div><div class="big">A quiet night</div><div class="muted">Nobody died.</div></div>`;
}

function votePanel() {
  const me = state.me;
  const votes = state.votes || {};
  const living = state.players.filter((p) => p.alive);
  const voters = {};
  for (const [v, t] of Object.entries(votes)) (voters[t] = voters[t] || []).push(v === me.id ? 'You' : nameOf(v));
  const myVote = votes[me.id];
  const canVote = me.alive;
  const grid = living.filter((t) => t.id !== me.id).map((t) =>
    targetBtn(t, myVote === t.id, (voters[t.id] || []).join(', '), `vote('${t.id}')`, !canVote, (voters[t.id] || []).length || null)).join('');
  const skipN = (voters.skip || []).length;
  const done = Object.keys(votes).length;
  return `<div class="card"><h3>Vote to eliminate</h3>
    <p class="muted small">${canVote ? 'Discuss, then vote. Voting closes when everyone alive has voted.' : 'You’re dead — you can watch, but not vote.'}
    <b>${done}/${living.length}</b> voted.</p>
    <div class="grid">${grid}
      <button class="target skip ${myVote === 'skip' ? 'selected' : ''}" ${canVote ? '' : 'disabled'} onclick="vote('skip')">
        ${skipN ? `<span class="count">${skipN}</span>` : ''}<span class="tname">Skip vote</span>
        <span class="tmeta">${esc((voters.skip || []).join(', '))}</span></button>
    </div></div>`;
}

window.vote = (id) => {
  const mine = (state.votes || {})[state.me.id];
  act('vote', { id: mine === id ? null : id });
};

function verdictView() {
  const v = state.verdict;
  if (!v) return '';
  const tally = v.tally.length || v.skip
    ? `<ul class="tally">${v.tally.map((t) => `<li><span>${esc(t.name)}</span><b>${t.count}</b></li>`).join('')}
        ${v.skip ? `<li><span class="muted">Skip</span><b>${v.skip}</b></li>` : ''}</ul>` : '';
  if (v.jesterWin)
    return `<div class="banner win-jester"><div class="emoji">🃏</div><div class="big">${esc(v.name)} was the Jester!</div>
      <div class="muted">They wanted to be voted out — the Jester wins. ${state.phase === 'over' ? '' : 'The game carries on for everyone else.'}</div>${tally}</div>`;
  if (v.kind === 'eliminated')
    return `<div class="banner killed"><div class="emoji">⚖️</div><div class="big">${esc(v.name)} was voted out</div>
      <div class="muted">${roleLabel(v.role)}</div>${tally}</div>`;
  return `<div class="banner"><div class="emoji">⚖️</div><div class="big">Nobody was voted out</div>
    <div class="muted">${esc(v.reason || '')}</div>${tally}</div>`;
}

function verdictBanner() {
  return `${verdictView()}<div class="spacer"></div>
    ${isHost() ? `<button class="btn accent" onclick="act('continue')">🌙 Begin Night ${state.round + 1}</button>`
      : `<p class="center muted small">Waiting for the host to start the night…</p>`}`;
}

function overPanel() {
  const town = state.winner === 'town';
  const jester = state.winner === 'jester';
  const roles = state.players.map((p) => `
    <li class="${p.alive ? '' : 'dead'}">${avatar(p.name)}<span class="name">${esc(p.name)}</span>
    <span class="badge ${p.role}">${ROLES[p.role] ? ROLES[p.role].emoji + ' ' + ROLES[p.role].name : ''}</span></li>`).join('');
  return `
  ${jester ? `
  <div class="banner win-jester">
    <div class="emoji">🃏</div>
    <div class="big">The Jester wins!</div>
    <div class="muted">${esc((state.jesterWins.at(-1) || {}).name || 'The Jester')} tricked the Town into voting them out.</div>
  </div>` : `
  <div class="banner ${town ? 'win-town' : 'win-mafia'}">
    <div class="emoji">${town ? '🎉' : '🔪'}</div>
    <div class="big">${town ? 'The Town wins!' : 'The Mafia wins!'}</div>
    <div class="muted">${town ? 'Every member of the Mafia has been found.' : 'The Town can no longer outvote them.'}</div>
    ${state.jesterWins.length ? `<div class="muted" style="margin-top:8px">🃏 Also a winner: ${esc(state.jesterWins.map((j) => j.name).join(', '))} (Jester)</div>` : ''}
  </div>`}
  <div class="spacer"></div>
  <div class="card"><h3>Who was who</h3><ul class="plist">${roles}</ul></div>
  <div class="host-bar">
    ${isHost() ? `<button class="btn" onclick="act('lobby')">Play again</button>` : `<p class="center muted small grow" style="flex:1">Waiting for the host to start a new game…</p>`}
    <button class="btn ghost" style="width:auto" onclick="leave()">Leave</button>
  </div>`;
}

function copCard() {
  const res = state.copResults;
  if (!res || !res.length || state.phase === 'over') return '';
  const mine = state.me.role === 'cop';
  return `<div class="card" style="margin-top:12px"><h3>🕵️ ${mine ? 'Your investigations' : 'Investigations'}</h3>
    <ul class="results">${res.map((r) => `<li><span>Night ${r.round}: ${r.cop ? esc(r.cop) + ' → ' : ''}${esc(r.pair ? r.names.join(' & ') : r.name)}</span>
      <span class="${r.mafia ? 'guilty' : 'innocent'}">${r.pair ? (r.mafia ? 'At least one is MAFIA' : 'Both innocent') : r.mafia ? 'MAFIA' : 'Innocent'}</span></li>`).join('')}</ul></div>`;
}

function detCard() {
  const res = state.detResults;
  if (!res || !res.length || state.phase === 'over') return '';
  const mine = state.me.role === 'detective';
  return `<div class="card" style="margin-top:12px"><h3>🔎 ${mine ? 'Your stakeouts' : 'Stakeouts'}</h3>
    <ul class="results">${res.map((r) => `<li><span>Night ${r.round}: ${r.det ? esc(r.det) + ' → ' : ''}${esc(r.name)}</span>
      <span>${r.visited ? `visited <b>${esc(r.visited)}</b>` : '<span class="muted">stayed home</span>'}</span></li>`).join('')}</ul></div>`;
}

function hostBar() {
  if (!isHost()) return '';
  if (state.phase === 'night')
    return `<div class="host-bar"><button class="btn ghost small" style="width:100%" onclick="forceEnd('night')">Host: end the night now</button></div>`;
  if (state.phase === 'day')
    return `<div class="host-bar"><button class="btn ghost small" style="width:100%" onclick="forceEnd('day')">Host: close voting now</button></div>`;
  return '';
}
window.forceEnd = (what) => {
  const msg = what === 'night'
    ? 'End the night now? Anyone who hasn’t chosen loses their action (Mafia: most-picked target is used).'
    : 'Close voting now and count the votes so far?';
  if (confirm(msg)) act('force');
};

function playersCard() {
  if (state.phase === 'over') return '';
  const list = state.players.map((p) => `
    <li class="${p.alive ? '' : 'dead'}">
      ${avatar(p.name)}
      <span class="name">${esc(p.name)}${p.id === state.me.id ? ' <span class="muted small">(you)</span>' : ''}</span>
      ${p.role && (p.id !== state.me.id || ui.reveal || !p.alive) ? `<span class="badge ${p.role}">${ROLES[p.role].name}</span>` : ''}
      ${!p.alive ? '<span class="badge">Dead</span>' : ''}
      ${p.id === state.hostId ? '<span class="badge host">Host</span>' : ''}
      <span class="dot ${p.connected ? '' : 'off'}"></span>
    </li>`).join('');
  return `<div class="card" style="margin-top:12px"><h3>Players</h3><ul class="plist">${list}</ul></div>`;
}

// ---------- chat ----------
function chatView() {
  const chans = Object.keys(CHANNELS).filter((c) => state.chat[c]);
  if (!chans.includes(ui.tab)) ui.tab = chans[0] || 'town';
  const msgs = state.chat[ui.tab] || [];
  const tabs = chans.length > 1 ? `<div class="tabs">${chans.map((c) => {
    const unread = c !== ui.tab && (state.chat[c] || []).length > (ui.seen[c] || 0);
    return `<button class="tab ${c === ui.tab ? 'active' : ''}" onclick="setTab('${c}')">${CHANNELS[c]}${unread ? '<span class="unread"></span>' : ''}</button>`;
  }).join('')}</div>` : '';
  const canWrite = state.canWrite[ui.tab];
  let placeholder = 'Say something…';
  if (!canWrite) {
    if (ui.tab === 'town' && state.phase === 'night') placeholder = 'The town is asleep…';
    else if (ui.tab === 'town' && !state.me.alive) placeholder = 'The dead can’t speak here';
    else placeholder = 'You can’t talk here right now';
  }
  return `<div class="card" style="margin-top:12px">
    ${tabs || '<h3>Chat</h3>'}
    <div class="chat-log">${msgs.length ? msgs.map((m) =>
      `<div class="msg ${m.from === state.me.id ? 'me' : ''}"><b>${esc(m.name)}:</b> ${esc(m.text)}</div>`).join('') : '<div class="empty">No messages yet</div>'}</div>
    <form class="chat-form" onsubmit="sendChat(event)">
      <input id="chat-input" data-keep type="text" maxlength="300" autocomplete="off" placeholder="${placeholder}" ${canWrite ? '' : 'disabled'} />
      <button class="btn" ${canWrite ? '' : 'disabled'}>Send</button>
    </form></div>`;
}
window.setTab = (c) => { ui.tab = c; const i = document.getElementById('chat-input'); if (i) i.value = ''; render(); };
window.sendChat = (e) => {
  e.preventDefault();
  const input = document.getElementById('chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  act('chat', { channel: ui.tab, text });
};

// ---------- timer ----------
function tick() {
  document.querySelectorAll('[data-deadline]').forEach((el) => {
    const ms = Math.max(0, Number(el.dataset.deadline) - (Date.now() + clockOffset));
    const s = Math.ceil(ms / 1000);
    el.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });
}
setInterval(tick, 500);

connect();
