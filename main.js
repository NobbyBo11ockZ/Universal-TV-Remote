'use strict';

const { app, BrowserWindow, clipboard, ipcMain, Menu, safeStorage, screen, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const dns = require('dns').promises;
const { execFile } = require('child_process');
const Module = require('module');

// The remote library looks up this PC's make and model the moment it loads (by starting
// a system query in the background) and reports them to the TV. Neither is needed, so
// it is given a fixed name instead: quicker to start, and nothing about the PC is sent.
try {
  const file = require.resolve('systeminformation', { paths: [path.dirname(require.resolve('androidtv-remote'))] });
  const stub = new Module(file);
  stub.filename = file;
  stub.exports = { system: async () => ({ manufacturer: 'PC', model: 'TV Remote' }) };
  stub.loaded = true;
  require.cache[file] = stub;
} catch (e) { /* fall back to the library's own lookup */ }

const { AndroidRemote, RemoteKeyCode, RemoteDirection } = require('androidtv-remote');
// The library's own message decoder, used to read what the TV reports about itself.
const { remoteMessageManager } = require('androidtv-remote/dist/remote/RemoteMessageManager.js');

const ANDROID_PAIRING_PORT = 6467;
const ANDROID_REMOTE_PORT = 6466;
const VESTEL_PORT = 56789;
const MAX_LOG_BYTES = 1024 * 1024;

const BG_COLOR = '#0b0c0f';

let mainWindow = null;
let remote = null;          // AndroidRemote instance (android mode)
let vestelHost = null;      // host in vestel mode
let mode = null;            // 'android' | 'vestel'
let attempt = null;         // current connect attempt: { cancelled }
let scanJob = null;         // current network scan: { cancelled }
let configPath = null;
let configCache = null;     // parsed config.json, so it is read from disk once
let configWritten = null;   // last JSON written, to skip identical writes
let linkTimer = null;       // watches whether the TV is still reachable
let linkUp = null;
let linkTick = 0;

// One request at a time keeps held-key repeats in order on Vestel TVs.
const vestelAgent = new http.Agent({ keepAlive: false, maxSockets: 1 });

// Keys are Android key names so the renderer can use one vocabulary for both protocols.
const VESTEL_CODES = {
  KEYCODE_POWER: 1012,
  KEYCODE_INFO: 1018,
  KEYCODE_SETTINGS: 1067,
  KEYCODE_DPAD_UP: 1020,
  KEYCODE_DPAD_DOWN: 1019,
  KEYCODE_DPAD_LEFT: 1021,
  KEYCODE_DPAD_RIGHT: 1022,
  KEYCODE_DPAD_CENTER: 1053,
  KEYCODE_BACK: 1010,
  KEYCODE_HOME: 1046,
  KEYCODE_MENU: 1048,
  KEYCODE_VOLUME_UP: 1016,
  KEYCODE_VOLUME_DOWN: 1017,
  KEYCODE_VOLUME_MUTE: 1013,
  KEYCODE_CHANNEL_UP: 1032,
  KEYCODE_CHANNEL_DOWN: 1033,
  KEYCODE_TV_INPUT: 1056,
  KEYCODE_MEDIA_REWIND: 1027,
  KEYCODE_MEDIA_FAST_FORWARD: 1028,
  KEYCODE_MEDIA_PLAY: 1025,
  KEYCODE_MEDIA_PLAY_PAUSE: 1025,
  KEYCODE_MEDIA_PAUSE: 1049,
  KEYCODE_MEDIA_STOP: 1024,
  KEYCODE_0: 1000, KEYCODE_1: 1001, KEYCODE_2: 1002, KEYCODE_3: 1003,
  KEYCODE_4: 1004, KEYCODE_5: 1005, KEYCODE_6: 1006, KEYCODE_7: 1007,
  KEYCODE_8: 1008, KEYCODE_9: 1009,
  KEYCODE_PROG_RED: 1055, KEYCODE_PROG_GREEN: 1054,
  KEYCODE_PROG_YELLOW: 1050, KEYCODE_PROG_BLUE: 1052,
  KEYCODE_GUIDE: 1047
};

/* ---------- config ---------- */

function getConfigPath() {
  if (!configPath) configPath = path.join(app.getPath('userData'), 'config.json');
  return configPath;
}

function loadConfig() {
  if (configCache) return configCache;
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const cfg = JSON.parse(raw);
    configCache = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  } catch (e) {
    configCache = {};
  }
  return configCache;
}

function saveConfig(cfg) {
  configCache = cfg;
  const json = JSON.stringify(cfg, null, 2);
  if (json === configWritten) return;
  // Write-then-rename so a crash mid-write can't leave a truncated config.
  const file = getConfigPath();
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, json, { mode: 0o600 });
    fs.renameSync(tmp, file);
    configWritten = json;
  } catch (e) {
    log('saveConfig failed: ' + errText(e));
  }
}

function updateConfig(mutate) {
  const cfg = loadConfig();
  mutate(cfg);
  saveConfig(cfg);
}

function canEncrypt() {
  try { return safeStorage.isEncryptionAvailable(); } catch (e) { return false; }
}

