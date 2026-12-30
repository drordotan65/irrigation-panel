'use strict';

/*
 * Irrigation valve panel.
 *
 * Talks to the controller exactly like the firmware expects (src/Mqtt/Mqtt.cpp):
 *   command: <device>/valves/set/tapNN     (two digits)  payload: ON | OFF | 1..30 (minutes)
 *   status:  <device>/valves/status/tapN   (no padding)  payload: ON | OFF
 *   The state right after connecting comes from <device>/state (pages.js).
 */

const SETTINGS_KEY = 'irrigation-panel.settings.v1';
const TIMERS_KEY = 'irrigation-panel.timers.v1';
const MIN_MINUTES = 1;  // firmware accepts 1..30
const MAX_MINUTES = 30;
const LAST_MINUTES_KEY = 'irrigation-panel.lastMinutes.v1';
const PENDING_TIMEOUT_MS = 20000;

const DEFAULTS = {
  device: '',
  taps: 8,
  names: [],
  url: '',
  user: '',
  pass: '',
  remember: true,
  demo: false,
};

// ---------- state ----------

let setupApplied = false;   // set by applySetupLink() during loadSettings()
let settings = loadSettings();
let client = null;          // real mqtt.js client or demo client
let taps = [];              // [{ n, state: 'unknown'|'on'|'off', pending: null|{want, timer}, until: ms|null }]
let tickTimer = null;

// ---------- settings ----------

function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const s = { ...DEFAULTS, ...raw };
    // allow ?device=... in the link (e.g. from a QR code on the controller)
    const params = new URLSearchParams(location.search);
    if (params.get('device')) s.device = params.get('device').trim();
    applySetupLink(s);
    return s;
  } catch {
    return { ...DEFAULTS };
  }
}

function isSetupHash() { return /^#.*\b(url|pass)=/.test(location.hash); }

// Setup link from scripts/add-controller.sh:
//   ...?device=<id>#url=<wss url>&user=<app user>&pass=<password>
// Everything after # stays in the browser (never sent to the web server).
// Saved once, then removed from the address bar and from history.
function applySetupLink(s) {
  if (!isSetupHash()) return;
  const p = new URLSearchParams(location.hash.slice(1));
  for (const k of ['device', 'url', 'user', 'pass']) {
    if (p.has(k)) s[k] = p.get(k).trim();
  }
  s.demo = false;
  s.remember = true;
  saveSettings(s);
  history.replaceState(null, '', location.pathname + (s.device ? '?device=' + encodeURIComponent(s.device) : ''));
  setupApplied = true;
}

function saveSettings(s) {
  const toStore = { ...s };
  if (!s.remember) toStore.pass = '';
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(toStore));
}

function loadTimers() {
  try { return JSON.parse(localStorage.getItem(TIMERS_KEY) || '{}'); } catch { return {}; }
}

function saveTimers() {
  const all = loadTimers();
  all[settings.device] = Object.fromEntries(taps.filter(t => t.until).map(t => [t.n, t.until]));
  localStorage.setItem(TIMERS_KEY, JSON.stringify(all));
}

// ---------- topics ----------

const pad2 = n => String(n).padStart(2, '0');
const setTopic = n => `${settings.device}/valves/set/tap${pad2(n)}`;
const statusFilter = () => `${settings.device}/valves/status/+`;

function tapFromStatusTopic(topic) {
  const prefix = `${settings.device}/valves/status/tap`;
  if (!topic.startsWith(prefix)) return null;
  const n = parseInt(topic.slice(prefix.length), 10);
  return Number.isFinite(n) ? n : null;
}

// ---------- UI helpers ----------

const $ = sel => document.querySelector(sel);

function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3000);
}

function setConn(state, text) {
  $('#conn').dataset.state = state;
  $('#connText').textContent = text;
  renderAll();
}

function isConnected() {
  return $('#conn').dataset.state === 'on' || $('#conn').dataset.state === 'demo';
}

function tapName(n) {
  const name = (settings.names[n - 1] || '').trim() || Pages.controllerTapName(n);
  return name ? `${n}. ${name}` : `ברז ${n}`;
}

