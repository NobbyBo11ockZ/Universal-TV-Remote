'use strict';

// Named "api" because the bridge already defines a global called "tv".
const api = window.tv;
const $ = (id) => document.getElementById(id);

const statusText = $('statusText');
const statusDetail = $('statusDetail');
const connForm = $('connForm');
const ipInput = $('ipInput');
const connectBtn = $('connectBtn');
const scanBtn = $('scanBtn');
const formError = $('formError');
const pinBtn = $('pinBtn');

const nowBar = $('nowBar');
const nowApp = $('nowApp');
const nowVol = $('nowVol');
const volLabel = $('volLabel');
const volFill = $('volFill');

const remoteEl = $('remote');
const led = $('led');
const apps = $('apps');
const keypad = $('keypad');
const keypadToggle = $('keypadToggle');
const toastEl = $('toast');

const pairDialog = $('pairDialog');
const pairForm = $('pairForm');
const pairCode = $('pairCode');
const pairError = $('pairError');
const pairCancel = $('pairCancel');

const scanDialog = $('scanDialog');
const scanStatus = $('scanStatus');
const scanFill = $('scanFill');
const scanResults = $('scanResults');
const scanAgain = $('scanAgain');
const scanClose = $('scanClose');

const MODE_NAMES = { android: 'Android TV', vestel: 'Vestel SmartCenter' };
// The TV reports the foreground app as a package id; show a readable name for common ones.
const APP_NAMES = {
  'com.google.android.youtube.tv': 'YouTube',
  'com.netflix.ninja': 'Netflix',
  'com.amazon.amazonvideo.livingroom': 'Prime Video',
  'com.disney.disneyplus': 'Disney+',
  'com.google.android.tvlauncher': 'Home',
  'com.google.android.apps.tv.launcherx': 'Home',
  'com.spotify.tv.android': 'Spotify',
  'com.plexapp.android': 'Plex'
};
const DEFAULT_DETAIL = "Enter your TV's IP address, or scan to find it.";

// Keys that repeat while held, like on a physical remote.
const REPEATABLE = new Set([
  'KEYCODE_DPAD_UP', 'KEYCODE_DPAD_DOWN', 'KEYCODE_DPAD_LEFT', 'KEYCODE_DPAD_RIGHT',
  'KEYCODE_VOLUME_UP', 'KEYCODE_VOLUME_DOWN', 'KEYCODE_CHANNEL_UP', 'KEYCODE_CHANNEL_DOWN'
]);
const REPEAT_DELAY_MS = 400;
const REPEAT_EVERY_MS = 130;

const KEYBOARD = {
  ArrowUp: 'KEYCODE_DPAD_UP', ArrowDown: 'KEYCODE_DPAD_DOWN',
  ArrowLeft: 'KEYCODE_DPAD_LEFT', ArrowRight: 'KEYCODE_DPAD_RIGHT',
  Enter: 'KEYCODE_DPAD_CENTER',
  Backspace: 'KEYCODE_BACK', Escape: 'KEYCODE_BACK',
  Home: 'KEYCODE_HOME', h: 'KEYCODE_HOME',
  ContextMenu: 'KEYCODE_MENU',
  '+': 'KEYCODE_VOLUME_UP', '=': 'KEYCODE_VOLUME_UP', '-': 'KEYCODE_VOLUME_DOWN',
  m: 'KEYCODE_VOLUME_MUTE',
  PageUp: 'KEYCODE_CHANNEL_UP', PageDown: 'KEYCODE_CHANNEL_DOWN',
  ' ': 'KEYCODE_MEDIA_PLAY'
};
for (let d = 0; d <= 9; d++) KEYBOARD[String(d)] = 'KEYCODE_' + d;

const state = {
  status: 'idle',   // idle | connecting | pairing | connected
  mode: null,       // android | vestel
  host: '',
  error: '',
  detail: '',       // overrides the default detail line while connecting
  app: '',
  volume: null,     // { level, maximum, muted }
  powered: null,
  linkUp: true     // false while the TV has stopped answering
};