// The pairing certificate includes a private key, so it is stored encrypted
// with the OS keychain (DPAPI on Windows) whenever that is available.
function writeCert(cfg, cert) {
  delete cfg.cert;
  delete cfg.certEnc;
  if (!cert || !cert.key || !cert.cert) return;
  if (canEncrypt()) {
    cfg.certEnc = safeStorage.encryptString(JSON.stringify(cert)).toString('base64');
  } else {
    cfg.cert = cert;
  }
}

function readCert(cfg) {
  try {
    if (cfg.certEnc && canEncrypt()) {
      const cert = JSON.parse(safeStorage.decryptString(Buffer.from(cfg.certEnc, 'base64')));
      if (cert && cert.key && cert.cert) return cert;
    }
  } catch (e) {
    log('stored pairing could not be decrypted; pairing again will be required');
  }
  if (cfg.cert && cfg.cert.key && cfg.cert.cert) return cfg.cert;
  return null;
}

function migrateConfig() {
  const cfg = loadConfig();
  if (cfg.cert && canEncrypt()) {
    writeCert(cfg, cfg.cert);
    saveConfig(cfg);
  }
}

// What the renderer is allowed to see: never the certificate itself.
function publicConfig() {
  const cfg = loadConfig();
  return {
    host: typeof cfg.host === 'string' ? cfg.host : '',
    mode: cfg.mode === 'android' || cfg.mode === 'vestel' ? cfg.mode : null,
    paired: !!readCert(cfg),
    pinned: !!cfg.pinned
  };
}

/* ---------- helpers ---------- */

function getLogPath() { return path.join(app.getPath('userData'), 'app.log'); }

const logRing = [];        // recent lines, shown in the TV details panel
let logBytes = 0;          // size of app.log, so it can be rotated without re-reading it

function trimLog() {
  try { logBytes = fs.statSync(getLogPath()).size; } catch (e) { logBytes = 0; }
}

// Every line goes to app.log and to the in-app activity log. When the file passes
// 1 MB it is moved to app.log.1 (replacing the previous one) and a new file starts.
function log(msg) {
  const line = new Date().toISOString() + ' ' + msg;
  logRing.push(line);
  if (logRing.length > 500) logRing.shift();
  try {
    if (logBytes > MAX_LOG_BYTES) {
      fs.renameSync(getLogPath(), getLogPath() + '.1');
      logBytes = 0;
    }
    fs.appendFileSync(getLogPath(), line + '\n');
    logBytes += Buffer.byteLength(line) + 1;
  } catch (e) { /* logging must never break the app */ }
  console.log(msg);
  notifyDiag();
}

// Text that came from the TV or the network: strip control characters and cap the length.
function clean(value, max) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max || 120);
}

function errText(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  if (err.error) return errText(err.error);
  if (err.code) return String(err.code);
  try { return JSON.stringify(err); } catch (e) { return String(err); }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function isIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

function normaliseHost(raw) {
  if (typeof raw !== 'string') return null;
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253) return null;
  if (isIPv4(host)) return host;
  // Something that looks like a dotted number but isn't a valid address is a typo, not a hostname.
  if (/^[\d.]+$/.test(host)) return null;
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) return host;
  return null;
}

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  return p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31);
}

function portOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs || 500);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