function fmtRemaining(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

// ---------- rendering ----------

function buildTaps() {
  const saved = (loadTimers()[settings.device]) || {};
  const count = settings.device ? settings.taps : 0;
  taps = Array.from({ length: count }, (_, i) => ({
    n: i + 1,
    state: 'unknown',
    pending: null,
    until: saved[i + 1] && saved[i + 1] > Date.now() ? saved[i + 1] : null,
  }));

  const host = $('#taps');
  host.innerHTML = '';
  const tpl = $('#tapTemplate');
  for (const t of taps) {
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.dataset.n = t.n;
    el.querySelector('.tap-name').textContent = tapName(t.n);
    el.querySelector('.open-btn').addEventListener('click', () => askOpen(t.n));
    el.querySelector('.close-btn').addEventListener('click', () => sendCommand(t.n, 'OFF'));
    el.querySelector('.tap-more').addEventListener('click', () => openTapDialog(t.n));
    host.appendChild(el);
  }
  renderAll();
}

function tag(text, kind) {
  const el = document.createElement('span');
  el.className = 'tag ' + kind;
  el.textContent = text;
  return el;
}

function renderTapNames() {
  for (const t of taps) {
    const el = document.querySelector(`.tap[data-n="${t.n}"] .tap-name`);
    if (el) el.textContent = tapName(t.n);
  }
}

function renderTap(t) {
  const el = document.querySelector(`.tap[data-n="${t.n}"]`);
  if (!el) return;
  el.dataset.state = t.state;
  el.classList.toggle('pending', !!t.pending);

  let text;
  if (t.pending) {
    text = t.pending.want === 'OFF' ? 'שולח סגירה…' : 'שולח פתיחה…';
  } else if (t.state === 'on') {
    text = t.until ? `פתוח · נסגר בעוד ${fmtRemaining(t.until - Date.now())}` : 'פתוח';
  } else if (t.state === 'off') {
    text = 'סגור';
  } else {
    text = 'מצב לא ידוע';
  }
  el.querySelector('.tap-state').textContent = text;

  // paused / shortened, for controllers that report it
  const info = Pages.tapInfo(t.n);
  el.querySelector('.tap-more').hidden = !info;
  const tags = el.querySelector('.tap-tags');
  tags.innerHTML = '';
  if (info && info.off) tags.append(tag('מושהה', 'off'));
  if (info && info.cut) tags.append(tag(`מקוצר ב־${info.cut}%`, 'cut'));
  tags.hidden = !tags.children.length;

  const online = isConnected();
  el.querySelector('.open-btn').disabled = !online || !!t.pending;
  el.querySelector('.close-btn').disabled = !online || !!t.pending;
}

function renderAll() {
  const configured = (!!settings.device && !!settings.url) || settings.demo;
  $('#empty').hidden = configured;
  $('#toolbar').hidden = !configured;
  $('#statusNote').hidden = !configured || !taps.some(t => t.state === 'unknown');
  $('#closeAllBtn').disabled = !isConnected();
  if (settings.demo) $('#deviceLabel').textContent = 'מצב הדגמה';
  else Pages.renderName();
  $('#pages').hidden = !configured;
  $('#tabbar').hidden = !configured;
  taps.forEach(renderTap);
  Pages.renderConn();
}

// ---------- commands ----------

function sendCommand(n, payload) {
  if (!client || !isConnected()) {
    toast('אין חיבור לברוקר', true);
    return;
  }
  const t = taps[n - 1];
  const want = payload === 'OFF' ? 'OFF' : 'ON';
  client.publish(setTopic(n), String(payload), { qos: 1 }, err => {
    if (err) toast(`שליחה לברז ${n} נכשלה: ${err.message || err}`, true);
  });

  if (t.pending) clearTimeout(t.pending.timer);
  t.pending = {
    want,
    minutes: /^\d+$/.test(String(payload)) ? Number(payload) : 0,
    timer: setTimeout(() => {
      t.pending = null;
      renderTap(t);
      toast(`הבקר לא אישר את הפקודה לברז ${n}. בדוק שהוא מחובר.`, true);
    }, PENDING_TIMEOUT_MS),
  };
  renderTap(t);
}

function onStatus(n, payload) {
  const t = taps[n - 1];
  if (!t) return;
  const value = payload.trim().toUpperCase();
  if (value !== 'ON' && value !== 'OFF') return;

  const wasPending = t.pending;
  if (wasPending) {
    clearTimeout(wasPending.timer);
    t.pending = null;
  }
  t.state = value === 'ON' ? 'on' : 'off';

  if (t.state === 'off') {
    t.until = null;
  } else if (wasPending && wasPending.want === 'ON') {
    // we know the duration only when we were the one who opened it
    t.until = wasPending.minutes ? Date.now() + wasPending.minutes * 60000 : null;
  }
  saveTimers();
  renderAll();
}

// The tap states inside <device>/state: one digit per tap, zeros at the end left out.
// A tap we are waiting for changes only when the controller did what was asked.
function applyOpenTaps(open) {
  for (const t of taps) {
    const value = open[t.n - 1] === '1' ? 'ON' : 'OFF';
    if (t.pending ? t.pending.want !== value : t.state === (value === 'ON' ? 'on' : 'off')) continue;
    onStatus(t.n, value);
  }
}

// The controller is offline: what we last heard may not be true any more.
function forgetTapStates() {
  for (const t of taps) if (!t.pending) t.state = 'unknown';
  renderAll();
}

// ---------- tap dialog (pause, shorten) ----------

let dialogTap = null;

function openTapDialog(n) {
  const info = Pages.tapInfo(n);
  if (!info) return;
  dialogTap = n;
  const isOpen = taps[n - 1].state === 'on';
  $('#tapDlgTitle').textContent = tapName(n);
  $('#tapDlgState').textContent =
    (info.off ? 'הברז מושהה: התוכניות לא יפעילו אותו.' : 'הברז פעיל: התוכניות מפעילות אותו.') +
    (isOpen ? ' כדי לשנות זאת, סגור קודם את הברז.' : ' פתיחה ידנית אפשרית תמיד.');
  const btn = $('#tapDlgPause');
  btn.textContent = info.off ? 'אפשר את הברז' : 'השהה את הברז';
  btn.value = info.off ? 'enable' : 'pause';
  btn.disabled = isOpen || !isConnected();
  $('#cutRange').value = String(info.cut);
  $('#cutRange').dispatchEvent(new Event('input'));
  $('#cutSave').disabled = !isConnected();
  $('#tapDialog').returnValue = '';
  $('#tapDialog').showModal();
}

function setupTapDialog() {
  const range = $('#cutRange');
  range.addEventListener('input', () => {
    $('#cutValue').textContent = `${range.value}%`;
    range.style.setProperty('--fill', `${(range.value / 90) * 100}%`);
  });
  $('#tapDlgPause').addEventListener('click', e => $('#tapDialog').close(e.currentTarget.value));
  $('#tapDialog').addEventListener('close', () => {
    const v = $('#tapDialog').returnValue;
    const n = dialogTap;
    dialogTap = null;
    if (!n) return;
    if (v === 'pause' || v === 'enable') {
      Pages.command(`${v}:${pad2(n)}`, `${v === 'pause' ? 'השהיית' : 'אפשור'} ${tapName(n)}`);
    } else if (v === 'cut') {
      const info = Pages.tapInfo(n);
      if (info && info.cut === Number(range.value)) return;
      Pages.command(`cut:${pad2(n)}:${range.value}`, `הפחתה של ${range.value}% ב${tapName(n)}`);
    }
  });
}

// ---------- open dialog ----------

let openingTap = null;

function setupOpenDialog() {
  const range = $('#durRange');
  range.min = String(MIN_MINUTES);
  range.max = String(MAX_MINUTES);
  range.addEventListener('input', () => setDuration(range.value));
  $('#openDialog').addEventListener('close', () => {
    const v = $('#openDialog').returnValue;
    const n = openingTap;
    openingTap = null;
    if (!n || !v || v === 'cancel') return;
    if (v !== 'unlimited') localStorage.setItem(LAST_MINUTES_KEY, v);
    sendCommand(n, v === 'unlimited' ? 'ON' : v);
  });
}

function setDuration(value) {
  const m = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, parseInt(value, 10) || 10));
  const range = $('#durRange');
  range.value = String(m);
  range.style.setProperty('--fill', `${((m - MIN_MINUTES) / (MAX_MINUTES - MIN_MINUTES)) * 100}%`);
  $('#durValue').textContent = `${m} דק׳`;
  $('#durOpen').value = String(m);
  $('#durOpen').textContent = `פתח ל־${m} דק׳`;
}

