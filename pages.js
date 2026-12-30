'use strict';

/*
 * Extra pages: sensors, water, programs, system.
 * Topics as the firmware uses them (src/Mqtt/Mqtt.cpp):
 *   <device>/sensors/moistureN     raw reading (the IoT MQTT Panel gauge used 700..2300)
 *   <device>/sensors/switchN       1 | 0
 *   <device>/sensors/flow/tapN     liters delivered in one watering
 *   <device>/alert/                text message
 *   <device>/command/              restart, sendip, getpublicip, disalltaps, enalltaps,
 *                                  taplimits, notaplimits, dismail, dishal, disaddon, portforward
 *   <device>/programs/day          d<day>s<h>:<mm>t<tap>:<minutes>...E   replaces that day
 *   <device>/programs/liters       d<day>s<h>:<mm>t<tap>:<liters>...E    adds to that day
 *   <device>/programs/tap          d<day>t<tap>s<hh>:<mm>e<hh>:<mm>...E  up to 3 ranges
 *   <device>/fert/status           retained JSON, fertilizer state (FERTILIZER_MODULE)
 *   <device>/info                  retained JSON {"name": box_name}; <device> is the fixed chip ID
 *   <device>/jobs/<1-7>            retained JSON, the programs stored in the controller for that day:
 *                                  {"t":[[tap,start,end,inopen]],"c":[[tap,start,end,repeats,onSec]],
 *                                   "l":[[tap,start,liters,left,inopen]]}  times in minutes from midnight
 *   <device>/command/ getjobs      the controller sends jobs/1..7 again
 *   <device>/online/wifi, /cell    retained 1 | 0 (0 is the broker's will); online = any of them is 1
 *   <device>/state                 retained JSON, see src/Mqtt/app_panel.cpp
 *   <device>/names                 retained JSON array, the tap names set on the controller
 *   <device>/command/ pause:NN | enable:NN | cut:NN:PP | deltap:D:NN | delday:D | getstate
 *   <device>/ec, sensors/ecN      retained JSON, the soil EC module, see src/AGLOBAL-H/ec.h
 *   <device>/weather               retained JSON, the OpenWeather module, see src/Mqtt/weather_panel.cpp
 * Older firmware has no online/state/names/weather; the options that need them stay hidden.
 *   <device>/command/ fert:<g> | fertpause | fertresume | fertstop | fertreset | fertdisable
 * The controller publishes without retain. The app keeps its own copy of what it
 * receives, and when the broker runs the history recorder (broker/recorder) it
 * also gets the retained summary history/<device> on connect, which covers the
 * time the app was closed. Both are merged.
 *
 * Loaded before app.js; uses its globals ($, settings, client, toast, tapName,
 * isConnected) only from inside functions.
 */

const DATA_KEY = 'irrigation-panel.data.v1';
const LIMITS = { moisture: 300, ec: 300, flow: 500, alerts: 200, skips: 30 };
const MOIST_MIN = 700;
const MOIST_MAX = 2300;
const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת']; // firmware day 1 = Sunday
const DAYS_SHORT = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
const PAGE_TITLES = { valves: 'ברזים', sensors: 'חיישנים', water: 'מים', programs: 'תוכניות', fert: 'דישון', weather: 'מזג אוויר', ec: 'מוליכות קרקע (EC)', system: 'הודעות המערכת', commands: 'פקודות לבקר' };
const PARENT_TAB = { commands: 'system', ec: 'sensors' }; // pages without a tab of their own
const FERT_GROUPS = 10; // firmware GROUPS: 0..9
// fertilization_state -> Hebrew (Fertilizer.cpp fertStates); 150 = finished, report shown
const FERT_STATES = {
  0: 'ממתין', 1: 'בודק הגדרות', 2: 'בדיקת מיכל', 3: 'סחרור מיכל', 4: 'הפעלת משאבה ראשית',
  5: 'חישוב ליטרים', 6: 'חישוב כמויות', 7: 'משקה', 8: 'ממלא מיכל', 9: 'מושהה',
  10: 'חישוב ליטרים', 11: 'בוחר תמיסה', 12: 'מזריק דשן', 13: 'מושהה', 14: 'סחרור מיכל',
  15: 'משקה', 16: 'משקה', 17: 'ממלא מיכל', 18: 'ממלא מיכל', 20: 'מחליף ברז',
  21: 'משקה (שלב משאבה)', 22: 'משקה (שלב ראשי)', 98: 'נעצר', 99: 'מסיים דישון', 150: 'הדישון הסתיים',
};
const PROGRAM_MAX_TAP = 9; // the firmware's program parsers accept taps 1..9
const LATEST_END = 23 * 60; // programs/day must end by 23:00, liters must start by then
const EARLIEST = 30; // 00:30: the controller keeps 23:30-00:30 for maintenance
const LATEST_TAP_END = 23 * 60 + 30; // programs/tap must end by 23:30
const EARLY_ERROR = 'אי אפשר להתחיל לפני 00:30. בין 23:30 ל־00:30 הבקר עסוק בתחזוקה יומית.';

const COMMANDS = [
  { payload: 'sendip', label: 'שלח כתובת IP מקומית', desc: 'התשובה תופיע בדף ההודעות.' },
  { payload: 'getpublicip', label: 'שלח כתובת IP חיצונית', desc: 'התשובה תופיע בדף ההודעות.' },
  { payload: 'disalltaps', label: 'השהה את כל הברזים', desc: 'התוכניות לא יפעילו ברזים עד שתאפשר אותם שוב.', confirm: 'להשהות את כל הברזים? התוכניות לא יפעלו.' },
  { payload: 'enalltaps', label: 'אפשר את כל הברזים', desc: 'התוכניות חוזרות לפעול, גם בברזים שהושהו בנפרד.' },
  { payload: 'taplimits', label: 'פתיחת ברזים יחידנית', desc: 'ברז אחד פתוח בכל פעם.' },
  { payload: 'notaplimits', label: 'פתיחת ברזים מרובה', desc: 'כמה ברזים יכולים להיות פתוחים יחד.' },
  { payload: 'restart', label: 'הפעלה מחדש של הבקר', desc: 'הבקר יתנתק לזמן קצר ויתחבר שוב.', confirm: 'להפעיל מחדש את הבקר?', danger: true },
];

const ADVANCED_COMMANDS = [
  { payload: 'dismail', label: 'כבה שליחת דואר', desc: 'הפעלה מחדש רק מדף ההגדרות של הבקר.', confirm: 'לכבות את שליחת הדואר מהבקר?' },
  { payload: 'dishal', label: 'כבה מד זרימה', desc: 'הפעלה מחדש רק מדף ההגדרות של הבקר.', confirm: 'לכבות את מד הזרימה? לא יהיו נתוני ליטרים.' },
  { payload: 'disaddon', label: 'כבה מפסקים ולחות', desc: 'הפעלה מחדש רק מדף ההגדרות של הבקר.', confirm: 'לכבות את תוספי המפסקים והלחות?' },
  { payload: 'fertdisable', id: 'cmdFertOff', label: 'חסום את מודול הדישון', desc: 'דישונים, גם מתוזמנים, לא יפעלו. הפעלה מחדש רק מדף התוספים של הבקר.', confirm: 'לחסום את מודול הדישון? דישונים מתוזמנים לא יפעלו. אפשר להפעיל אותו שוב רק מדף התוספים של הבקר.', danger: true },
  { payload: 'portforward', label: 'הפניית פורט בנתב הביתי', desc: 'פותח בנתב (UPnP) גישה מהאינטרנט לדף הבקר. השתמש רק אם אתה צריך גישה ישירה לדף.', confirm: 'לפתוח בנתב גישה מהאינטרנט לדף הבקר?', danger: true },
];