function sendVestel(host, code) {
  return new Promise((resolve, reject) => {
    const body = '<remote><key code=' + code + '/></remote>';
    const req = http.request({
      hostname: host,
      port: VESTEL_PORT,
      path: '/apps/SmartCenter',
      method: 'POST',
      agent: vestelAgent,
      timeout: 2500,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, server: res.headers.server || '' }));
    });
    req.on('timeout', () => req.destroy(new Error('The TV did not respond')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/* ---------- diagnostics: facts about the connected TV ---------- */

let facts = null;          // what is known about the TV in the current connection
let diagTimer = null;

// Other remote-control services worth knowing about on the same TV.
const PROBE_PORTS = [
  [ANDROID_REMOTE_PORT, 'Android TV remote'], [ANDROID_PAIRING_PORT, 'Android TV pairing'],
  [VESTEL_PORT, 'Vestel SmartCenter'], [8008, 'Google Cast'], [8009, 'Google Cast (secure)'],
  [8443, 'Google Cast setup'], [5555, 'ADB debugging'], [7000, 'AirPlay'], [8060, 'Roku'],
  [8001, 'Samsung Smart TV'], [8002, 'Samsung Smart TV (secure)'], [3000, 'LG webOS'],
  [3001, 'LG webOS (secure)'], [1925, 'Philips JointSpace'], [55000, 'Panasonic Viera'],
  [80, 'Web server']
];

// Tell an open details panel that there is something new, at most a few times a second.
function notifyDiag() {
  if (diagTimer) return;
  diagTimer = setTimeout(() => { diagTimer = null; send('diag:update'); }, 300);
}

function setFact(key, value) {
  if (!facts || value === undefined || value === null || value === '') return;
  facts[key] = value;
  notifyDiag();
}

// Called for every message the Android TV sends over the remote link.
function observeTvMessage(message) {
  if (!facts || facts.kind !== 'android') return;
  const m = message.toJSON();
  if (m.remotePingRequest) return;   // a keep-alive every few seconds; not worth logging
  log('[tv] ' + clean(JSON.stringify(m), 600));

  const info = m.remoteConfigure && m.remoteConfigure.deviceInfo;
  if (info) {
    setFact('model', info.model && clean(info.model));
    setFact('vendor', info.vendor && clean(info.vendor));
    setFact('androidVersion', info.unknown2 && clean(info.unknown2, 40));
    setFact('servicePackage', info.packageName && clean(info.packageName));
    setFact('serviceVersion', info.appVersion && clean(info.appVersion, 40));
    setFact('featureCode', m.remoteConfigure.code1);
  }
  if (m.remoteStart) setFact('powered', m.remoteStart.started ? 'On' : 'Off / standby');
  if (m.remoteSetVolumeLevel) {
    const v = m.remoteSetVolumeLevel;
    setFact('volume', (v.volumeLevel || 0) + ' of ' + (v.volumeMax || 0) + (v.volumeMuted ? ' (muted)' : ''));
    setFact('audioOutput', v.playerModel && clean(v.playerModel));
  }
  const appInfo = m.remoteImeKeyInject && m.remoteImeKeyInject.appInfo;
  if (appInfo) {
    setFact('currentApp', appInfo.appPackage && clean(appInfo.appPackage));
    setFact('currentAppLabel', appInfo.label && clean(appInfo.label));
  }
  if (m.remoteError) setFact('lastError', clean(JSON.stringify(m.remoteError), 200));
}

const parseTvMessage = remoteMessageManager.parse.bind(remoteMessageManager);
remoteMessageManager.parse = (buffer) => {
  const message = parseTvMessage(buffer);
  try { observeTvMessage(message); } catch (e) { /* diagnostics must never break the remote */ }
  return message;
};

// The library only understands incoming data when one network read holds exactly one
// message. TVs often send several messages back to back, which arrive joined together;
// the library then stops decoding for the rest of the connection (no volume, no current
// app, no keep-alive replies, until the TV drops the link). This splits the incoming
// stream back into single messages before the library sees it.
function frameIncoming(client) {
  if (!client || client.tvRemoteFramed) return;
  client.tvRemoteFramed = true;
  let pending = Buffer.alloc(0);
  const emit = client.emit;
  client.emit = function (event, data, ...rest) {
    if (event !== 'data' || !Buffer.isBuffer(data)) return emit.call(this, event, data, ...rest);
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    for (;;) {
      // Each message starts with its length as a protobuf varint.
      let size = 0;
      let header = 0;
      let complete = false;
      while (header < pending.length && header < 5) {
        const byte = pending[header];
        size += (byte & 0x7f) * Math.pow(2, 7 * header);
        header++;
        if (!(byte & 0x80)) { complete = true; break; }
      }
      if (!complete || pending.length < header + size) break;
      const frame = pending.subarray(0, header + size);
      pending = pending.subarray(header + size);
      if (header === 1) {
        emit.call(this, 'data', frame);
      } else {
        // 128 bytes or more: beyond what the library can read at all. Record it for
        // the details panel rather than letting it jam the connection.
        try { observeTvMessage(parseTvMessage(frame)); } catch (e) { log('[tv] unreadable large message (' + size + ' bytes)'); }
      }
    }
    if (pending.length > 1024 * 1024) pending = Buffer.alloc(0);   // not a TV talking; start over
    return true;
  };
}

const { RemoteManager } = require('androidtv-remote/dist/remote/RemoteManager.js');
const startRemoteManager = RemoteManager.prototype.start;
RemoteManager.prototype.start = function () {
  const started = startRemoteManager.call(this);   // creates this.client before returning
  try { frameIncoming(this.client); } catch (e) { /* leave the library as it was */ }
  return started;
};

// Details of the encrypted link to an Android TV, including the certificate the TV presents.
function recordTlsFacts(r) {
  try {
    const client = r.remoteManager && r.remoteManager.client;
    if (!client) return;
    const peer = client.getPeerCertificate();
    // 'ready' repeats after every reconnect; only record and log when something changed.
    if (peer && peer.fingerprint256 && facts && facts.certFingerprint === clean(peer.fingerprint256, 100)) return;
    const cipher = client.getCipher();
    setFact('tls', clean(client.getProtocol() + (cipher && cipher.name ? ', ' + cipher.name : '')));
    if (peer && peer.subject) {
      setFact('certName', peer.subject.CN && clean(peer.subject.CN));
      setFact('certValidTo', peer.valid_to && clean(peer.valid_to, 40));
      setFact('certFingerprint', peer.fingerprint256 && clean(peer.fingerprint256, 100));
      log('[tls] ' + facts.tls + '; TV certificate "' + (facts.certName || '?') + '" valid to ' + (facts.certValidTo || '?'));
    }
  } catch (e) {
    log('[tls] could not read link details: ' + errText(e));
  }
}

function httpGet(host, port, pathName) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: host, port, path: pathName, timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65536) req.destroy();   // a TV description is small; ignore anything huge
      });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function macAddress(ip) {
  return new Promise((resolve) => {
    // The PC already learned the TV's hardware address when it connected; read it from the ARP table.
    execFile('arp', ['-a', ip], { timeout: 2500, windowsHide: true }, (err, stdout) => {
      if (err) return resolve('');
      const line = String(stdout).split(/\r?\n/).find((l) => l.includes(ip) && /([0-9a-f]{2}[-:]){5}[0-9a-f]{2}/i.test(l));
      const m = line && /([0-9a-f]{2}[-:]){5}[0-9a-f]{2}/i.exec(line);
      resolve(m ? m[0].replace(/-/g, ':').toUpperCase() : '');
    });
  });
}