const remoteKeys = Array.from(remoteEl.querySelectorAll('button[data-key], button[data-applink]'));
let keysEnabled = null;  // last state applied to the keys, so they are only touched when it changes
let inFlight = 0;        // key presses sent but not yet answered
let attemptId = 0;       // increments on every connect/disconnect so late replies are ignored
let retriedUnpair = false;
let scanning = false;

/* ---------- rendering ---------- */

function set(patch) {
  Object.assign(state, patch);
  render();
}

function render() {
  const { status, mode, host, error } = state;
  const connected = status === 'connected';
  const busy = status === 'connecting' || status === 'pairing';

  document.body.dataset.state = status;
  document.body.dataset.link = connected && !state.linkUp ? 'down' : 'up';
  if (error && status === 'idle') document.body.dataset.error = '';
  else delete document.body.dataset.error;

  let title = 'Not connected';
  let detail = error || DEFAULT_DETAIL;
  if (status === 'connecting') { title = 'Connecting…'; detail = state.detail || host; }
  if (status === 'pairing') { title = 'Waiting for the pairing code'; detail = host; }
  if (connected) {
    title = state.powered === false ? 'Connected · TV is off' : 'Connected';
    detail = host + ' · ' + (MODE_NAMES[mode] || 'TV');
    if (!state.linkUp) { title = 'Reconnecting…'; detail = host + ' · the TV is not responding'; }
  }
  if (status === 'idle' && error) title = "Couldn't connect";
  statusText.textContent = title;
  statusDetail.textContent = detail;

  connectBtn.textContent = connected ? 'Disconnect' : busy ? 'Cancel' : 'Connect';
  connectBtn.classList.toggle('primary', status === 'idle');
  ipInput.disabled = status !== 'idle';
  scanBtn.disabled = busy;

  if (connected !== keysEnabled) {
    keysEnabled = connected;
    remoteKeys.forEach((b) => { b.disabled = !connected; });
  }
  apps.hidden = connected && mode === 'vestel';

  // Now-playing strip: only Android TV reports the current app and volume.
  const vol = state.volume;
  const hasVol = !!vol && vol.maximum > 0;
  nowBar.hidden = !(connected && (state.app || hasVol));
  nowApp.textContent = APP_NAMES[state.app] || state.app;
  nowVol.hidden = !hasVol;
  if (hasVol) {
    volLabel.textContent = vol.muted ? 'Muted' : 'Volume ' + vol.level;
    volFill.style.width = Math.max(0, Math.min(100, (vol.level / vol.maximum) * 100)) + '%';
    nowVol.classList.toggle('muted-state', vol.muted);
  }
}

function showFieldError(el, input, msg) {
  el.textContent = msg;
  el.hidden = !msg;
  if (msg) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

let ledTimer = null;
function blink(isError) {
  led.classList.remove('on', 'err');
  led.classList.add(isError ? 'err' : 'on');
  clearTimeout(ledTimer);
  ledTimer = setTimeout(() => led.classList.remove('on', 'err'), isError ? 600 : 110);
}

/* ---------- connection ---------- */

function looksLikeHost(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) return m.slice(1).every((n) => Number(n) <= 255);
  if (/^[\d.]+$/.test(host)) return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(host);
}

async function connect(rawHost, opts) {
  const host = String(rawHost || '').trim();
  const silent = !!(opts && opts.silent);
  if (!looksLikeHost(host)) {
    showFieldError(formError, ipInput, 'Enter a valid IP address, like 192.168.1.50.');
    ipInput.focus();
    return;
  }
  showFieldError(formError, ipInput, '');
  if (!(opts && opts.keepRetryFlag)) retriedUnpair = false;

  const id = ++attemptId;
  ipInput.value = host;
  set({ status: 'connecting', host, mode: null, error: '', detail: '', app: '', volume: null, powered: null, linkUp: true });

  let res;
  try {
    res = await api.connect(host);
  } catch (err) {
    res = { ok: false, error: 'Something went wrong while connecting.' };
  }
  if (id !== attemptId) return;           // superseded by a newer connect/disconnect
  if (res.cancelled) return;

  if (res.ok) {
    if (pairDialog.open) pairDialog.close();
    set({ status: 'connected', mode: res.mode, error: '' });
  } else {
    if (pairDialog.open) pairDialog.close();
    // A failed auto-connect at launch isn't an error the user caused; stay quiet.
    set({ status: 'idle', mode: null, error: silent ? '' : (res.error || 'Could not connect.') });
  }
}