function askOpen(n) {
  openingTap = n;
  setDuration(localStorage.getItem(LAST_MINUTES_KEY) || 10);
  $('#openTitle').textContent = `פתיחת ${tapName(n)}`;
  $('#openDialog').querySelector('details').open = false;
  $('#openDialog').returnValue = '';
  $('#openDialog').showModal();
}

// ---------- settings dialog ----------

function openSettings() {
  const f = $('#settingsForm');
  f.device.value = settings.device;
  f.taps.value = settings.taps;
  f.names.value = settings.names.join('\n');
  f.url.value = settings.url;
  f.user.value = settings.user;
  f.pass.value = settings.pass;
  f.remember.checked = settings.remember;
  f.demo.checked = settings.demo;
  syncDemoFields();
  $('#settingsDialog').returnValue = '';
  $('#settingsDialog').showModal();
}

function syncDemoFields() {
  const f = $('#settingsForm');
  const demo = f.demo.checked;
  for (const name of ['device', 'url']) f[name].required = !demo;
}

function setupSettingsDialog() {
  $('#settingsForm').demo.addEventListener('change', syncDemoFields);
  $('#settingsDialog').addEventListener('close', () => {
    if ($('#settingsDialog').returnValue !== 'save') return;
    const f = $('#settingsForm');
    settings = {
      device: f.device.value.trim().replace(/\/+$/, ''),
      taps: Math.min(40, Math.max(1, parseInt(f.taps.value, 10) || 8)),
      names: f.names.value.split('\n').map(s => s.trim()),
      url: f.url.value.trim(),
      user: f.user.value.trim(),
      pass: f.pass.value,
      remember: f.remember.checked,
      demo: f.demo.checked,
    };
    saveSettings(settings);
    start();
  });
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#emptySettingsBtn').addEventListener('click', openSettings);
}