// Runs in the background after a connection is made. Everything here only reads
// from the TV the user chose to connect to, and nothing here can block the remote.
async function gatherFacts(mine) {
  const current = () => facts === mine;
  try {
    let ip = mine.host;
    if (!isIPv4(ip)) {
      try { ip = (await dns.lookup(mine.host, { family: 4 })).address; } catch (e) { ip = ''; }
      if (!current()) return;
      setFact('ip', ip);
      log('[net] ' + mine.host + ' resolves to ' + (ip || 'nothing'));
    }
    if (!ip) return;

    // Response time: best of three connections to the port the remote uses.
    const port = mine.kind === 'vestel' ? VESTEL_PORT : ANDROID_REMOTE_PORT;
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = process.hrtime.bigint();
      if (await portOpen(ip, port, 1000)) best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    if (!current()) return;
    if (best !== Infinity) {
      setFact('latency', (best < 10 ? best.toFixed(1) : Math.round(best)) + ' ms');
      log('[net] response time ' + facts.latency);
    }

    const open = [];
    await Promise.all(PROBE_PORTS.map(async ([p, label]) => { if (await portOpen(ip, p, 700)) open.push([p, label]); }));
    if (!current()) return;
    open.sort((a, b) => a[0] - b[0]);
    setFact('services', open.map(([p, label]) => label + ' (' + p + ')').join(', '));
    setFact('adbOpen', open.some(([p]) => p === 5555) ? 'yes' : '');
    log('[net] services found: ' + (facts.services || 'none'));

    const [name, mac] = await Promise.all([deviceName(ip), /^127\./.test(ip) ? '' : macAddress(ip)]);
    if (!current()) return;
    setFact('dnsName', name);
    setFact('mac', mac);
    log('[net] network name: ' + (name || 'not known to the router') + '; MAC address: ' + (mac || 'not found'));

    // TVs with Google Cast built in describe themselves on port 8008.
    if (open.some(([p]) => p === 8008)) {
      const desc = await httpGet(ip, 8008, '/ssdp/device-desc.xml');
      if (!current()) return;
      if (desc && desc.status === 200) {
        const tag = (t) => { const m = new RegExp('<' + t + '>([^<]*)</' + t + '>').exec(desc.body); return m ? clean(m[1]) : ''; };
        setFact('castName', tag('friendlyName'));
        setFact('castManufacturer', tag('manufacturer'));
        setFact('castModel', tag('modelName'));
        log('[cast] name "' + tag('friendlyName') + '", manufacturer "' + tag('manufacturer') + '", model "' + tag('modelName') + '"');
      } else {
        log('[cast] no device description (' + (desc ? 'HTTP ' + desc.status : 'no reply') + ')');
      }
      const eureka = await httpGet(ip, 8008, '/setup/eureka_info?params=name,build_info,device_info,version');
      if (!current()) return;
      if (eureka && eureka.status === 200) {
        try {
          const e = JSON.parse(eureka.body);
          const build = e.build_info || {};
          setFact('castName', e.name && clean(e.name));
          setFact('castBuild', (build.cast_build_revision || build.system_build_number) && clean(build.cast_build_revision || build.system_build_number, 60));
          log('[cast] setup info: ' + clean(eureka.body, 600));
        } catch (err) {
          log('[cast] setup info was not readable');
        }
      } else {
        log('[cast] setup info not available (' + (eureka ? 'HTTP ' + eureka.status : 'no reply') + ')');
      }
    }

    // Vestel-built TVs publish a description of themselves one port above SmartCenter:
    // brand, mainboard, software version and both network addresses.
    if (mine.kind === 'vestel') {
      const dd = await httpGet(ip, VESTEL_PORT + 1, '/dd.xml');
      if (!current()) return;
      if (dd && dd.status === 200) {
        const tag = (t) => { const m = new RegExp('<' + t + '\\s*>([^<]*)</' + t + '\\s*>').exec(dd.body); return m ? clean(m[1], 80) : ''; };
        setFact('brand', tag('name') || tag('friendlyName').replace(/_+$/, ''));
        setFact('vendor', tag('manufacturer'));
        setFact('model', tag('modelName'));
        setFact('platform', tag('tv_version'));
        setFact('softwareVersion', tag('software_version'));
        setFact('wifiMac', tag('wifi_mac').toUpperCase());
        setFact('ethMac', tag('eth_mac').toUpperCase());
        const inUse = tag('mac').toUpperCase() || (facts.mac || '');
        setFact('connectedBy', inUse && inUse === tag('wifi_mac').toUpperCase() ? 'Wi-Fi' : inUse && inUse === tag('eth_mac').toUpperCase() ? 'Network cable' : '');
        setFact('voice', tag('alexa_enabled') === '1' ? 'Alexa enabled' : '');
        log('[vestel] brand "' + (facts.brand || '?') + '", mainboard "' + (facts.model || '?') + '", platform "' + (facts.platform || '?') +
          '", software ' + (facts.softwareVersion || '?') + ', connected by ' + (facts.connectedBy || 'unknown'));
      } else {
        log('[vestel] no TV description on port ' + (VESTEL_PORT + 1) + ' (' + (dd ? 'HTTP ' + dd.status : 'no reply') + ')');
      }
    }
  } catch (e) {
    log('[diag] ' + errText(e));
  }
}