async function disconnect() {
  attemptId++;
  if (pairDialog.open) pairDialog.close();
  set({ status: 'idle', mode: null, error: '', app: '', volume: null, powered: null });
  try { await api.disconnect(); } catch (err) { /* already gone */ }
}

connForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.status === 'idle') connect(ipInput.value);
  else disconnect();
});
ipInput.addEventListener('input', () => showFieldError(formError, ipInput, ''));

api.on('remote:secret', () => {
  if (state.status === 'idle') return;
  set({ status: 'pairing' });
  pairCode.value = '';
  showFieldError(pairError, pairCode, '');
  if (!pairDialog.open) pairDialog.showModal();
  pairCode.focus();
});

api.on('remote:ready', (info) => {
  if (state.status === 'idle') return;
  if (pairDialog.open) pairDialog.close();
  set({ status: 'connected', mode: info && info.mode, host: (info && info.host) || state.host, error: '' });
});

api.on('remote:powered', (on) => set({ powered: !!on }));
api.on('remote:volume', (v) => set({ volume: v }));
api.on('remote:current_app', (name) => set({ app: name || '' }));

api.on('remote:unpaired', () => {
  // The TV no longer trusts the saved pairing. Start a fresh pairing once, automatically.
  if (!retriedUnpair && state.host) {
    retriedUnpair = true;
    toast('The TV asked to pair again.');
    connect(state.host, { keepRetryFlag: true });
    return;
  }
  attemptId++;
  set({ status: 'idle', mode: null, error: 'The TV rejected the pairing. Connect again to pair.' });
});

api.on('remote:error', (msg) => {
  blink(true);
  if (state.status === 'connected') toast('TV connection problem: ' + msg);
});

api.on('remote:link', (up) => {
  if (state.status === 'connected') set({ linkUp: !!up });
});

api.on('remote:disconnected', () => {
  if (state.status !== 'idle') set({ status: 'idle', mode: null });
});

/* ---------- pairing dialog ---------- */

pairCode.addEventListener('input', () => {
  pairCode.value = pairCode.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  showFieldError(pairError, pairCode, '');
});

pairForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = pairCode.value.trim();
  if (!/^[0-9A-F]{6}$/.test(code)) {
    showFieldError(pairError, pairCode, 'Enter all 6 characters shown on the TV (0–9 and A–F).');
    pairCode.focus();
    return;
  }
  const id = attemptId;
  const res = await api.sendCode(code);
  if (id !== attemptId) return;
  pairDialog.close();
  if (res.ok) {
    set({ status: 'connecting', detail: 'Finishing pairing…' });
  } else {
    // The TV ends the pairing session after a wrong code, so a new one has to be started.
    attemptId++;
    set({ status: 'idle', mode: null, error: (res.error || 'Pairing failed.') + ' Connect again to get a new code.' });
    api.disconnect().catch(() => {});
  }
});

pairCancel.addEventListener('click', disconnect);
pairDialog.addEventListener('cancel', () => { disconnect(); });   // Esc

/* ---------- network scan ---------- */

function renderScanResults(results) {
  scanResults.replaceChildren(...results.map((r) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scan-item';

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-tv');
    icon.append(use);

    const text = document.createElement('span');
    text.className = 'scan-item-text';
    const ip = document.createElement('strong');
    ip.textContent = r.ip;
    const type = document.createElement('span');
    type.textContent = (r.name ? r.name + ' · ' : '') + (MODE_NAMES[r.type] || 'TV');
    text.append(ip, type);

    const go = document.createElement('span');
    go.className = 'scan-item-go';
    go.textContent = 'Connect';

    btn.append(icon, text, go);
    btn.addEventListener('click', () => {
      scanDialog.close();
      connect(r.ip);
    });
    li.append(btn);
    return li;
  }));
}