// ---------- connection ----------

function disconnect() {
  if (client) {
    try { client.end(true); } catch { /* ignore */ }
    client = null;
  }
}

function start() {
  disconnect();
  if (settings.demo && !settings.device) settings.device = 'demo';
  buildTaps();
  Pages.onStart();

  if (settings.demo) {
    client = createDemoClient(settings.taps);
    client.on('message', handleMessage);
    setConn('demo', 'הדגמה');
    return;
  }

  if (!settings.device || !settings.url) {
    setConn('off', 'לא מחובר');
    return;
  }
  if (typeof mqtt === 'undefined') {
    setConn('error', 'שגיאה');
    toast('ספריית MQTT לא נטענה', true);
    return;
  }

  setConn('connecting', 'מתחבר…');
  const c = mqtt.connect(settings.url, {
    username: settings.user || undefined,
    password: settings.pass || undefined,
    clientId: 'panel-' + Math.random().toString(16).slice(2, 10),
    protocolVersion: 4,
    clean: true,
    keepalive: 30,
    reconnectPeriod: 4000,
    connectTimeout: 10000,
  });
  client = c;

  // Count attempts that close before the broker ever answers: that means the
  // address does not accept MQTT over WebSocket at all (wrong URL, or not enabled).
  let failedAttempts = 0;
  let everConnected = false;

  c.on('connect', () => {
    if (client !== c) return;
    everConnected = true;
    failedAttempts = 0;
    Pages.onConnect(); // the broker sends online/state again
    setConn('on', 'מחובר');
    c.subscribe([statusFilter(), ...Pages.subscriptions(settings.device)], { qos: 0 }, err => {
      if (err) toast('ההרשמה לנושאים נכשלה: ' + err.message, true);
    });
    // history from the server's recorder, if it runs; no error if it doesn't
    c.subscribe(Pages.historyTopic(settings.device), { qos: 1 }, () => {});
  });
  c.on('reconnect', () => {
    // keep the "no connection" message once we know the address is wrong
    if (client === c && (everConnected || failedAttempts < 2)) setConn('connecting', 'מתחבר…');
  });
  c.on('offline', () => client === c && setConn('off', 'לא מחובר'));
  c.on('close', () => {
    if (client !== c) return;
    if ($('#conn').dataset.state === 'on') setConn('off', 'לא מחובר');
    if (!everConnected && ++failedAttempts === 2) {
      setConn('error', 'אין חיבור');
      toast(navigator.onLine === false
        ? 'אין חיבור לאינטרנט.'
        : 'לא מצליח להגיע לשרת. בדוק את הכתובת בהגדרות. אם הכתובת חדשה, ייתכן שה־DNS עוד לא התעדכן (עד שעה).', true);
    }
  });
  c.on('error', err => {
    if (client !== c) return;
    setConn('error', 'שגיאה');
    const msg = String(err && err.message || err);
    if (/auth|not authorized|bad user/i.test(msg)) {
      toast('הברוקר דחה את שם המשתמש או הסיסמה', true);
    } else {
      toast('שגיאת חיבור: ' + msg, true);
    }
  });
  c.on('message', handleMessage);
}