// The facts as label/value rows, in the order they are shown and copied.
function diagRows() {
  const rows = [];
  const add = (label, value) => { if (value !== undefined && value !== null && value !== '') rows.push([label, String(value)]); };
  add('App version', app.getVersion() + (app.isPackaged ? '' : ' (running from source)'));
  if (!facts) {
    add('Status', 'Not connected');
    return rows;
  }
  const f = facts;
  add('Status', !mode ? 'Connecting or pairing' : linkUp === false ? 'Connected, but the TV is not responding' : 'Connected');
  add('Address', f.host + (f.ip && f.ip !== f.host ? ' (' + f.ip + ')' : ''));
  add('Type', f.kind === 'vestel' ? 'Vestel SmartCenter' : 'Android TV / Google TV');
  add('Name', f.castName || f.dnsName);
  add('Brand', f.brand);
  add('Manufacturer', f.vendor || f.castManufacturer);
  add(f.kind === 'vestel' ? 'Mainboard' : 'Model', f.model || f.castModel);
  add('Platform', f.platform);
  add('Software version', f.softwareVersion);
  add('Connected by', f.connectedBy);
  add('Wi-Fi MAC', f.wifiMac);
  add('Network cable MAC', f.ethMac);
  add('Voice assistant', f.voice);
  add('Android version', f.androidVersion);
  add('Remote service', f.servicePackage ? f.servicePackage + (f.serviceVersion ? ' ' + f.serviceVersion : '') : '');
  add('Cast firmware', f.castBuild);
  add('MAC address', f.wifiMac || f.ethMac ? '' : f.mac);
  add('Response time', f.latency);
  add('Power', f.powered);
  add('Current app', f.currentApp ? f.currentApp + (f.currentAppLabel ? ' (' + f.currentAppLabel + ')' : '') : '');
  add('Volume', f.volume);
  add('Audio output', f.audioOutput);
  add('Encryption', f.tls);
  add('TV certificate', f.certName ? f.certName + (f.certValidTo ? ', valid to ' + f.certValidTo : '') : '');
  add('Certificate fingerprint', f.certFingerprint);
  add('Last reply', f.lastReply);
  add('Services found', f.services);
  add('Warning', f.adbOpen ? 'ADB debugging is switched on. Anyone on your network can control this TV; turn it off in Developer options unless you need it.' : '');
  add('Last TV error', f.lastError);
  add('Connected since', new Date(f.since).toLocaleString());
  return rows;
}

function diagReport() {
  const lines = ['TV Remote diagnostic report', new Date().toString(), ''];
  for (const [label, value] of diagRows()) lines.push(label + ': ' + value);
  lines.push('', 'Activity log (most recent last)', ...logRing.slice(-200));
  return lines.join('\r\n');
}

// Shut an AndroidRemote down for good.
function killRemote(r) {
  if (!r) return;
  try {
    // Destroying with an error makes the library treat the pairing as failed;
    // a clean close would be read as "paired" and it would carry on connecting.
    const pc = r.pairingManager && r.pairingManager.client;
    if (pc && !pc.destroyed) pc.destroy(new Error('cancelled'));
  } catch (e) { /* ignore */ }
  const rm = r.remoteManager;
  if (rm) {
    // The library reconnects one second after every close, including a deliberate
    // stop, so its restart has to be disabled or the connection comes back.
    rm.start = () => Promise.resolve(false);
    try { rm.stop(); } catch (e) { /* socket not created yet */ }
  }
}

// True when the Android TV link is actually able to carry a key press right now.
function androidLinkUp() {
  const client = remote && remote.remoteManager && remote.remoteManager.client;
  return !!client && !client.destroyed && !client.connecting && client.writable;
}

// While connected, tell the UI when the TV stops answering and when it comes back.
// Android TV: the library reconnects by itself, so just report its socket state.
// Vestel: there is no standing connection, so probe the port every few seconds.
function startLinkWatch() {
  stopLinkWatch();
  linkUp = true;
  linkTick = 0;
  linkTimer = setInterval(async () => {
    let up;
    if (mode === 'android') {
      up = androidLinkUp();
    } else if (mode === 'vestel' && vestelHost) {
      if (++linkTick % 3 !== 0) return;
      const host = vestelHost;
      up = await portOpen(host, VESTEL_PORT, 1200);
      if (vestelHost !== host) return;
    } else {
      return;
    }
    if (up !== linkUp) {
      linkUp = up;
      log('[link] the TV ' + (up ? 'is responding again' : 'stopped responding'));
      send('remote:link', up);
    }
  }, 2000);
}