async function startScan() {
  if (scanning) return;
  scanning = true;
  scanResults.replaceChildren();
  scanStatus.textContent = 'Looking for TVs on your network…';
  scanFill.style.width = '0%';
  scanAgain.hidden = true;
  scanClose.textContent = 'Cancel';
  if (!scanDialog.open) scanDialog.showModal();

  let res;
  try {
    res = await api.scanNetwork();
  } catch (err) {
    res = { ok: false, error: 'The scan could not be started.' };
  }
  scanning = false;
  scanClose.textContent = 'Close';
  scanAgain.hidden = false;
  if (!scanDialog.open) return;

  if (!res.ok) {
    scanStatus.textContent = res.error;
    return;
  }
  scanFill.style.width = '100%';
  renderScanResults(res.results);
  const n = res.results.length;
  scanStatus.textContent = n === 0
    ? 'No TVs found. Make sure the TV is switched on and on the same network as this PC.'
    : n === 1 ? 'Found 1 TV. Select it to connect.' : 'Found ' + n + ' TVs. Select one to connect.';
}

api.on('net:scanProgress', (p) => {
  if (!scanning || !p) return;
  scanFill.style.width = (p.total ? (p.scanned / p.total) * 100 : 0) + '%';
  if (p.found.length !== scanResults.children.length) renderScanResults(p.found);
});

scanBtn.addEventListener('click', startScan);
scanAgain.addEventListener('click', startScan);
scanClose.addEventListener('click', () => scanDialog.close());
scanDialog.addEventListener('close', () => {
  if (scanning) api.cancelScan().catch(() => {});
});

/* ---------- sending keys ---------- */

let lastFailToast = 0;
async function press(key) {
  if (state.status !== 'connected') return;
  blink(false);
  let res;
  inFlight++;
  try {
    res = await api.sendKey(key);
  } catch (err) {
    res = { ok: false, error: 'The key could not be sent.' };
  }
  inFlight--;
  if (!res.ok) {
    blink(true);
    stopRepeat();
    // A held key can fail many times in a row; say it once.
    if (Date.now() - lastFailToast > 2500) {
      lastFailToast = Date.now();
      toast(res.error || 'The key could not be sent.');
    }
  }
}

let repeatDelay = null;
let repeatTimer = null;
function startRepeat(key) {
  stopRepeat();
  repeatDelay = setTimeout(() => {
    // Skip a beat rather than queue up presses if the TV is answering slowly.
    repeatTimer = setInterval(() => { if (inFlight === 0) press(key); }, REPEAT_EVERY_MS);
  }, REPEAT_DELAY_MS);
}
function stopRepeat() {
  clearTimeout(repeatDelay);
  clearInterval(repeatTimer);
  repeatDelay = repeatTimer = null;
}

// Pointer: act on press (not release), and repeat while held.
remoteEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const btn = e.target.closest('button[data-key]');
  if (!btn || btn.disabled) return;
  const key = btn.dataset.key;
  press(key);
  if (REPEATABLE.has(key)) startRepeat(key);
});
remoteEl.addEventListener('pointerout', (e) => {
  if (e.target.closest && e.target.closest('button[data-key]')) stopRepeat();
});
window.addEventListener('pointerup', stopRepeat);
window.addEventListener('pointercancel', stopRepeat);
window.addEventListener('blur', stopRepeat);

// Mouse presses shouldn't leave focus on a remote key, or Enter/Space would
// re-trigger that key instead of acting as OK/Play.
remoteEl.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) e.preventDefault();
});

remoteEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn || btn.disabled) return;
  // detail === 0 means keyboard or assistive-tech activation; pointer presses were handled on pointerdown.
  if (btn.dataset.key && e.detail === 0) press(btn.dataset.key);
  if (btn.dataset.applink) {
    blink(false);
    const res = await api.sendAppLink(btn.dataset.applink);
    if (!res.ok) { blink(true); toast(res.error || 'The app could not be opened.'); }
  }
});

function flashKey(key) {
  const btn = remoteEl.querySelector('button[data-key="' + key + '"]');
  if (!btn) return;
  btn.classList.add('is-pressed');
  setTimeout(() => btn.classList.remove('is-pressed'), 130);
}