const Pages = (() => {
  let data = emptyData();
  let saveTimer = null;
  let unread = 0;
  let current = 'valves';
  let online = {};        // { wifi: true, cell: false } as heard since the last connect
  let liveState = false;  // data.state arrived since the last connect

  // ---------- storage ----------

  function emptyData() {
    return { moisture: {}, switches: {}, flow: [], alerts: [], fert: null, filter: null, jobs: {}, state: null, tapNames: [], weather: null, skips: [], ec: {}, ecSet: null };
  }

  function readAll() {
    try { return JSON.parse(localStorage.getItem(DATA_KEY) || '{}'); } catch { return {}; }
  }

  function load() {
    data = { ...emptyData(), ...(readAll()[settings.device] || {}) };
  }

  function save() {
    clearTimeout(saveTimer);
    const device = settings.device;
    const snapshot = data;
    saveTimer = setTimeout(() => {
      const all = readAll();
      all[device] = snapshot;
      try { localStorage.setItem(DATA_KEY, JSON.stringify(all)); } catch { /* storage full */ }
    }, 400);
  }

  const trim = (arr, max) => { if (arr.length > max) arr.splice(0, arr.length - max); };

  // ---------- incoming messages ----------

  function onMessage(topic, text) {
    if (topic === historyTopic(settings.device)) return onHistory(text);
    const prefix = settings.device + '/';
    if (!topic.startsWith(prefix)) return;
    const rest = topic.slice(prefix.length);
    const now = Date.now();
    let m;

    if ((m = rest.match(/^sensors\/moisture(\d+)$/))) {
      const v = Number(text.trim());
      if (!Number.isFinite(v)) return;
      const list = (data.moisture[m[1]] ||= []);
      list.push([now, v]);
      trim(list, LIMITS.moisture);
      save();
      if (current === 'sensors') renderSensors();
    } else if ((m = rest.match(/^sensors\/ec([1-5])$/))) {
      onEc(m[1], text, now);
    } else if (rest === 'ec') {
      let set;
      try { set = JSON.parse(text); } catch { return; }
      if (!set || typeof set !== 'object' || !(set.v >= 1)) return;
      data.ecSet = { on: set.on === 1, s: Array.isArray(set.s) ? set.s.filter(Array.isArray) : [] };
      save();
      renderEcTab();
      if (current === 'ec') renderEc();
    } else if ((m = rest.match(/^sensors\/switch(\d+)$/))) {
      data.switches[m[1]] = [now, text.trim()];
      save();
      if (current === 'sensors') renderSensors();
    } else if ((m = rest.match(/^sensors\/flow\/tap(\d+)$/))) {
      const v = Number(text.trim());
      if (!Number.isFinite(v)) return;
      data.flow.push([now, Number(m[1]), v]);
      trim(data.flow, LIMITS.flow);
      save();
      if (current === 'water') renderWater();
    } else if (rest === 'info') {
      let info;
      try { info = JSON.parse(text); } catch { return; }
      const name = info && typeof info.name === 'string' ? info.name.trim() : '';
      if (name === (data.name || '')) return;
      data.name = name;
      save();
      renderName();
    } else if ((m = rest.match(/^jobs\/([1-7])$/))) {
      const day = parseJobs(text);
      if (!day) return;
      data.jobs = { ...(data.jobs || {}), [m[1]]: { ...day, ts: now } };
      save();
      if (current === 'programs') renderJobs();
    } else if ((m = rest.match(/^online\/(wifi|cell)$/))) {
      const was = controllerOnline();
      online[m[1]] = text.trim() === '1';
      const is = controllerOnline();
      if (is === false && was !== false) forgetTapStates();
      if (is === true && was === false && liveState) applyOpen();
      renderAll();
      if (current === 'commands') renderController();
    } else if (rest === 'state') {
      let st;
      try { st = JSON.parse(text); } catch { return; }
      if (!st || typeof st !== 'object' || !(st.v >= 1)) return;
      data.state = { ...st, ts: now };
      liveState = true;
      save();
      if (controllerOnline() !== false) applyOpen();
      renderAll();
      if (current === 'commands') renderController();
      if (current === 'programs') renderJobs();
    } else if (rest === 'names') {
      let list;
      try { list = JSON.parse(text); } catch { return; }
      if (!Array.isArray(list) || JSON.stringify(list) === JSON.stringify(data.tapNames)) return;
      data.tapNames = list.map(String);
      save();
      renderTapNames();
      if (current === 'weather') renderWeather();
      if (current === 'programs') renderJobs(); // do not rebuild a form being filled
      else buildPrograms();
      if (current === 'water') renderWater();
    } else if (rest === 'weather') {
      let w;
      try { w = JSON.parse(text); } catch { return; }
      if (!w || typeof w !== 'object' || !(w.v >= 1)) return;
      data.weather = w;
      // the controller forgets its list on restart, so keep our own
      for (const k of Array.isArray(w.skip) ? w.skip : []) {
        if (!data.skips.some(x => x[0] === k[0] && x[1] === k[1])) data.skips.push(k);
      }
      data.skips.sort((a, b) => a[0] - b[0]);
      trim(data.skips, LIMITS.skips);
      save();
      renderWeatherTab();
      if (current === 'weather') renderWeather();
    } else if (rest === 'filter') {
      let f;
      try { f = JSON.parse(text); } catch { return; }
      if (!f || typeof f !== 'object') return;
      data.filter = f.m > 0 ? f : null;
      save();
      if (current === 'water') renderFilter();
    } else if (rest === 'fert/status') {
      let st;
      try { st = JSON.parse(text); } catch { return; }
      if (!st || typeof st !== 'object') return;
      data.fert = { ...st, ts: now };
      save();
      renderFertTab();
      if (current === 'fert') renderFert();
    } else if (/^alert(\/|$)/.test(rest)) {
      const msg = text.trim();
      if (!msg) return;
      data.alerts.push([now, msg]);
      trim(data.alerts, LIMITS.alerts);
      save();
      if (current === 'system') renderAlerts();
      else { unread++; renderBadge(); toast('הודעה מהבקר: ' + msg); }
    }
  }

  function subscriptions(device) {
    return [`${device}/sensors/#`, `${device}/alert/#`, `${device}/fert/#`, `${device}/info`, `${device}/jobs/+`,
      `${device}/online/+`, `${device}/state`, `${device}/names`, `${device}/weather`, `${device}/filter`, `${device}/ec`];
  }

  // Separate, because a broker without the recorder may refuse it.
  const historyTopic = device => `history/${device}`;

  // ---------- controller state ----------

  function onConnect() { online = {}; liveState = false; }

  // true | false | null (older firmware does not tell)
  function controllerOnline() {
    const v = Object.values(online);
    return v.length ? v.some(Boolean) : null;
  }

  function applyOpen() {
    if (data.state && typeof data.state.open === 'string') applyOpenTaps(data.state.open);
  }

  // {off, cut} of one tap, or null when the controller does not report it
  function tapInfo(n) {
    const st = data.state;
    if (!st) return null;
    const at = (n - 1) * 2;
    return { off: String(st.off || '')[n - 1] === '1', cut: parseInt(String(st.cut || '').slice(at, at + 2), 10) || 0 };
  }

  // The name set on the controller; TAP1, TAP2... are its defaults, not names.
  function controllerTapName(n) {
    const name = ((data.tapNames || [])[n - 1] || '').trim();
    return /^TAP\d+$/i.test(name) ? '' : name;
  }

  const command = (payload, label) => publish('command/', payload, () => toast(`נשלח: ${label}`));

  function signalText(rssi) {
    const word = rssi >= -60 ? 'מצוינת' : rssi >= -70 ? 'טובה' : rssi >= -80 ? 'חלשה' : 'חלשה מאוד';
    return `${word} (\u2066${rssi} dBm\u2069)`;
  }

  function renderController() {
    const st = data.state;
    const on = controllerOnline();
    $('#ctrlCard').hidden = !st && on === null;
    $('#ctrlRefresh').disabled = !isConnected() || on === false;
    const rows = [];
    if (on !== null) rows.push(['חיבור', on ? (online.wifi ? 'מחובר ב־WiFi' : 'מחובר בסלולר') : 'מנותק', on ? 'good' : 'bad']);
    if (st) {
      if (Number.isFinite(st.rssi) && st.net === 'wifi') rows.push(['קליטת WiFi', signalText(st.rssi)]);
      if (Number.isFinite(st.bat)) rows.push(['סוללה', `${st.bat} וולט`]);
      rows.push(['פתיחת ברזים', st.one ? 'ברז אחד בכל פעם' : 'כמה ברזים יחד']);
      const paused = [...String(st.off || '')].flatMap((c, i) => (c === '1' ? [tapName(i + 1)] : []));
      rows.push(['ברזים מושהים', paused.length ? paused.join(', ') : 'אין']);
      if (st.fw) rows.push(['גרסת תוכנה', `\u2066${st.fw}\u2069`]);
      rows.push(['עודכן', ago(st.ts)]);
    }
    const host = $('#ctrlFacts');
    host.innerHTML = '';
    for (const [k, v, cls] of rows) host.append(h('div', {}, h('dt', { text: k }), h('dd', { class: cls, text: v })));
  }

  // ---------- server history ----------

  // Server data is the base; keep local items the server has not seen yet
  // (received after its summary was made, or while the recorder was down).
  // The same reading arrives at both with slightly different times: SAME_MS.
  const SAME_MS = 2 * 60 * 1000;

  function mergeList(server, local, same) {
    const out = server.slice();
    for (const item of local) {
      if (!server.some(x => same(x, item))) out.push(item);
    }
    return out.sort((a, b) => a[0] - b[0]);
  }

  function onHistory(text) {
    let h;
    try { h = JSON.parse(text); } catch { return; }
    if (!h || h.v !== 1) return;
    const near = (a, b) => Math.abs(a[0] - b[0]) < SAME_MS;

    for (const [id, pts] of Object.entries(h.moisture || {})) {
      const local = data.moisture[id] || [];
      const last = pts.length ? pts[pts.length - 1][0] : 0;
      // the server averages old points; only local points newer than its last one add anything
      const list = pts.concat(local.filter(p => p[0] > last + SAME_MS));
      trim(list, LIMITS.moisture);
      data.moisture[id] = list;
    }
    for (const [id, pts] of Object.entries(h.ec || {})) {
      if (!Array.isArray(pts) || !pts.length) continue;
      const mine = (data.ec[id] ||= { last: null, pts: [] });
      const last = pts[pts.length - 1][0];
      mine.pts = pts.concat(mine.pts.filter(p => p[0] > last + SAME_MS));
      trim(mine.pts, LIMITS.ec);
    }
    for (const [id, sw] of Object.entries(h.switches || {})) {
      const mine = data.switches[id];
      if (!mine || sw[0] > mine[0]) data.switches[id] = sw;
    }
    data.flow = mergeList(h.flow || [], data.flow, (a, b) => near(a, b) && a[1] === b[1] && a[2] === b[2]);
    trim(data.flow, LIMITS.flow);
    const cleared = data.alertsClearedAt || 0;
    data.alerts = mergeList((h.alerts || []).filter(a => a[0] > cleared), data.alerts,
      (a, b) => near(a, b) && a[1] === b[1]);
    trim(data.alerts, LIMITS.alerts);
    data.serverHistory = h.ts;
    save();
    if (current === 'sensors') renderSensors();
    if (current === 'ec') renderEc();
    if (current === 'water') renderWater();
    if (current === 'system') renderAlerts();
  }

  // ---------- formatting ----------

  const pad2 = n => String(n).padStart(2, '0');
  const hm = mins => `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`;
  // a time range kept left-to-right inside Hebrew text (else it reads end–start)
  const hmRange = (a, b) => `\u2066${hm(a)}–${hm(b)}\u2069`;

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const t = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return dayKey(ts) === dayKey(Date.now()) ? t : `${d.getDate()}/${d.getMonth() + 1} ${t}`;
  }

  function ago(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'עכשיו';
    if (s < 3600) return `לפני ${Math.floor(s / 60)} דק׳`;
    if (s < 86400) return `לפני ${Math.floor(s / 3600)} שע׳`;
    return fmtTime(ts);
  }

  const fmtNum = v => Math.round(v).toLocaleString('he-IL');

  // ---------- DOM helpers ----------

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false && c !== '') el.append(c);
    return el;
  }

  const SVGNS = 'http://www.w3.org/2000/svg';
  function s(tag, attrs = {}) {
    const el = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }

  // ---------- charts ----------

  function showTip(evt, text) {
    const tip = $('#chartTip');
    tip.textContent = text;
    tip.hidden = false;
    const w = tip.offsetWidth;
    const x = Math.min(window.innerWidth - w - 8, Math.max(8, evt.clientX - w / 2));
    tip.style.left = x + 'px';
    tip.style.top = Math.max(8, evt.clientY - tip.offsetHeight - 14) + 'px';
  }
  const hideTip = () => { $('#chartTip').hidden = true; };

  // Line over time. points: [[ts, value], ...] oldest first.
  // limits: dashed lines, min: lowest value of the scale, fmt: value -> text of the tip
  function lineChart(points, label, { limits = [], min = -Infinity, fmt = fmtNum } = {}) {
    const W = 320, H = 110, L = 38, R = 10, T = 10, B = 20;
    const svgEl = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': label });
    const vals = points.map(p => p[1]).concat(limits);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi - lo < 20) { lo -= 10; hi += 10; }
    lo = Math.max(lo, min);
    const x0 = points[0][0], x1 = points[points.length - 1][0];
    const X = t => L + ((t - x0) / (x1 - x0 || 1)) * (W - L - R);
    const Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);

    for (const v of [lo, (lo + hi) / 2, hi]) {
      svgEl.append(s('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: 'grid' }));
      const t = s('text', { x: L - 6, y: Y(v) + 4, class: 'axis', 'text-anchor': 'end' });
      t.textContent = fmtNum(v);
      svgEl.append(t);
    }
    for (const v of limits) svgEl.append(s('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: 'limit' }));
    const tStart = s('text', { x: L, y: H - 4, class: 'axis', 'text-anchor': 'start' });
    tStart.textContent = fmtTime(x0);
    const tEnd = s('text', { x: W - R, y: H - 4, class: 'axis', 'text-anchor': 'end' });
    tEnd.textContent = fmtTime(x1);
    svgEl.append(tStart, tEnd);

    const d = points.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
    svgEl.append(s('path', { d, class: 'line' }));
    const last = points[points.length - 1];
    svgEl.append(s('circle', { cx: X(last[0]), cy: Y(last[1]), r: 4, class: 'dot' }));

    // hover: crosshair + nearest point
    const cross = s('line', { y1: T, y2: H - B, class: 'cross', visibility: 'hidden' });
    const hot = s('circle', { r: 5, class: 'dot hot', visibility: 'hidden' });
    const hit = s('rect', { x: L, y: 0, width: W - L - R, height: H, fill: 'transparent' });
    svgEl.append(cross, hot, hit);
    hit.addEventListener('pointermove', e => {
      const box = svgEl.getBoundingClientRect();
      const px = ((e.clientX - box.left) / box.width) * W;
      let best = points[0];
      for (const p of points) if (Math.abs(X(p[0]) - px) < Math.abs(X(best[0]) - px)) best = p;
      cross.setAttribute('x1', X(best[0])); cross.setAttribute('x2', X(best[0]));
      hot.setAttribute('cx', X(best[0])); hot.setAttribute('cy', Y(best[1]));
      cross.setAttribute('visibility', 'visible'); hot.setAttribute('visibility', 'visible');
      showTip(e, `${fmtTime(best[0])} · ${fmt(best[1])}`);
    });
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('visibility', 'hidden'); hot.setAttribute('visibility', 'hidden'); hideTip();
    });
    return svgEl;
  }

  function barPath(x, y, w, hgt, r) {
    r = Math.min(r, w / 2, hgt);
    return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
  }

  // bars: [{ label, value, tip, highlight }]
  function barChart(bars, label) {
    const W = 320, H = 150, L = 8, R = 8, T = 22, B = 22;
    const svgEl = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': label });
    const max = Math.max(1, ...bars.map(b => b.value));
    const slot = (W - L - R) / bars.length;
    const bw = Math.min(28, slot - 10);
    const base = H - B;
    svgEl.append(s('line', { x1: L, x2: W - R, y1: base, y2: base, class: 'baseline' }));
    bars.forEach((b, i) => {
      const cx = L + slot * i + slot / 2;
      const hgt = (b.value / max) * (base - T);
      if (hgt > 0) svgEl.append(s('path', { d: barPath(cx - bw / 2, base - hgt, bw, hgt, 4), class: 'bar' + (b.highlight ? ' hi' : '') }));
      const t = s('text', { x: cx, y: H - 6, class: 'axis', 'text-anchor': 'middle' });
      t.textContent = b.label;
      svgEl.append(t);
      if (b.highlight && b.value > 0) {
        const v = s('text', { x: cx, y: base - hgt - 6, class: 'value', 'text-anchor': 'middle' });
        v.textContent = fmtNum(b.value);
        svgEl.append(v);
      }
      const hit = s('rect', { x: cx - slot / 2, y: 0, width: slot, height: H, fill: 'transparent' });
      hit.addEventListener('pointermove', e => showTip(e, b.tip));
      hit.addEventListener('pointerleave', hideTip);
      svgEl.append(hit);
    });
    return svgEl;
  }

  // ---------- sensors page ----------

  function renderSensors() {
    const list = $('#moistList');
    list.innerHTML = '';
    const ids = Object.keys(data.moisture).sort((a, b) => a - b);
    $('#moistEmpty').hidden = ids.length > 0;
    const since = Date.now() - 48 * 3600 * 1000;
    for (const id of ids) {
      const pts = data.moisture[id];
      const [ts, v] = pts[pts.length - 1];
      const pos = Math.min(100, Math.max(0, ((v - MOIST_MIN) / (MOIST_MAX - MOIST_MIN)) * 100));
      const recent = pts.filter(p => p[0] >= since);
      list.append(h('article', { class: 'card sensor' },
        h('div', { class: 'card-head' },
          h('h3', { text: `חיישן לחות ${id}` }),
          h('span', { class: 'muted small', text: ago(ts) })),
        h('div', { class: 'big', text: fmtNum(v) }),
        h('div', { class: 'meter', title: `${MOIST_MIN}–${MOIST_MAX}` },
          h('span', { style: `inset-inline-start: ${pos}%` })),
        h('div', { class: 'meter-scale', 'aria-hidden': 'true' },
          h('span', { text: String(MOIST_MIN) }), h('span', { text: String(MOIST_MAX) })),
        recent.length >= 2 ? lineChart(recent, `חיישן ${id}, 48 שעות אחרונות`) : h('p', { class: 'muted small', text: 'הגרף יופיע אחרי כמה קריאות.' })));
    }

    const sw = $('#switchList');
    sw.innerHTML = '';
    const sids = Object.keys(data.switches).sort((a, b) => a - b);
    $('#switchEmpty').hidden = sids.length > 0;
    for (const id of sids) {
      const [ts, v] = data.switches[id];
      const on = v === '1';
      sw.append(h('article', { class: 'card switch', 'data-on': on ? '1' : '0' },
        h('span', { class: 'lamp', 'aria-hidden': 'true' }),
        h('div', {},
          h('h3', { text: `מפסק ${id}` }),
          h('div', { class: 'muted small', text: `${on ? 'מופעל (1)' : 'כבוי (0)'} · ${ago(ts)}` }))));
    }
  }

  // ---------- soil EC page ----------

  const EC_SILENT_MS = 6 * 3600 * 1000; // like the page of the controller
  const EC_WINDOW_MS = 30 * 86400 * 1000;
  const ecOn = () => !!data.ecSet && data.ecSet.on;

  // one reading of sensor id; the retained message comes again on every connect
  function onEc(id, text, now) {
    let r;
    try { r = JSON.parse(text); } catch { return; }
    if (!r || typeof r !== 'object' || !(r.v >= 1)) return;
    const ok = r.ok === 1;
    if (ok && ![r.ec, r.c, r.m].every(Number.isFinite)) return;
    const e = (data.ec[id] ||= { last: null, pts: [] });
    const again = r.t > 0 && !!e.last && e.last.t === r.t;
    const ts = again ? e.last.ts : r.t > 0 ? Math.min(now, ctrlTime(r.t)) : now;
    e.last = { t: r.t, ts, ok, ec: r.ec, c: r.c, m: r.m, st: r.st };
    if (ok && !again) {
      e.pts = e.pts.filter(p => p[0] !== ts);
      e.pts.push([ts, r.ec, r.c, r.m]);
      e.pts.sort((a, b) => a[0] - b[0]);
      trim(e.pts, LIMITS.ec);
    }
    save();
    if (current === 'ec') renderEc();
  }

  function renderEcTab() {
    document.querySelectorAll('.ec-tabs').forEach(t => { t.hidden = !ecOn(); });
    if (!ecOn() && current === 'ec') go('sensors');
  }

  function renderEc() {
    const list = $('#ecList');
    list.innerHTML = '';
    const ids = Object.keys(data.ec).filter(id => data.ec[id].last || data.ec[id].pts.length).sort((a, b) => a - b);
    $('#ecEmpty').hidden = ids.length > 0;
    for (const id of ids) {
      const { last, pts } = data.ec[id];
      const [name, low, high] = (data.ecSet && data.ecSet.s[id - 1]) || ['', 0, 0];
      const ok = !!last && last.ok;
      const shown = ok ? last : null;
      const ts = last ? last.ts : pts[pts.length - 1][0];
      const silent = Date.now() - ts > EC_SILENT_MS;
      const title = `חיישן EC ${id}` + (name ? ` · ${name}` : '');
      const tenth = v => (v / 10).toFixed(1);
      const recent = pts.filter(p => p[0] >= Date.now() - EC_WINDOW_MS);
      const limits = [low, high].filter(v => v > 0);
      const range = [low > 0 && `תחתון ${fmtNum(low)}`, high > 0 && `עליון ${fmtNum(high)}`].filter(Boolean).join(' · ');
      list.append(h('article', { class: 'card sensor' },
        h('div', { class: 'card-head' },
          h('h3', { text: title }),
          h('span', { class: silent ? 'small ec-bad' : 'muted small', text: ago(ts) })),
        shown && h('div', { class: 'big' }, h('bdi', { dir: 'ltr' }, fmtNum(shown.ec), h('small', { text: ' µS/cm' }))),
        shown && shown.st === 2 && h('div', { class: 'ec-bad', text: 'מעל הגבול' }),
        shown && shown.st === 1 && h('div', { class: 'ec-bad', text: 'מתחת לגבול' }),
        last && !ok && h('div', { class: 'ec-bad', text: 'הקופסה משדרת, אבל החיישן לא עונה לה' }),
        shown && h('div', { class: 'muted small', text: `לחות ${ltr(tenth(shown.m) + '%')} · טמפרטורה ${ltr(tenth(shown.c) + '°C')}` }),
        range && h('div', { class: 'muted small', text: `גבולות: ${range}` }),
        ...(recent.length >= 2 ? [
          h('h4', { class: 'chart-title', text: 'EC (µS/cm)' }),
          lineChart(recent.map(p => [p[0], p[1]]), `${title}, EC, עד 30 ימים`, { limits, min: 0, fmt: v => ltr(`${fmtNum(v)} µS/cm`) }),
          h('h4', { class: 'chart-title', text: 'לחות (%)' }),
          lineChart(recent.map(p => [p[0], p[3] / 10]), `${title}, לחות, עד 30 ימים`, { min: 0, fmt: v => ltr(`${v.toFixed(1)}%`) }),
        ] : [h('p', { class: 'muted small', text: 'הגרף יופיע אחרי כמה קריאות.' })])));
    }
  }

  // ---------- water page ----------

  function renderWater() {
    renderFilter();
    const now = Date.now();
    const today = dayKey(now);
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - i);
      days.push({ key: dayKey(d.getTime()), date: d, total: 0 });
    }
    const byKey = Object.fromEntries(days.map(d => [d.key, d]));
    const perTap = {};
    for (const [ts, tap, liters] of data.flow) {
      const k = dayKey(ts);
      const t = (perTap[tap] ||= { today: 0, week: 0, last: null });
      if (byKey[k]) { byKey[k].total += liters; t.week += liters; }
      if (k === today) t.today += liters;
      if (!t.last || ts > t.last[0]) t.last = [ts, liters];
    }

    const todayTotal = byKey[today].total;
    const weekTotal = days.reduce((a, d) => a + d.total, 0);
    $('#waterToday').textContent = fmtNum(todayTotal);
    $('#waterWeek').textContent = fmtNum(weekTotal);
    $('#waterEmpty').hidden = data.flow.length > 0;

    const chartHost = $('#waterChart');
    chartHost.innerHTML = '';
    chartHost.append(barChart(days.map(d => ({
      label: d.key === today ? 'היום' : DAYS_SHORT[d.date.getDay()],
      value: d.total,
      tip: `יום ${DAYS[d.date.getDay()]} ${d.date.getDate()}/${d.date.getMonth() + 1}: ${fmtNum(d.total)} ליטר`,
      highlight: d.key === today,
    })), 'ליטרים ביום, 7 ימים אחרונים'));

    const body = $('#waterTable tbody');
    body.innerHTML = '';
    const taps = Object.keys(perTap).map(Number).sort((a, b) => a - b);
    for (const n of taps) {
      const t = perTap[n];
      body.append(h('tr', {},
        h('th', { scope: 'row', text: tapName(n) }),
        h('td', { text: fmtNum(t.today) }),
        h('td', { text: fmtNum(t.week) }),
        h('td', { text: t.last ? `${fmtNum(t.last[1])} · ${fmtTime(t.last[0])}` : '–' })));
    }
    $('#waterTableCard').hidden = taps.length === 0;

    const recent = $('#waterRecent');
    recent.innerHTML = '';
    for (const [ts, tap, liters] of data.flow.slice(-15).reverse()) {
      recent.append(h('li', {},
        h('span', { text: tapName(tap) }),
        h('span', { class: 'num', text: `${fmtNum(liters)} ליטר` }),
        h('span', { class: 'muted small', text: fmtTime(ts) })));
    }
    $('#waterRecentCard').hidden = data.flow.length === 0;
  }

  // ---------- programs page ----------

  // jobs/<day> payload -> {t, c, l}, each a list of number arrays; null if malformed
  function parseJobs(text) {
    let j;
    try { j = JSON.parse(text); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const out = {};
    for (const [k, len] of [['t', 4], ['c', 5], ['l', 5]]) {
      const list = j[k] == null ? [] : j[k];
      if (!Array.isArray(list)) return null;
      out[k] = list.filter(r => Array.isArray(r) && r.length >= len && r.slice(0, len).every(Number.isFinite));
    }
    return out;
  }

  function fmtDur(sec) {
    if (sec < 60) return `${sec} שנ׳`;
    return sec % 60 ? `${Math.floor(sec / 60)}:${pad2(sec % 60)} דק׳` : `${sec / 60} דק׳`;
  }

  // One line per program, sorted by start time
  function jobLines(day) {
    const rows = [];
    for (const [tap, start, end, inopen] of day.t) {
      rows.push({ start, tap, kind: 'זמן', text: hmRange(start, end), on: inopen === 1 });
    }
    for (const [tap, start, end, rept, onSec] of day.c) {
      rows.push({ start, tap, kind: 'טיימר', text: `${hmRange(start, end)} · ${rept} פעמים, ${fmtDur(onSec)} כל פעם` });
    }
    for (const [tap, start, liters, left, inopen] of day.l) {
      const rest = left > 0 && left < liters ? ` (נותרו ${left})` : '';
      rows.push({ start, tap, kind: 'ליטרים', text: `${hm(start)} · ${liters} ליטר${rest}`, on: inopen === 1 });
    }
    return rows.sort((a, b) => a.start - b.start || a.tap - b.tap);
  }

  function renderJobs() {
    const host = $('#jobs');
    if (!host) return;
    const jobs = data.jobs || {};
    const days = Object.keys(jobs);
    const list = $('#jobsList');
    list.innerHTML = '';
    $('#jobsAge').textContent = days.length ? 'עודכן ' + ago(Math.max(...days.map(d => jobs[d].ts || 0))) : '';
    if (!days.length) {
      list.append(h('p', { class: 'muted', text: 'הבקר עדיין לא שלח את התוכניות שלו. צריך גרסת קושחה שתומכת בזה; אפשר גם לבקש אותן עכשיו.' }));
      return;
    }
    const canDelete = !!data.state;
    const today = new Date().getDay() + 1;
    const empty = [];
    for (let i = 0; i < 7; i++) {
      const d = ((today - 1 + i) % 7) + 1;
      const day = jobs[d];
      if (!day) continue;
      const rows = jobLines(day);
      if (!rows.length) { empty.push(DAYS[d - 1]); continue; }
      list.append(h('div', { class: 'job-day' },
        h('h3', {}, DAYS[d - 1], d === today ? h('span', { class: 'chip', text: 'היום' }) : null,
          canDelete ? h('button', {
            class: 'btn small job-day-del', type: 'button', text: 'מחק יום', disabled: !isConnected(),
            onclick: () => askDelete(d, 0, rows),
          }) : null),
        h('ul', { class: 'list jobs' }, rows.map(r => h('li', {},
          h('span', { class: 'job-tap', text: tapName(r.tap) }),
          h('span', { class: 'job-when' }, r.text, r.on ? h('span', { class: 'chip on', text: 'פועל' }) : null),
          h('span', { class: 'muted small', text: r.kind }),
          canDelete ? h('button', {
            class: 'icon-btn job-del', type: 'button', 'aria-label': `מחק את תוכניות ${tapName(r.tap)} ביום ${DAYS[d - 1]}`, disabled: !isConnected(),
            text: '✕', onclick: () => askDelete(d, r.tap, rows.filter(x => x.tap === r.tap)),
          }) : null)))));
    }
    if (!list.children.length) list.append(h('p', { class: 'muted', text: 'אין תוכניות השקיה בבקר.' }));
    else if (empty.length) list.append(h('p', { class: 'muted small', text: 'ללא תוכנית: ' + empty.join(', ') }));
  }

  // tap 0 = the whole day. Everything of the tap on that day goes, so list it.
  function askDelete(day, tap, rows) {
    const what = tap ? `${tapName(tap)}, יום ${DAYS[day - 1]}` : `כל התוכניות של יום ${DAYS[day - 1]}`;
    const lines = rows.map(r => `${tapName(r.tap)}: ${r.text}`).join('\n');
    if (!confirm(`למחוק מהבקר: ${what}?\n\n${lines}`)) return;
    command(tap ? `deltap:${day}:${pad2(tap)}` : `delday:${day}`, 'מחיקה. הרשימה תתעדכן בעוד כמה שניות');
  }

  function daySelect() {
    const today = new Date().getDay() + 1;
    return h('label', {}, 'יום',
      h('select', { name: 'day' }, DAYS.map((d, i) =>
        h('option', { value: String(i + 1), selected: i + 1 === today, text: d }))));
  }

  function tapRows(count, max, unit) {
    return h('div', { class: 'tap-rows' }, Array.from({ length: count }, (_, i) =>
      h('label', { class: 'tap-row' },
        h('span', { text: tapName(i + 1) }),
        h('input', { type: 'number', name: `t${i + 1}`, min: '0', max: String(max), inputmode: 'numeric', placeholder: '0' }),
        h('span', { class: 'muted small', text: unit }))));
  }

  function readTaps(form, count, max, unitName) {
    const items = [];
    for (let n = 1; n <= count; n++) {
      const raw = form[`t${n}`].value.trim();
      if (raw === '' || raw === '0') continue;
      const v = Number(raw);
      if (!Number.isInteger(v) || v < 1 || v > max) return { error: `${tapName(n)}: ${unitName} בין 1 ל־${max}` };
      items.push({ tap: n, v });
    }
    if (!items.length) return { error: `הזן ${unitName} לפחות לברז אחד` };
    return { items };
  }

  function parseTime(value) {
    if (!/^\d{1,2}:\d{2}$/.test(value || '')) return null;
    const [hh, mm] = value.split(':').map(Number);
    return hh * 60 + mm;
  }

  function programCard({ title, desc, warn, topicSuffix, fields, compute }) {
    const preview = h('pre', { class: 'payload', dir: 'ltr' });
    const summaryEl = h('ul', { class: 'plan' });
    const error = h('p', { class: 'form-error', hidden: true });
    const send = h('button', { class: 'btn primary', type: 'submit', text: 'שלח לבקר' });
    const form = h('form', { class: 'program-form', novalidate: true },
      h('p', { class: 'muted', text: desc }),
      warn ? h('p', { class: 'warn-text', text: warn }) : null,
      fields,
      summaryEl, error,
      h('details', { class: 'raw' }, h('summary', { text: 'הפקודה שתישלח' }), preview),
      send);

    function update() {
      const r = compute(form);
      error.hidden = !r.error;
      error.textContent = r.error || '';
      summaryEl.innerHTML = '';
      (r.lines || []).forEach(l => summaryEl.append(h('li', { text: l })));
      preview.textContent = r.payload || '';
      send.disabled = !!r.error || !isConnected();
      return r;
    }
    form.addEventListener('input', update);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const r = update();
      if (r.error) return;
      const day = DAYS[Number(form.day.value) - 1];
      if (!confirm(`לשלוח לבקר: ${title}, יום ${day}?\n\n${(r.lines || []).join('\n')}`)) return;
      publish(`programs/${topicSuffix}`, r.payload, () =>
        toast('התוכנית נשלחה. היא תופיע ב"תוכניות בבקר" תוך חצי דקה בערך.'));
    });
    const card = h('details', { class: 'card program' }, h('summary', { text: title }), form);
    card._update = update;
    return card;
  }

  function buildPrograms() {
    const host = $('#programs');
    host.innerHTML = '';

    host.append(h('section', { class: 'card', id: 'jobs' },
      h('div', { class: 'card-head' },
        h('h3', { text: 'תוכניות בבקר' }),
        h('button', {
          class: 'btn small-btn', type: 'button', text: 'רענן',
          onclick: () => publish('command/', 'getjobs', () => toast('ביקשתי מהבקר לשלוח את התוכניות')),
        })),
      h('p', { class: 'muted small', id: 'jobsAge' }),
      h('div', { id: 'jobsList' })));
    host.append(h('h2', { class: 'section-title', text: 'שליחת תוכנית חדשה' }));
    const count = Math.min(settings.taps, PROGRAM_MAX_TAP);

    host.append(programCard({
      title: 'תוכנית יומית בדקות',
      desc: 'הברזים נפתחים בזה אחר זה, עם דקה הפסקה ביניהם, החל משעת ההתחלה.',
      warn: 'מחליפה את כל התוכנית הקיימת של היום שנבחר.',
      topicSuffix: 'day',
      fields: [daySelect(), h('label', {}, 'שעת התחלה', h('input', { type: 'time', name: 'start', value: '05:00' })), tapRows(count, 90, 'דק׳')],
      compute(f) {
        const start = parseTime(f.start.value);
        if (start == null) return { error: 'בחר שעת התחלה' };
        if (start < EARLIEST) return { error: EARLY_ERROR };
        const r = readTaps(f, count, 90, 'דקות');
        if (r.error) return r;
        const sum = r.items.reduce((a, x) => a + x.v, 0);
        if (start + sum > LATEST_END) return { error: 'התוכנית מסתיימת אחרי 23:00, והבקר ידחה אותה. הקדם את שעת ההתחלה או קצר זמנים.' };
        let t = start;
        const lines = r.items.map(x => { const a = t, b = t + x.v; t = b + 1; return `${tapName(x.tap)}: ${hmRange(a, b)}`; });
        const payload = `d${f.day.value}s${Math.floor(start / 60)}:${pad2(start % 60)}` + r.items.map(x => `t${x.tap}:${x.v}`).join('') + 'E';
        return { payload, lines };
      },
    }));

    host.append(programCard({
      title: 'תוכנית יומית בליטרים',
      desc: 'כל ברז פתוח עד שעברה דרכו כמות המים שנקבעה. דורש מד זרימה.',
      warn: 'מתווספת לתוכניות הליטרים הקיימות של היום, לא מחליפה אותן.',
      topicSuffix: 'liters',
      fields: [daySelect(), h('label', {}, 'שעת התחלה', h('input', { type: 'time', name: 'start', value: '05:00' })), tapRows(count, 99, 'ליטר')],
      compute(f) {
        const start = parseTime(f.start.value);
        if (start == null) return { error: 'בחר שעת התחלה' };
        if (start < EARLIEST) return { error: EARLY_ERROR };
        if (start > LATEST_END) return { error: 'תוכנית ליטרים יכולה להתחיל עד 23:00.' };
        const r = readTaps(f, count, 99, 'ליטרים');
        if (r.error) return r;
        const lines = [`התחלה ב־${hm(start)}`, ...r.items.map(x => `${tapName(x.tap)}: ${x.v} ליטר`)];
        const payload = `d${f.day.value}s${Math.floor(start / 60)}:${pad2(start % 60)}` + r.items.map(x => `t${x.tap}:${x.v}`).join('') + 'E';
        return { payload, lines };
      },
    }));

    const rangeRow = i => h('div', { class: 'range-row' },
      h('span', { class: 'muted small', text: `טווח ${i}` }),
      h('label', {}, 'מ־', h('input', { type: 'time', name: `s${i}` })),
      h('label', {}, 'עד', h('input', { type: 'time', name: `e${i}` })));

    host.append(programCard({
      title: 'תוכנית לברז לפי שעות',
      desc: 'ברז אחד, עד שלושה טווחי זמן ביום.',
      topicSuffix: 'tap',
      fields: [
        daySelect(),
        h('label', {}, 'ברז', h('select', { name: 'tap' }, Array.from({ length: count }, (_, i) =>
          h('option', { value: String(i + 1), text: tapName(i + 1) })))),
        rangeRow(1), rangeRow(2), rangeRow(3),
      ],
      compute(f) {
        const ranges = [];
        for (let i = 1; i <= 3; i++) {
          const a = f[`s${i}`].value, b = f[`e${i}`].value;
          if (!a && !b) continue;
          const sa = parseTime(a), sb = parseTime(b);
          if (sa == null || sb == null) return { error: `טווח ${i}: מלא גם שעת התחלה וגם שעת סיום` };
          if (sb <= sa) return { error: `טווח ${i}: שעת הסיום חייבת להיות אחרי ההתחלה` };
          if (sa < EARLIEST) return { error: `טווח ${i}: ${EARLY_ERROR}` };
          if (sb > LATEST_TAP_END) return { error: `טווח ${i}: ההשקיה חייבת להסתיים עד 23:30.` };
          ranges.push([sa, sb]);
        }
        if (!ranges.length) return { error: 'הזן לפחות טווח זמן אחד' };
        ranges.sort((x, y) => x[0] - y[0]);
        for (let i = 1; i < ranges.length; i++) {
          if (ranges[i][0] < ranges[i - 1][1]) return { error: 'יש טווחים חופפים' };
        }
        const tap = Number(f.tap.value);
        const lines = ranges.map(([a, b]) => `${tapName(tap)}: ${hmRange(a, b)}`);
        const payload = `d${f.day.value}t${tap}` + ranges.map(([a, b]) => `s${hm(a)}e${hm(b)}`).join('') + 'E';
        return { payload, lines };
      },
    }));

    if (settings.taps > PROGRAM_MAX_TAP) {
      host.append(h('p', { class: 'muted small', text: `הבקר מקבל תוכניות מרחוק רק לברזים 1–${PROGRAM_MAX_TAP}.` }));
    }
    refreshPrograms();
    renderJobs();
  }

  function refreshPrograms() {
    document.querySelectorAll('#programs .program').forEach(c => c._update && c._update());
  }

  // ---------- system pages: messages, commands ----------

  function commandButton(c) {
    return h('div', { class: 'cmd', id: c.id },
      h('div', {}, h('div', { class: 'cmd-label', text: c.label }), h('div', { class: 'muted small', text: c.desc })),
      h('button', {
        class: 'btn ' + (c.danger ? 'danger-outline' : ''), type: 'button', text: 'שלח',
        onclick: () => {
          if (c.confirm && !confirm(c.confirm)) return;
          publish('command/', c.payload, () => toast(`נשלח: ${c.label}`));
        },
      }));
  }

  function buildSystem() {
    const main = $('#commandList');
    main.innerHTML = '';
    COMMANDS.forEach(c => main.append(commandButton(c)));
    const adv = $('#advCommands');
    adv.innerHTML = '';
    ADVANCED_COMMANDS.forEach(c => adv.append(commandButton(c)));
  }

  function renderAlerts() {
    unread = 0;
    renderBadge();
    const list = $('#alertList');
    list.innerHTML = '';
    for (const [ts, msg] of data.alerts.slice().reverse()) {
      list.append(h('li', {}, h('span', { class: 'muted small', text: fmtTime(ts) }), h('span', { class: 'msg', text: msg })));
    }
    $('#alertEmpty').hidden = data.alerts.length > 0;
    $('#clearAlerts').hidden = data.alerts.length === 0;
  }

  // ---------- controller name ----------

  // The ID is the chip's; the name (box_name) is what the user calls it.
  const deviceName = () => (settings.demo ? '' : data.name || '');

  function renderName() {
    const label = $('#deviceLabel');
    if (settings.demo) return;
    label.textContent = deviceName() || settings.device || 'לא הוגדר בקר';
    label.title = deviceName() ? settings.device : '';
  }

  // ---------- water filter ----------

  // Shown only while the module is on in the controller (Filter/filter.cpp). m: 1 = reminder, 2 = flushing.
  function renderFilter() {
    const f = data.filter;
    $('#filterCard').hidden = !f;
    if (!f) return;
    const backwash = f.m === 2, run = f.run === 1;
    const [label, warn] = run ? ['שוטף עכשיו', false]
      : f.clog === 1 ? ['סתום גם אחרי 3 שטיפות', true]
      : f.due === 1 ? (backwash ? ['ימתין להשקיה ויישטף', false] : ['הגיע הזמן לנקות', true])
      : ['תקין', false];
    $('#filterState').textContent = label;
    $('#filterState').dataset.level = warn ? 'warn' : '';

    const bars = $('#filterBars');
    bars.innerHTML = '';
    const bar = (name, value, max, text) => bars.append(h('div', { class: 'filter-bar' },
      h('div', { class: 'fert-tank-head' }, h('span', { text: name }), h('span', { text })),
      h('progress', { max: String(max), value: String(Math.min(value, max)), 'aria-label': `${name}: ${text}` })));
    const one = v => v.toLocaleString('he-IL', { maximumFractionDigits: 1 });
    if (f.sl > 0) bar('מים מאז הניקוי', f.l, f.sl, `${one(f.l / 1000)} מתוך ${one(f.sl / 1000)} מ״ק`);
    if (f.sh > 0) bar('השקיה מאז הניקוי', f.min / 60, f.sh, `${one(f.min / 60)} מתוך ${f.sh} שעות`);

    // the controller sends its own local time, as if it were UTC
    const when = f.last > 0 ? new Date(f.last * 1000).toLocaleString('he-IL',
      { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'לא נרשם';
    const rows = [['אופן הפעולה', backwash ? `שטיפה אוטומטית, ${f.sec} שניות` : 'תזכורת לניקוי'], ['ניקוי אחרון', when]];
    if (f.dp > 0) rows.push(['מפסק הפרש לחץ', `מפסק ${f.dp}`]);
    if (backwash) rows.push(['מספר שטיפות', String(f.n)]);
    const facts = $('#filterFacts');
    facts.innerHTML = '';
    for (const [k, v] of rows) facts.append(h('div', {}, h('dt', { text: k }), h('dd', { text: v })));

    $('#filterFlush').hidden = !backwash || run;
    $('#filterStop').hidden = !run;
    $('#filterClean').hidden = run;
    for (const id of ['#filterFlush', '#filterStop', '#filterClean']) $(id).disabled = !isConnected();
  }

  function initFilter() {
    const send = (payload, label, question) => {
      if (question && !confirm(question)) return;
      publish('command/', payload, () => toast(`נשלח: ${label}`));
    };
    $('#filterFlush').addEventListener('click', () => send('filterflush', 'שטיפת המסנן', 'לשטוף את המסנן עכשיו?'));
    $('#filterStop').addEventListener('click', () => send('filterstop', 'הפסקת השטיפה'));
    $('#filterClean').addEventListener('click', () => send('filterclean', 'המסנן נוקה', 'לרשום שהמסנן נוקה ולהתחיל את הספירה מחדש?'));
  }

  // ---------- fertilizer ----------

  // The tab shows only for controllers that report a fertilizer state.
  function renderFertTab() {
    $('#tabFert').hidden = !data.fert;
    // blocking the module: only while it is on, and only firmware that knows the command (dis)
    const off = $('#cmdFertOff');
    if (off) off.hidden = !(data.fert && data.fert.on === 1 && data.fert.dis === 1);
  }

  function buildFert() {
    const sel = $('#fertGroupSel');
    const keep = sel.value;
    sel.innerHTML = '';
    for (let g = 0; g < FERT_GROUPS; g++) sel.append(h('option', { value: String(g), text: `קבוצה ${g}` }));
    if (keep) sel.value = keep;
  }

  function fertSend(payload, label, question) {
    if (question && !confirm(question)) return;
    publish('command/', payload, () => toast(`נשלח: ${label}. ממתין לתשובת הבקר…`));
  }

  function renderFert() {
    const f = data.fert;
    const card = $('.fert-status');
    const online = isConnected();
    if (!f) {
      $('#fertState').textContent = 'אין נתונים';
      $('#fertStateEn').textContent = '';
      $('#fertAge').textContent = '';
      $('#fertGroup').textContent = '—';
      $('#fertMode').textContent = '—';
      $('#fertTank').hidden = true;
    } else {
      const run = f.run === 1, done = f.done === 1, paused = run && f.paused === 1;
      card.dataset.run = run ? '1' : '0';
      card.dataset.paused = paused ? '1' : '0';
      let label = !f.on ? 'מודול הדישון כבוי' : paused ? 'מושהה' : (FERT_STATES[f.state] || f.name || '—');
      $('#fertState').textContent = label;
      $('#fertStateEn').textContent = f.on && f.name && f.name !== 'UNKNOWN' ? `${f.name} · ${f.report || ''}` : '';
      $('#fertAge').textContent = 'עודכן ' + ago(f.ts);
      $('#fertGroup').textContent = run || done ? String(f.group) : '—';
      $('#fertMode').textContent = run || done ? (f.manual ? 'ידנית' : 'מתוזמנת') : '—';
      const hasTank = f.tankMax > 0;
      $('#fertTank').hidden = !hasTank;
      if (hasTank) {
        const pct = Math.max(0, Math.min(100, (f.tank / f.tankMax) * 100));
        $('#fertTankBar span').style.width = pct + '%';
        $('#fertTankBar').setAttribute('aria-label', `${f.tank} מתוך ${f.tankMax} ליטר`);
        $('#fertTankText').textContent = `${f.tank} / ${f.tankMax} ליטר`;
      }
    }

    const on = !!f && f.on === 1;
    const run = on && f.run === 1, done = on && f.done === 1, paused = run && f.paused === 1;
    $('#fertStart').disabled = !online || !on || run || done;
    $('#fertGroupSel').disabled = !online || !on || run || done;
    $('#fertPause').hidden = !run || paused;
    $('#fertResume').hidden = !paused;
    $('#fertStop').hidden = !run;
    $('#fertReset').hidden = !done;
    for (const id of ['#fertPause', '#fertResume', '#fertStop', '#fertReset']) $(id).disabled = !online;
    $('#fertHint').textContent =
      !online ? 'אין חיבור לבקר.' :
      !f ? 'הבקר עוד לא דיווח על מצב הדישון.' :
      !on ? 'מודול הדישון כבוי בבקר.' :
      done ? 'הדישון הסתיים. אחרי שבדקת את הדוח בבקר, נקה אותו כדי לאפשר דישון חדש.' :
      run ? `דישון קבוצה ${f.group} פועל.` :
      'בחר קבוצת ברזים והתחל. הבקר בודק את ההגדרות לפני שהוא מתחיל.';
  }

  function setupFert() {
    $('#fertStart').addEventListener('click', () => {
      const g = $('#fertGroupSel').value;
      fertSend(`fert:${g}`, `התחלת דישון לקבוצה ${g}`, `להתחיל דישון לקבוצה ${g}?`);
    });
    $('#fertPause').addEventListener('click', () => fertSend('fertpause', 'השהיית דישון'));
    $('#fertResume').addEventListener('click', () => fertSend('fertresume', 'המשך דישון'));
    $('#fertStop').addEventListener('click', () =>
      fertSend('fertstop', 'עצירת דישון', 'לעצור את הדישון? לא ניתן להמשיך אותו אחר כך.'));
    $('#fertReset').addEventListener('click', () =>
      fertSend('fertreset', 'ניקוי דוח הדישון', 'לנקות את דוח הדישון והשגיאות בבקר?'));
  }

  // ---------- weather page ----------

  // The controller sends its local clock as if it were UTC.
  const ctrlTime = t => t * 1000 + new Date(t * 1000).getTimezoneOffset() * 60000;

  // OpenWeather condition codes
  function weatherText(id, fallback) {
    if (id >= 200 && id < 300) return 'סופת רעמים';
    if (id >= 300 && id < 400) return 'טפטוף';
    if (id === 500) return 'גשם קל';
    if (id === 501) return 'גשם';
    if (id >= 502 && id < 511) return 'גשם חזק';
    if (id >= 511 && id < 600) return 'ממטרים';
    if (id >= 600 && id < 700) return 'שלג';
    if (id === 731 || id === 751 || id === 761) return 'אבק';
    if (id >= 700 && id < 800) return 'אובך או ערפל';
    if (id === 800) return 'בהיר';
    if (id === 801) return 'מעונן קלות';
    if (id === 802) return 'מעונן חלקית';
    if (id === 803 || id === 804) return 'מעונן';
    return fallback || '';
  }

  const mm = v => `${Number(v).toFixed(1)} מ״מ`;
  const ltr = t => `\u2066${t}\u2069`;

  function renderWeatherTab() {
    const show = !!data.weather && data.weather.on === 1;
    $('#tabWeather').hidden = !show;
    if (!show && current === 'weather') go('valves');
  }

  function sensorNote([, , , points, cycles, usable, learns], need) {
    if (!learns) return 'ברז מרוחק: החיישן לא לומד ולא מבטל השקיה';
    if (cycles < need) return `לומד את קצב הייבוש (${cycles} מתוך ${need})`;
    const cal = `${points} נקודות למ״מ התאדות`;
    return usable ? `מוכן · ${cal}` : `לא מבטל: אין קריאה עדכנית או שהחיישן סומן תקול · ${cal}`;
  }

  function renderWeather() {
    const w = data.weather || {};
    const facts = (sel, rows) => {
      const host = $(sel);
      host.innerHTML = '';
      for (const [k, v] of rows) host.append(h('div', {}, h('dt', { text: k }), h('dd', { text: v })));
    };

    const n = w.now;
    $('#wxCity').textContent = w.city ? `עכשיו ב־${ltr(w.city)}` : 'מזג האוויר עכשיו';
    $('#wxAge').textContent = n ? ago(ctrlTime(n[0])) : '';
    $('#wxNow').hidden = !n;
    $('#wxEmpty').hidden = !!n;
    $('#wxEmpty').textContent = w.cfg === 0
      ? 'חסר מפתח או מיקום של OpenWeather. קבע אותם בדף מזג האוויר של הבקר.'
      : 'הבקר עוד לא קיבל נתוני מזג אוויר.';
    if (n) {
      $('#wxTemp').textContent = ltr(`${Math.round(n[1])}°`);
      $('#wxDesc').textContent = weatherText(n[5], w.desc);
    }
    facts('#wxFacts', n ? [['מרגיש כמו', ltr(`${Math.round(n[2])}°`)], ['לחות אוויר', `${n[3]}%`],
      ['רוח', `${Math.round(n[4] * 3.6)} קמ״ש`]] : []);

    const days = w.fok === 1 && Array.isArray(w.days) ? w.days : [];
    $('#wxFcAge').textContent = w.ftime ? ago(ctrlTime(w.ftime)) : '';
    $('#wxFcEmpty').hidden = days.length > 0;
    $('#wxDays').hidden = !days.length;
    facts('#wxDay', days.length && w.h24 ? [['התאדות ב־24 שעות', mm(w.h24[0])], ['גשם צפוי, לפי הסיכוי', mm(w.h24[1])]] : []);
    const body = $('#wxDays tbody');
    body.innerHTML = '';
    const d0 = new Date();
    const today = Math.floor((Date.now() - d0.getTimezoneOffset() * 60000) / 86400000);
    for (const [day, lo, hi, et, rain, pop] of days) {
      const name = day === today ? 'היום' : day === today + 1 ? 'מחר' : DAYS[(day + 4) % 7]; // 1/1/1970 = Thursday
      body.append(h('tr', {}, h('th', { scope: 'row', text: name }), h('td', { text: ltr(`${lo}°–${hi}°`) }),
        h('td', { text: rain > 0 ? `${mm(rain)} (${pop}%)` : 'אין' }), h('td', { text: mm(et) })));
    }

    const cut = Array.isArray(w.cut) ? w.cut : null; // firmware without the option doesn't send it
    $('#wxCutCard').hidden = !cut;
    if (cut) {
      const [on, pct, max, ref, rain] = cut;
      $('#wxCut').dataset.on = on ? '1' : '0';
      $('#wxCut').textContent = !on ? 'כבוי: התוכניות פועלות במלוא הזמן. ההפעלה בדף מזג האוויר של הבקר.'
        : w.fok !== 1 ? 'פעיל, אבל אין תחזית עדכנית ולכן אין קיצור.'
          : pct > 0 ? `פעיל: השקיה שתתחיל עכשיו תקוצר ב־${pct}%` : 'פעיל: אין צורך בקיצור עכשיו';
      $('#wxCutNote').hidden = !on;
      $('#wxCutNote').textContent = `לעומת יום חם עם ${ref} מ״מ התאדות, עד ${max}%. ${rain ? 'גשם נחשב.' : 'גשם לא נחשב.'} ` +
        'בברז עם חיישן לחות זה נקבע לפי סימון החיישן, ולכן הקיצור שם יכול להיות שונה.';
    }

    const mode = $('#wxMode');
    mode.dataset.on = w.dec ? '1' : '0';
    mode.textContent = w.dec ? 'פעיל' : 'כבוי: התוכניות פועלות תמיד. ההפעלה בדף הלחות של הבקר.';
    const list = $('#wxSensors');
    list.innerHTML = '';
    for (const row of w.sen || []) {
      list.append(h('li', {}, h('div', {},
        h('div', { text: `חיישן ${row[0]} · ${tapName(row[1])}` }),
        h('div', { class: 'muted small', text: sensorNote(row, w.need || 2) })),
        h('span', { class: 'chip', text: row[2] ? 'שטח פתוח' : 'מקורה' })));
    }
    if (!(w.sen || []).length) list.append(h('li', { class: 'muted', text: 'אין חיישן לחות שמקושר לברז.' }));

    const skips = $('#wxSkips');
    skips.innerHTML = '';
    $('#wxSkipsEmpty').hidden = data.skips.length > 0;
    for (const [t, tap, sen, now, predicted, limit, hours] of data.skips.slice().reverse()) {
      skips.append(h('li', {}, h('span', { text: `${tapName(tap)} · ${ltr(fmtTime(ctrlTime(t)))}` }),
        h('span', { class: 'muted small', text: `חיישן ${sen}: הקריאה הייתה ${now} והתחזית הייתה עד ${predicted} תוך ${hours} שעות, מתחת לסף ${limit}.` })));
    }
  }

  function renderBadge() {
    document.querySelectorAll('.alert-badge').forEach(b => {
      b.hidden = unread === 0;
      b.textContent = unread > 9 ? '9+' : String(unread);
    });
  }

  function renderConn() {
    const online = isConnected();
    document.querySelectorAll('#commandList button, #advCommands button').forEach(b => { b.disabled = !online; });
    refreshPrograms();
    document.querySelectorAll('.job-del, .job-day-del').forEach(b => { b.disabled = !online; });
    const cut = online && controllerOnline() === false;
    $('#ctrlOffline').hidden = !cut;
    $('#conn').dataset.ctrl = cut ? 'off' : '';
    if (cut) {
      $('#ctrlOffline').textContent = 'הבקר מנותק מהאינטרנט. התוכניות ממשיכות לפעול בו, אבל פקודות מהאפליקציה לא יגיעו עד שיתחבר.';
      $('#connText').textContent = 'הבקר מנותק';
    } else if ($('#conn').dataset.state === 'on') {
      $('#connText').textContent = 'מחובר';
    } else if ($('#conn').dataset.state === 'demo') {
      $('#connText').textContent = 'הדגמה';
    }
    if (current === 'fert') renderFert();
  }

  // ---------- publish ----------

  function publish(suffix, payload, done) {
    if (!client || !isConnected()) { toast('אין חיבור לברוקר', true); return; }
    client.publish(`${settings.device}/${suffix}`, payload, { qos: 1, retain: false }, err => {
      if (err) toast('השליחה נכשלה: ' + (err.message || err), true);
      else done && done();
    });
  }

  // ---------- navigation ----------

  function go(page) {
    if (!PAGE_TITLES[page]) page = 'valves';
    if (page === 'ec' && !ecOn()) page = 'sensors';
    current = page;
    document.querySelectorAll('.page').forEach(p => { p.hidden = p.dataset.page !== page; });
    document.querySelectorAll('.tabbar button').forEach(b => {
      if (b.dataset.page === (PARENT_TAB[page] || page)) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    $('#pageTitle').textContent = PAGE_TITLES[page];
    hideTip();
    if (page === 'sensors') renderSensors();
    if (page === 'ec') renderEc();
    if (page === 'water') renderWater();
    if (page === 'system') renderAlerts();
    if (page === 'commands') renderController();
    if (page === 'fert') renderFert();
    if (page === 'weather') renderWeather();
    if (page === 'programs') renderJobs();
    window.scrollTo(0, 0);
  }

  function init() {
    document.querySelectorAll('.tabbar button, .subtabs button').forEach(b =>
      b.addEventListener('click', () => { location.hash = b.dataset.page === 'valves' ? '' : b.dataset.page; go(b.dataset.page); }));
    window.addEventListener('hashchange', () => go(location.hash.slice(1)));
    $('#clearAlerts').addEventListener('click', () => {
      if (!confirm('למחוק את כל ההודעות מהמכשיר הזה?')) return;
      data.alerts = [];
      data.alertsClearedAt = Date.now(); // so the server's copy doesn't bring them back
      save();
      renderAlerts();
    });
    setupFert();
    initFilter();
    $('#ctrlRefresh').addEventListener('click', () => command('getstate', 'בקשת מצב עדכני'));
    // refresh "x minutes ago" labels
    setInterval(() => {
      if (current === 'sensors') renderSensors();
      if (current === 'ec') renderEc();
      if (current === 'fert') renderFert();
      if (current === 'weather') renderWeather();
    }, 60000);
  }

  // Called by app.js whenever the device or connection settings change.
  function onStart() {
    unread = 0;
    onConnect();
    load();
    renderTapNames();
    if (settings.demo && !data.flow.length && !Object.keys(data.moisture).length) seedDemo();
    buildPrograms();
    buildSystem();
    buildFert();
    renderFertTab();
    renderWeatherTab();
    renderEcTab();
    renderName();
    renderBadge();
    go(location.hash.slice(1));
  }

  // A week of made-up history so the demo pages are not empty.
  function seedDemo() {
    const now = Date.now();
    for (let d = 6; d >= 0; d--) {
      for (let tap = 1; tap <= Math.min(settings.taps, 4); tap++) {
        if (Math.random() < 0.25) continue;
        const ts = now - d * 86400000 - (3 + tap) * 3600000;
        if (ts < now) data.flow.push([ts, tap, Math.round(20 + Math.random() * 60)]);
      }
    }
    data.flow.sort((a, b) => a[0] - b[0]);
    for (let id = 1; id <= 3; id++) {
      let v = 1200 + id * 250;
      const list = (data.moisture[id] = []);
      for (let t = now - 36 * 3600000; t < now; t += 1800000) {
        v = Math.min(MOIST_MAX, Math.max(MOIST_MIN, v + (Math.random() - 0.45) * 40));
        list.push([t, Math.round(v)]);
      }
    }
    for (const id of [1, 2]) {
      const pts = [];
      for (let t = now - 20 * 86400000; t < now - 3600000; t += 3 * 3600000) {
        const d = (t - now) / 86400000;
        pts.push([t, Math.round(1100 + id * 200 + 350 * Math.sin(d / 3 + id)), Math.round(215 + 25 * Math.sin(d * 6.28)), Math.round(280 + 60 * Math.sin(d / 1.5))]);
      }
      data.ec[id] = { last: null, pts };
    }
    data.switches['1'] = [now - 3600000, '1'];
    data.switches['2'] = [now - 7200000, '0'];
    data.alerts.push([now - 5400000, 'הודעת הדגמה מהבקר']);
    save();
  }

  return { onConnect, tapInfo, controllerTapName, command, init, onStart, onMessage, subscriptions, historyTopic, renderConn, renderName };
})();