function stopLinkWatch() {
  clearInterval(linkTimer);
  linkTimer = null;
  linkUp = null;
}

// Stop whatever is connected or connecting, including a pairing that is waiting for a code.
function teardown() {
  stopLinkWatch();
  if (facts) log('[connect] disconnected from ' + facts.host);
  facts = null;
  if (attempt) attempt.cancelled = true;
  attempt = null;
  const r = remote;
  remote = null;
  vestelHost = null;
  mode = null;
  killRemote(r);
}

/* ---------- window ---------- */

// Reopen where the window was last time, unless that spot is no longer on a screen
// (for example a monitor that has since been unplugged).
function windowBounds(cfg) {
  const primary = screen.getPrimaryDisplay().workAreaSize;
  const fallback = { width: 400, height: Math.min(860, primary.height) };
  const b = cfg.bounds;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return fallback;
  const area = screen.getDisplayMatching(b).workArea;
  const onScreen =
    b.x + b.width > area.x + 80 && b.x < area.x + area.width - 80 &&
    b.y >= area.y - 8 && b.y < area.y + area.height - 80;
  if (!onScreen) return fallback;
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.max(360, Math.min(Math.round(b.width), area.width)),
    height: Math.max(520, Math.min(Math.round(b.height), area.height))
  };
}

function createWindow() {
  const cfg = loadConfig();

  mainWindow = new BrowserWindow({
    ...windowBounds(cfg),
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    minWidth: 360,
    minHeight: 520,
    maximizable: false,
    fullscreenable: false,
    show: false,
    backgroundColor: BG_COLOR,
    alwaysOnTop: !!cfg.pinned,
    title: 'TV Remote',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: BG_COLOR, symbolColor: '#aeb4bf', height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  // The UI is a single local page: it never navigates and never opens windows.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', () => {
    const bounds = mainWindow.getNormalBounds();
    updateConfig((c) => { c.bounds = bounds; });
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    trimLog();
    migrateConfig();
    if (app.isPackaged && process.platform !== 'darwin') Menu.setApplicationMenu(null);
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  teardown();
  if (scanJob) scanJob.cancelled = true;
  if (process.platform !== 'darwin') app.quit();
});

/* ---------- IPC ---------- */

// Only the app's own window may call these handlers.
function handle(channel, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!mainWindow || e.sender !== mainWindow.webContents) throw new Error('forbidden');
    return fn(...args);
  });
}

handle('config:get', async () => publicConfig());

handle('window:setPinned', async (pinned) => {
  const on = !!pinned;
  if (mainWindow) mainWindow.setAlwaysOnTop(on);
  updateConfig((cfg) => { cfg.pinned = on; });
  return on;
});