document.addEventListener('keydown', (e) => {
  if (state.status !== 'connected') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (pairDialog.open || scanDialog.open || document.getElementById('diagDialog').open) return;
  const t = e.target;
  if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
  // Enter/Space on a focused button should activate that button, as usual.
  if (t instanceof HTMLButtonElement && (e.key === 'Enter' || e.key === ' ')) return;

  const key = KEYBOARD[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!key) return;
  e.preventDefault();
  if (e.repeat && !REPEATABLE.has(key)) return;
  flashKey(key);
  press(key);
});

/* ---------- TV details ---------- */

const diagDialog = $('diagDialog');
const diagFacts = $('diagFacts');
const diagLog = $('diagLog');
const diagCopy = $('diagCopy');

let diagBusy = false;
async function refreshDiag() {
  if (!diagDialog.open || diagBusy) return;
  diagBusy = true;
  try {
    const d = await api.getDiagnostics();
    diagFacts.replaceChildren(...d.rows.flatMap(([label, value]) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      if (label === 'Warning') dd.className = 'warn';
      return [dt, dd];
    }));
    // Show the time of day only; the file on disk keeps full timestamps.
    const text = d.log.map((line) => line.replace(/^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\.\d+Z /, (m, t) => {
      const local = new Date(m.trim());
      return (isNaN(local) ? t : local.toLocaleTimeString([], { hour12: false })) + '  ';
    })).join('\n');
    if (text !== diagLog.textContent) {
      const atEnd = diagLog.scrollTop + diagLog.clientHeight >= diagLog.scrollHeight - 8;
      diagLog.textContent = text || 'Nothing has happened yet.';
      if (atEnd) diagLog.scrollTop = diagLog.scrollHeight;   // follow new lines unless the user scrolled up
    }
  } catch (err) {
    diagLog.textContent = 'The details could not be loaded.';
  }
  diagBusy = false;
}

$('detailsBtn').addEventListener('click', async () => {
  if (!diagDialog.open) diagDialog.showModal();
  await refreshDiag();
  diagLog.scrollTop = diagLog.scrollHeight;
});
api.on('diag:update', refreshDiag);

diagCopy.addEventListener('click', async () => {
  try {
    await api.copyDiagnostics();
    diagCopy.textContent = 'Copied';
  } catch (err) {
    diagCopy.textContent = 'Copy failed';
  }
  setTimeout(() => { diagCopy.textContent = 'Copy report'; }, 1600);
});
$('diagOpenLog').addEventListener('click', () => { api.openLog().catch(() => toast('The log file could not be opened.')); });
$('diagClose').addEventListener('click', () => diagDialog.close());

/* ---------- keypad + pin ---------- */

function setKeypad(open) {
  keypad.hidden = !open;
  keypadToggle.setAttribute('aria-expanded', String(open));
  try { localStorage.setItem('keypadOpen', open ? '1' : '0'); } catch (err) { /* not persisted */ }
}
keypadToggle.addEventListener('click', () => setKeypad(keypad.hidden));

function renderPin(on) {
  pinBtn.setAttribute('aria-pressed', String(on));
  pinBtn.title = on ? 'Stop keeping on top' : 'Keep on top';
}
pinBtn.addEventListener('click', async () => {
  const want = pinBtn.getAttribute('aria-pressed') !== 'true';
  try { renderPin(await api.setPinned(want)); } catch (err) { toast('Could not change the window setting.'); }
});

/* ---------- start ---------- */

(async () => {
  let open = false;
  try { open = localStorage.getItem('keypadOpen') === '1'; } catch (err) { /* default closed */ }
  setKeypad(open);
  render();

  let cfg = {};
  try { cfg = (await api.getConfig()) || {}; } catch (err) { /* first run */ }
  renderPin(!!cfg.pinned);
  if (cfg.host) {
    ipInput.value = cfg.host;
    // Reconnect to a TV we already know how to reach without asking for a code.
    if (cfg.paired || cfg.mode === 'vestel') connect(cfg.host, { silent: true });
  }
})();