function handleMessage(topic, message) {
  const text = message.toString();
  const n = tapFromStatusTopic(topic);
  if (n) onStatus(n, text);
  else Pages.onMessage(topic, text);
}

// ---------- demo controller (no broker) ----------

function createDemoClient(count) {
  const listeners = [];
  const timers = {};
  const openedAt = {};
  const d = settings.device;
  const send = (topic, v) =>
    setTimeout(() => listeners.forEach(fn => fn(topic, v)), 400 + Math.random() * 500);
  const emit = (n, v) => {
    send(`${d}/valves/status/tap${n}`, v);
    if (v === 'ON') openedAt[n] = Date.now();
    if (v === 'OFF' && openedAt[n]) {
      // like the firmware: report the liters of the run when the tap closes
      const minutes = (Date.now() - openedAt[n]) / 60000;
      send(`${d}/sensors/flow/tap${n}`, String(Math.max(1, Math.round(minutes * 8 + Math.random() * 3))));
      delete openedAt[n];
    }
  };
  // pretend the controller reports a known state shortly after connecting
  setTimeout(() => { for (let n = 1; n <= count; n++) emit(n, 'OFF'); }, 300);
  // a moisture reading now and then
  const moist = { 1: 1450, 2: 1700, 3: 1950 };
  timers.moist = setInterval(() => {
    const id = 1 + Math.floor(Math.random() * 3);
    moist[id] = Math.round(Math.min(2300, Math.max(700, moist[id] + (Math.random() - 0.5) * 60)));
    send(`${d}/sensors/moisture${id}`, String(moist[id]));
  }, 8000);
  const replies = { sendip: '192.168.1.50', getpublicip: '203.0.113.7' };
  // the programs stored in the controller (like Mqtt.cpp jobs_mqtt_*)
  const jobs = {};
  for (let day = 1; day <= 7; day++) jobs[day] = { t: [], c: [], l: [] };
  for (const day of [1, 3, 5]) jobs[day].t = [[1, 300, 315, 0], [2, 316, 336, 0], [3, 337, 347, 0]];
  jobs[2].l = [[4, 1080, 40, 40, 0]];
  jobs[6].c = [[2, 720, 840, 6, 30]];
  const jobsSend = day => send(`${d}/jobs/${day}`, JSON.stringify(jobs[day]));
  const jobsAll = () => { for (let day = 1; day <= 7; day++) jobsSend(day); };
  setTimeout(jobsAll, 600);
  // the state of the controller and the commands that change it (like app_panel.cpp)
  const st = { off: {}, cut: { 2: 30 }, one: 1 };
  const stateSend = () => {
    let open = '', off = '', cut = '';
    for (let n = 1; n <= count; n++) {
      open += openedAt[n] ? '1' : '0';
      off += st.off[n] ? '1' : '0';
      cut += pad2(st.cut[n] || 0);
    }
    send(`${d}/state`, JSON.stringify({ v: 1, n: count, fw: 'DEMO', net: 'wifi', one: st.one,
      open: open.replace(/0+$/, ''), off: off.replace(/0+$/, ''), cut: cut.replace(/(00)+$/, ''), rssi: -58, bat: 12.9 }));
  };
  setTimeout(() => {
    send(`${d}/online/wifi`, '1');
    send(`${d}/names`, JSON.stringify(['דשא', 'גדר חיה', 'TAP3']));
    stateSend();
  }, 200);
  // the soil EC module (like Ec/ec.cpp)
  const ecSend = id => send(`${d}/sensors/ec${id}`, JSON.stringify({ v: 1, ok: 1, st: id === 1 ? 2 : 0,
    t: Math.floor(Date.now() / 1000) - new Date().getTimezoneOffset() * 60,
    ec: Math.round((id === 1 ? 2050 : 1240) + Math.random() * 40), c: 224, m: 275 + id * 10 }));
  setTimeout(() => {
    send(`${d}/ec`, JSON.stringify({ v: 1, on: 1, s: [['עגבניות', 600, 1900], ['', 0, 0], ['', 0, 0], ['', 0, 0], ['', 0, 0]] }));
    ecSend(1); ecSend(2);
  }, 600);
  timers.ec = setInterval(() => ecSend(1 + Math.floor(Math.random() * 2)), 30000);
  // the OpenWeather module (like weather_panel.cpp)
  const weatherSend = () => {
    const local = Math.floor(Date.now() / 1000) - new Date().getTimezoneOffset() * 60;
    const day = Math.floor(local / 86400);
    send(`${d}/weather`, JSON.stringify({
      v: 1, on: 1, cfg: 1, dec: 1, need: 2, now: [local - 1500, 17.4, 16.8, 71, 3.6, 802], city: 'Haifa', desc: 'scattered clouds',
      ftime: local - 5400, fok: 1, cut: [1, 50, 50, 6, 1], h24: [1.9, 3.1],
      days: [[day, 13, 18, 1.1, 0, 0], [day + 1, 11, 16, 1.2, 6.4, 85], [day + 2, 10, 15, 1.0, 12.8, 100], [day + 3, 11, 17, 1.7, 0.6, 30], [day + 4, 12, 19, 2.2, 0, 0]],
      sen: [[1, 1, 1, 19.4, 13, 1, 1], [2, 2, 0, 0, 1, 1, 1], [3, 3, 1, 21.2, 6, 0, 1]],
      skip: [[local - 93600, 1, 1, 1512, 1540, 1620, 24], [local - 7200, 1, 1, 1498, 1521, 1620, 48]],
    }));
  };
  setTimeout(weatherSend, 700);
  const panelCommand = cmd => {
    const reply = t => send(`${d}/alert/`, t);
    let m;
    if ((m = cmd.match(/^(pause|enable):(\d+)$/))) {
      const n = +m[2];
      if (openedAt[n]) return reply(`ברז ${n} פתוח עכשיו. סגור אותו ונסה שוב`);
      st.off[n] = m[1] === 'pause';
      reply(m[1] === 'pause' ? `ברז ${n} הושהה, התוכניות לא יפעילו אותו` : `ברז ${n} אופשר, התוכניות יפעילו אותו`);
    } else if ((m = cmd.match(/^cut:(\d+):(\d+)$/))) {
      st.cut[+m[1]] = +m[2];
      reply(+m[2] ? `ברז ${+m[1]}: זמן ההשקיה בתוכניות קוצר ב־${+m[2]}%` : `ברז ${+m[1]}: זמן ההשקיה חזר למלא`);
    } else if ((m = cmd.match(/^(?:deltap:(\d):(\d+)|delday:(\d))$/))) {
      const day = +(m[1] || m[3]), tap = m[2] ? +m[2] : 0;
      for (const k of ['t', 'c', 'l']) {
        if (jobs[day][k].some(r => (!tap || r[0] === tap) && openedAt[r[0]])) return reply('התוכנית לא נמחקה: ברז פתוח עכשיו. סגור אותו ונסה שוב');
      }
      for (const k of ['t', 'c', 'l']) jobs[day][k] = jobs[day][k].filter(r => tap && r[0] !== tap);
      reply(tap ? `נמחקו התוכניות של ברז ${tap}` : 'נמחקו כל התוכניות של היום');
      jobsSend(day);
    } else if (cmd === 'disalltaps' || cmd === 'enalltaps') {
      for (let n = 1; n <= count; n++) st.off[n] = cmd === 'disalltaps';
    } else if (cmd === 'taplimits' || cmd === 'notaplimits') {
      st.one = cmd === 'taplimits' ? 1 : 0;
    } else if (cmd !== 'getstate') return;
    stateSend();
  };
  const jobsProgram = (kind, p) => {
    let m = p.match(/^d([1-7])s(\d{1,2}):(\d{1,2})((?:t\d:\d{1,2})+)E$/);
    if (m && (kind === 'day' || kind === 'liters')) {
      const day = +m[1];
      let t = +m[2] * 60 + +m[3];
      const items = [...m[4].matchAll(/t(\d):(\d+)/g)].map(x => [+x[1], +x[2]]);
      if (kind === 'day') jobs[day].t = items.map(([tap, min]) => { const r = [tap, t, t + min, 0]; t += min + 1; return r; });
      else items.forEach(([tap, l]) => jobs[day].l.push([tap, t, l, l, 0]));
      return jobsSend(day);
    }
    m = p.match(/^d([1-7])t(\d)((?:s\d{1,2}:\d{2}e\d{1,2}:\d{2})+)E$/);
    if (m && kind === 'tap') {
      const day = +m[1], tap = +m[2];
      const ranges = [...m[3].matchAll(/s(\d+):(\d+)e(\d+):(\d+)/g)].map(x => [tap, +x[1] * 60 + +x[2], +x[3] * 60 + +x[4], 0]);
      jobs[day].t = jobs[day].t.filter(r => r[0] !== tap).concat(ranges);
      jobsSend(day);
    }
  };
  // a fertilizer that runs a short made-up program (like Mqtt.cpp fert_mqtt_*)
  const fert = { on: 1, run: 0, done: 0, state: 0, group: 0, paused: 0, manual: 0, tank: 64, tankMax: 100, dis: 1 };
  const FERT_NAMES = { 0: 'IDLE', 1: 'CONFIG', 12: 'INJECT FERTILIZER', 13: 'FERTILIZING PAUSED', 15: 'WATERING', 98: 'ERROR_PAUSED', 150: 'UNKNOWN' };
  const fertStatus = () => send(`${d}/fert/status`, JSON.stringify({
    ...fert, name: FERT_NAMES[fert.paused ? 13 : fert.state] || 'UNKNOWN',
    report: fert.paused ? 'PAUSED' : fert.run ? 'RUNNING' : 'NON' }));
  setTimeout(fertStatus, 500);

  // a water filter that is flushed (like Filter/filter.cpp)
  const filter = { m: 2, due: 0, run: 0, clog: 0, l: 13400, sl: 20000, min: 250, sh: 6, dp: 0, last: Math.floor(Date.now() / 1000) - 3 * 86400, n: 14, sec: 6 };
  const filterStatus = () => send(`${d}/filter`, JSON.stringify(filter));
  setTimeout(filterStatus, 500);
  const filterCommand = cmd => {
    const reply = t => send(`${d}/alert/`, 'מסנן: ' + t);
    const clean = () => {
      const t = new Date();
      Object.assign(filter, { l: 0, min: 0, due: 0, last: Math.floor(t / 1000) - t.getTimezoneOffset() * 60 });
    };
    if (cmd === 'filterclean') { clean(); reply('נרשם שהמסנן נוקה, הספירה התחילה מחדש'); }
    if (cmd === 'filterflush') {
      if (filter.run) return reply('השטיפה כבר פועלת');
      filter.run = 1;
      reply('השטיפה התחילה');
      timers.filter = setTimeout(() => { filter.run = 0; filter.n++; clean(); filterStatus(); }, filter.sec * 1000);
    }
    if (cmd === 'filterstop') {
      reply(filter.run ? 'השטיפה הופסקה' : 'אין שטיפה פעילה');
      clearTimeout(timers.filter);
      filter.run = 0;
    }
    filterStatus();
  };
  const fertStep = () => {
    clearTimeout(timers.fert);
    if (!fert.run || fert.paused) return;
    timers.fert = setTimeout(() => {
      if (fert.state === 1) fert.state = 12;
      else if (fert.state === 12) { fert.state = 15; fert.tank = Math.max(0, fert.tank - 18); }
      else { fert.run = 0; fert.done = 1; fert.state = 150; send(`${d}/alert/`, `דישון קבוצה ${fert.group} הסתיים`); }
      fertStatus();
      fertStep();
    }, 5000);
  };
  const fertCommand = cmd => {
    const reply = t => send(`${d}/alert/`, 'דישון: ' + t);
    let m;
    if (!fert.on) return reply('מודול הדישון כבוי בבקר');
    if ((m = cmd.match(/^fert:(\d)$/))) {
      if (fert.done) return reply('הדישון הקודם הסתיים. נקה את הדוח לפני דישון חדש');
      if (fert.run) return reply(`כבר פועל דישון לקבוצה ${fert.group}`);
      Object.assign(fert, { run: 1, state: 1, group: +m[1], paused: 0, manual: 1 });
      reply(`התחיל דישון לקבוצה ${m[1]}`);
    } else if (['fertpause', 'fertresume', 'fertstop'].includes(cmd)) {
      if (!fert.run) return reply('אין דישון פעיל');
      if (cmd === 'fertpause') { fert.paused = 1; reply('הושהה'); }
      if (cmd === 'fertresume') { fert.paused = 0; reply('ממשיך'); }
      if (cmd === 'fertstop') { Object.assign(fert, { run: 0, done: 1, paused: 0, state: 150 }); reply('מפסיק דישון'); }
    } else if (cmd === 'fertreset') {
      if (fert.run) return reply('הדישון עדיין פועל. עצור אותו קודם');
      Object.assign(fert, { done: 0, state: 0, manual: 0, tank: 64 });
      reply('הדוח נוקה, מוכן לדישון חדש');
    } else if (cmd === 'fertdisable') {
      if (fert.run) return reply('הדישון פועל. עצור אותו ואז חסום את המודול');
      Object.assign(fert, { on: 0, done: 0, state: 0, manual: 0 });
      reply('מודול הדישון נחסם. דישונים מתוזמנים לא יפעלו');
    } else return;
    fertStatus();
    fertStep();
  };
  return {
    on(evt, fn) { if (evt === 'message') listeners.push(fn); },
    subscribe() {},
    publish(topic, payload, _opts, cb) {
      cb && cb();
      if (topic.endsWith('/command/')) {
        if (replies[payload]) send(`${d}/alert/`, replies[payload]);
        if (payload.startsWith('fert')) fertCommand(payload);
        if (payload.startsWith('filter')) filterCommand(payload);
        if (payload === 'getjobs') jobsAll();
        panelCommand(payload);
        return;
      }
      const pm = topic.match(/\/programs\/(day|liters|tap)$/);
      if (pm) return jobsProgram(pm[1], payload);
      const m = topic.match(/\/valves\/set\/tap(\d+)$/);
      if (!m) return;
      const n = parseInt(m[1], 10);
      clearTimeout(timers[n]);
      if (payload === 'OFF') emit(n, 'OFF');
      else {
        emit(n, 'ON');
        const minutes = parseInt(payload, 10);
        if (minutes > 0) timers[n] = setTimeout(() => emit(n, 'OFF'), minutes * 60000);
      }
    },
    end() { clearInterval(timers.moist); Object.values(timers).forEach(clearTimeout); },
  };
}