handle('remote:connect', async (rawHost) => {
  const host = normaliseHost(rawHost);
  if (!host) return { ok: false, error: 'Enter a valid IP address, like 192.168.1.50.' };

  teardown();
  const mine = { cancelled: false };
  attempt = mine;
  const cancelled = { ok: false, cancelled: true };

  try {
    log('[connect] connecting to ' + host);

    // Prefer Vestel SmartCenter if its port answers
    const vestelOpen = await portOpen(host, VESTEL_PORT);
    log('[connect] Vestel SmartCenter port ' + VESTEL_PORT + ': ' + (vestelOpen ? 'open' : 'closed'));
    if (vestelOpen) {
      if (mine.cancelled) return cancelled;
      vestelHost = host;
      mode = 'vestel';
      facts = { host, kind: 'vestel', since: Date.now() };
      log('[connect] connected as a Vestel TV (no pairing needed)');
      gatherFacts(facts);
      updateConfig((cfg) => {
        cfg.host = host;
        cfg.mode = 'vestel';
        writeCert(cfg, null);
      });
      send('remote:ready', { mode: 'vestel', host });
      startLinkWatch();
      return { ok: true, mode: 'vestel' };
    }
    if (mine.cancelled) return cancelled;

    // Otherwise try Android TV if its port answers
    const androidOpen = (await portOpen(host, ANDROID_PAIRING_PORT)) || (await portOpen(host, ANDROID_REMOTE_PORT));
    log('[connect] Android TV remote ports ' + ANDROID_PAIRING_PORT + '/' + ANDROID_REMOTE_PORT + ': ' + (androidOpen ? 'open' : 'closed'));
    if (mine.cancelled) return cancelled;
    if (!androidOpen) {
      log('[connect] nothing at ' + host + ' answered as a supported TV');
      return { ok: false, error: 'No TV answered at ' + host + '. Check the address and that the TV is on.' };
    }

    const cfg = loadConfig();
    const savedCert = cfg.host === host ? readCert(cfg) : null;
    const myFacts = { host, kind: 'android', since: Date.now() };
    facts = myFacts;
    log('[connect] ' + (savedCert ? 'using the saved pairing' : 'no saved pairing for this TV, so it will ask for a code'));

    const r = new AndroidRemote(host, {
      pairing_port: ANDROID_PAIRING_PORT,
      remote_port: ANDROID_REMOTE_PORT,
      name: 'PC TV Remote',
      service_name: 'PC TV Remote',
      cert: savedCert || {}
    });
    remote = r;
    // Events from a replaced or cancelled connection must not reach the UI.
    const live = () => remote === r && !mine.cancelled;

    r.on('secret', () => {
      if (!live()) return;
      log('[pair] the TV is showing a pairing code');
      send('remote:secret');
    });
    r.on('ready', () => {
      if (!live()) return;
      mode = 'android';
      log('[connect] the TV accepted the connection and is ready for keys');
      recordTlsFacts(r);
      // 'ready' fires again after every automatic reconnect, so only store the
      // pairing when it is new: re-encrypting it each time would rewrite the file.
      updateConfig((c) => {
        const fresh = r.getCertificate();
        const stored = c.host === host ? readCert(c) : null;
        c.host = host;
        c.mode = 'android';
        if (!stored || stored.key !== fresh.key || stored.cert !== fresh.cert) writeCert(c, fresh);
      });
      send('remote:ready', { mode: 'android', host });
    });
    r.on('powered', (powered) => { if (live()) send('remote:powered', !!powered); });
    r.on('volume', (v) => {
      if (!live() || !v) return;
      send('remote:volume', { level: Number(v.level) || 0, maximum: Number(v.maximum) || 0, muted: !!v.muted });
    });
    r.on('current_app', (name) => { if (live()) send('remote:current_app', String(name || '')); });
    r.on('unpaired', () => {
      if (!live()) return;
      log('[pair] the TV rejected the saved pairing; it has been forgotten');
      updateConfig((c) => writeCert(c, null));
      teardown();
      send('remote:unpaired');
    });
    r.on('error', (err) => {
      if (!live()) return;
      log('[tv] error: ' + errText(err));
      send('remote:error', errText(err));
    });

    const started = await r.start();
    if (mine.cancelled) {
      killRemote(r);   // in case the library got further along while we were cancelling
      return cancelled;
    }
    if (!started) {
      log('[connect] ' + (savedCert ? 'the TV did not accept the connection' : 'pairing did not complete'));
      if (remote === r) teardown();
      return {
        ok: false,
        error: savedCert
          ? 'Could not connect to the TV. Check that it is on, then try again.'
          : 'Pairing did not complete. Connect again to get a new code.'
      };
    }
    if (r.remoteManager) {
      r.remoteManager.on('error', (err) => {
        if (!live()) return;
        log('[tv] error: ' + errText(err));
        send('remote:error', errText(err));
      });
    }
    mode = 'android';
    log('[connect] secure link to the Android TV is up');
    recordTlsFacts(r);
    gatherFacts(myFacts);
    startLinkWatch();
    return { ok: true, mode: 'android' };
  } catch (err) {
    log('connect error: ' + errText(err));
    if (mine.cancelled) return cancelled;
    if (attempt === mine) teardown();
    return { ok: false, error: errText(err) };
  }
});

handle('remote:disconnect', async () => {
  teardown();
  send('remote:disconnected');
  return true;
});

handle('remote:sendCode', async (code) => {
  if (!remote) return { ok: false, error: 'Not connected' };
  if (typeof code !== 'string' || !/^[0-9a-fA-F]{6}$/.test(code)) {
    return { ok: false, error: 'The code is 6 characters, using 0-9 and A-F.' };
  }
  try {
    const accepted = remote.sendCode(code.toUpperCase());
    return accepted === false
      ? { ok: false, error: 'That code does not match the one on the TV.' }
      : { ok: true };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
});

handle('remote:sendKey', async (key) => {
  if (typeof key !== 'string') return { ok: false, error: 'Unknown key' };

  if (mode === 'vestel') {
    if (!vestelHost) return { ok: false, error: 'Not connected' };
    if (!Object.prototype.hasOwnProperty.call(VESTEL_CODES, key)) {
      return { ok: false, error: 'This key is not available on this TV' };
    }
    const t0 = Date.now();
    try {
      const reply = await sendVestel(vestelHost, VESTEL_CODES[key]);
      const text = 'HTTP ' + reply.status + (reply.server ? ' from ' + clean(reply.server, 60) : '');
      setFact('lastReply', text);
      log('[key] ' + key + ' (code ' + VESTEL_CODES[key] + ') -> ' + text + ' in ' + (Date.now() - t0) + ' ms');
      return { ok: true };
    } catch (err) {
      log('[key] ' + key + ' (code ' + VESTEL_CODES[key] + ') failed: ' + errText(err));
      const offline = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN'];
      return {
        ok: false,
        error: err && offline.includes(err.code) ? 'The TV is not responding. It may be off.' : errText(err)
      };
    }
  }

  if (mode !== 'android' || !remote) return { ok: false, error: 'Not connected' };
  // Only named keys from the protocol's own table are sent, never raw values.
  if (!Object.prototype.hasOwnProperty.call(RemoteKeyCode, key) || typeof RemoteKeyCode[key] !== 'number') {
    return { ok: false, error: 'This key is not available on this TV' };
  }
  if (!androidLinkUp()) {
    log('[key] ' + key + ' not sent: the link to the TV is down');
    return { ok: false, error: 'The TV is not responding. It may be off or reconnecting.' };
  }
  try {
    remote.sendKey(RemoteKeyCode[key], RemoteDirection.SHORT);
    log('[key] ' + key + ' (code ' + RemoteKeyCode[key] + ') sent');
    return { ok: true };
  } catch (err) {
    log('[key] ' + key + ' failed: ' + errText(err));
    return { ok: false, error: errText(err) };
  }
});

handle('remote:sendAppLink', async (link) => {
  if (mode === 'vestel') return { ok: false, error: 'Opening apps is not supported on this TV' };
  if (mode !== 'android' || !remote) return { ok: false, error: 'Not connected' };
  let url;
  try { url = new URL(String(link)); } catch (e) { url = null; }
  // Web links, plus the one app scheme the remote uses (Netflix documents "netflix://").
  if (!url || !['https:', 'netflix:'].includes(url.protocol) || String(link).length > 512) {
    return { ok: false, error: 'Invalid app link' };
  }
  if (!androidLinkUp()) return { ok: false, error: 'The TV is not responding. It may be off or reconnecting.' };
  try {
    remote.sendAppLink(String(link));
    log('[app] asked the TV to open ' + String(link));
    return { ok: true };
  } catch (err) {
    log('[app] could not open ' + String(link) + ': ' + errText(err));
    return { ok: false, error: errText(err) };
  }
});

handle('diag:get', async () => ({ rows: diagRows(), log: logRing.slice(-200) }));

handle('diag:copy', async () => {
  clipboard.writeText(diagReport());
  return true;
});

handle('diag:openLog', async () => {
  shell.showItemInFolder(getLogPath());
  return true;
});

/* ---------- network scan ---------- */

function localPrefixes() {
  const prefixes = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const iface of nets[name] || []) {
      const v4 = iface.family === 'IPv4' || iface.family === 4;
      // Only home/office ranges: never sweep a public or VPN-routed network.
      if (!v4 || iface.internal || !isPrivateIPv4(iface.address)) continue;
      const prefix = iface.address.split('.').slice(0, 3).join('.');
      if (!prefixes.includes(prefix)) prefixes.push(prefix);
    }
  }
  return prefixes.slice(0, 4);
}

// Ask the router what it calls a device ("living-room-tv"), giving up quickly if it doesn't know.
async function deviceName(ip) {
  try {
    const names = await Promise.race([
      dns.reverse(ip),
      new Promise((resolve) => setTimeout(() => resolve([]), 700))
    ]);
    const name = names && names[0] ? String(names[0]).split('.')[0] : '';
    return /^[\w-]{1,60}$/.test(name) ? name : '';
  } catch (e) {
    return '';
  }
}

function scanResults(found, names) {
  return Array.from(found.entries())
    .map(([ip, ports]) => ({
      ip,
      type: ports.has(VESTEL_PORT) ? 'vestel' : 'android',
      name: (names && names.get(ip)) || ''
    }))
    .sort((a, b) => {
      const pa = a.ip.split('.').map(Number);
      const pb = b.ip.split('.').map(Number);
      for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
      return 0;
    });
}

handle('net:scan', async () => {
  if (scanJob) return { ok: false, error: 'A scan is already running.', results: [] };

  const prefixes = localPrefixes();
  if (prefixes.length === 0) {
    return { ok: false, error: 'This PC is not connected to a local network.', results: [] };
  }

  const job = { cancelled: false };
  scanJob = job;

  const ports = [ANDROID_REMOTE_PORT, ANDROID_PAIRING_PORT, VESTEL_PORT];
  const queue = [];
  for (const prefix of prefixes) {
    for (let i = 1; i <= 254; i++) {
      for (const port of ports) queue.push({ ip: prefix + '.' + i, port });
    }
  }

  const found = new Map(); // ip -> Set of open ports
  let next = 0;
  let done = 0;
  let lastReported = 0;
  const report = () => {
    lastReported = done;
    send('net:scanProgress', { found: scanResults(found), scanned: done, total: queue.length });
  };

  async function worker() {
    while (!job.cancelled && next < queue.length) {
      const { ip, port } = queue[next++];
      const open = await portOpen(ip, port, 500);
      done++;
      if (job.cancelled) return;
      if (open) {
        if (!found.has(ip)) found.set(ip, new Set());
        found.get(ip).add(port);
        report();
      } else if (done - lastReported >= 32) {
        report();
      }
    }
  }

  try {
    const workers = [];
    for (let w = 0; w < 128; w++) workers.push(worker());
    await Promise.all(workers);
  } finally {
    if (scanJob === job) scanJob = null;
  }

  const names = new Map();
  if (!job.cancelled) {
    await Promise.all(Array.from(found.keys()).map(async (ip) => names.set(ip, await deviceName(ip))));
  }

  return {
    ok: true,
    cancelled: job.cancelled,
    results: scanResults(found, names),
    subnets: prefixes.map((p) => p + '.0/24')
  };
});

handle('net:scanCancel', async () => {
  if (scanJob) scanJob.cancelled = true;
  return true;
});