// ---------- close all ----------

function setupCloseAll() {
  $('#closeAllBtn').addEventListener('click', () => {
    if (!confirm('לסגור את כל הברזים?')) return;
    // One OFF per tap that is not known to be closed. The firmware keeps a single
    // pending command (pendingCommand in Mqtt.cpp), so space them out.
    const targets = taps.filter(t => t.state !== 'off');
    if (!targets.length) { toast('כל הברזים כבר סגורים'); return; }
    targets.forEach((t, i) => setTimeout(() => sendCommand(t.n, 'OFF'), i * 800));
  });
}

// ---------- boot ----------

// A setup link opened while the app is already open in this tab changes only the
// part after #, so the browser does not reload the page: apply it here.
function onSetupHash() {
  if (!isSetupHash()) return;
  setupApplied = false;
  settings = loadSettings();
  if ($('#settingsDialog').open) $('#settingsDialog').close('');
  start();
  if (setupApplied) toast('ההגדרות נשמרו מהקישור. מתחבר לבקר…');
}

function boot() {
  window.addEventListener('hashchange', onSetupHash); // before Pages.init, which reads the hash too
  setupOpenDialog();
  setupTapDialog();
  setupSettingsDialog();
  setupCloseAll();
  Pages.init();
  start();
  if (setupApplied) toast('ההגדרות נשמרו מהקישור. מתחבר לבקר…');
  tickTimer = setInterval(() => taps.forEach(t => t.state === 'on' && t.until && renderTap(t)), 1000);

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

boot();
