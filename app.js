/*
 * Parking MTL: map and interface.
 * Data: Ville de Montréal open data (signs, paid spots, snow lots, hydrants)
 * and OpenStreetMap (streets, crosswalks, hydrants, address search).
 * Depends on Leaflet, rules.js (window.Rules) and streets.js (window.Streets).
 */
(function () {
  'use strict';

  if (!window.Rules || !window.Streets) {
    // A partial update (one file missing or stale) would otherwise leave a blank map.
    document.getElementById('statusTxt').textContent = 'Mise à jour incomplète : recharge la page ou vérifie rules.js et streets.js.';
    return;
  }

  const {
    parseSign, isSignActive, isPeriodActive, inDateRange, timeOf, nextChange,
    formatHour, formatUntil, formatDuration, mtm8ToLatLng, latestSeason, classifyPanel, limitOf
  } = window.Rules;
  const Streets = window.Streets;

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  const CKAN = 'https://donnees.montreal.ca/api/3/action/';
  const RESOURCES = {
    places: '32821ddd-d893-41ff-9d02-ea94fbc6c930',
    placeRules: 'e915d611-87d1-4ae1-a127-33a98ccf84f7',
    rules: '6fb60df7-f1ef-4375-bc0f-c433040207a4',
    rulePeriods: 'bd0df28d-7813-4d27-b445-129fb214f7f7',
    periods: 'ac63b662-f3c9-4f36-960b-d47af185762b',
    signs: '7f1d4ae9-1a12-46d7-953e-6b9c18c78680',
    hydrants: '75d2f1e2-b88d-4784-87df-5e7fc1e491a9'
  };
  const OVERPASS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter'
  ];

  const DAY_MS = 864e5;
  const PAID_TYPES = new Set(['U', 'V', 'M', 'F']);
  const BANNED_TYPES = new Set(['I', 'R', 'E', 'A']);
  const STREET_ZOOM = 16, DOT_ZOOM = 15, TILE_ZOOM = 14;
  const MAX_TILES = 40;         // street tiles kept in memory
  const SIGN_REACH = 45;        // m along the street
  const SIGN_ACROSS = 20;       // m from the centre line
  const SHORT_ZONE = 15;        // m, reach of "at all times" and reserved signs
  const STREETS_VERSION = 2;    // bump when the stored street format changes

  const COLORS = { free: '#13a457', paid: '#d62b23', permit: '#6d3bd6', cleaning: '#ea7a00', banned: '#4a5057', unknown: '#9aa3ab' };
  const DRAW_ORDER = { unknown: 0, banned: 1, paid: 2, permit: 3, cleaning: 4, free: 5 };
  const LABELS = { free: 'Gratuit', paid: 'Payant', permit: 'Vignette requise', cleaning: 'Nettoyage', banned: 'Interdit', unknown: 'Pas de données' };
  const THEN = { free: 'puis gratuit', paid: 'puis payant', permit: 'puis vignette', cleaning: 'puis nettoyage', banned: 'puis interdit' };
  const CLEAR_TEXT = {
    intersection: "À moins de 5 m d'une intersection",
    crosswalk: "À moins de 5 m d'un passage pour piétons",
    hydrant: "À moins de 3 m d'une borne d'incendie"
  };

  // ---------------------------------------------------------------------------
  // Helpers and storage
  // ---------------------------------------------------------------------------

  const $ = id => document.getElementById(id);
  const toNumber = v => parseFloat(String(v ?? '').replace(',', '.'));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const metersPerLng = Streets.metersPerLng;
  const inMontreal = (lat, lng) => lat > 45 && lat < 46 && lng > -74.5 && lng < -73;

  const prefs = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } }
  };

  // IndexedDB key-value stores: 'data' (city data) and 'streets' (one entry per tile).
  // Every call resolves, with undefined when storage is unavailable.
  const db = (() => {
    let opening = null;
    const open = () => opening || (opening = new Promise((resolve, reject) => {
      const req = indexedDB.open('parking-mtl', 1);
      req.onupgradeneeded = () => { req.result.createObjectStore('data'); req.result.createObjectStore('streets'); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
    const run = async (store, mode, op) => {
      try {
        const conn = await open();
        return await new Promise(resolve => {
          const req = op(conn.transaction(store, mode).objectStore(store));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(undefined);
        });
      } catch { return undefined; }
    };
    return {
      get: (store, key) => run(store, 'readonly', s => s.get(key)),
      put: (store, key, value) => run(store, 'readwrite', s => s.put(value, key)),
      remove: (store, key) => run(store, 'readwrite', s => s.delete(key)),
      clear: store => run(store, 'readwrite', s => s.clear())
    };
  })();

  // Answers from the stored copy whenever there is one, so that the map shows up at once.
  // A copy older than maxAge is refreshed in the background for the next visit.
  async function cached(key, maxAge, load) {
    const save = value => db.put('data', key, { time: Date.now(), json: JSON.stringify(value) });
    const hit = await db.get('data', key);
    let value;
    if (hit && Date.now() - hit.time < 30 * DAY_MS) {
      try { value = JSON.parse(hit.json); } catch { /* corrupted entry: reload */ }
    }
    if (value !== undefined) {
      if (Date.now() - hit.time > maxAge) setTimeout(() => load().then(save, () => {}), 15000);
      return value;
    }
    value = await load();
    setTimeout(() => save(value), 2500);
    return value;
  }

  function cleanUpStorage() {
    if (prefs.get('mtlpark.streets') !== STREETS_VERSION) { db.clear('streets'); prefs.set('mtlpark.streets', STREETS_VERSION); }
    db.remove('data', 'signs');  // replaced by the compact 'signs2'
    try { ['parkingmtl', 'parkingmtl-panneaux', 'parkingmtl-rues'].forEach(name => indexedDB.deleteDatabase(name)); } catch { /* no IndexedDB */ }
  }

  // Uniform lat/lng grid for proximity queries.
  class Grid {
    constructor(items, cell = 0.0005) {
      this.cell = cell;
      this.cells = new Map();
      for (const item of items) {
        const key = this.key(Math.floor(item.lat / cell), Math.floor(item.lng / cell));
        const list = this.cells.get(key);
        if (list) list.push(item); else this.cells.set(key, [item]);
      }
    }
    key(i, j) { return i * 1e6 + j; }  // |j| < 5e5 for any longitude here
    /** Calls visit(item) for every item in the cells overlapping the box. */
    box(south, west, north, east, visit) {
      const c = this.cell;
      for (let i = Math.floor(south / c), i1 = Math.floor(north / c); i <= i1; i++) {
        for (let j = Math.floor(west / c), j1 = Math.floor(east / c); j <= j1; j++) {
          const list = this.cells.get(i * 1e6 + j);
          if (list) for (let k = 0; k < list.length; k++) visit(list[k]);
        }
      }
    }
    around(lat, lng, meters, visit) {
      const dLat = meters / 111320, dLng = meters / metersPerLng(lat);
      this.box(lat - dLat, lng - dLng, lat + dLat, lng + dLng, visit);
    }
  }

  // ---------------------------------------------------------------------------
  // Map
  // ---------------------------------------------------------------------------

  const savedView = prefs.get('mtlpark.view');
  const map = L.map('map', { zoomControl: false, preferCanvas: true })
    .setView(savedView ? [savedView[0], savedView[1]] : [45.5205, -73.5795], savedView ? Math.max(savedView[2], STREET_ZOOM) : 17);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Ville de Montréal, AMD'
  }).addTo(map);

  // One shared canvas: a second canvas on top would swallow taps meant for the first.
  const renderer = L.canvas({ padding: 0.5, tolerance: 12 });
  const dotLayer = L.featureGroup().addTo(map);
  const streetLayer = L.featureGroup().addTo(map);
  const snowLayer = L.layerGroup().addTo(map);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const visible = Object.assign({ free: true, paid: true, permit: true, cleaning: true, banned: true, snow: true }, prefs.get('mtlpark.filters') || {});
  let customTime = null;
  let ready = false;                     // city data loaded
  let places = [], poles = [];
  let placeIndex = new Grid([]), poleIndex = new Grid([]), hydrantIndex = new Grid([]);
  let coverage = new Set();              // cells where the City has a sign inventory
  let boundaries = [0];                  // minutes of the day when some rule starts or ends
  let snowLots = null, snowSeason = '', snowOutdated = false;
  const tiles = new Map();               // tile key -> { status, bounds, data, lines, retryAt, used }
  const tileLayers = new Map();          // tile key -> { stamp, layer }

  const now = () => customTime || new Date();

  // ---------------------------------------------------------------------------
  // Status line
  // ---------------------------------------------------------------------------

  const progress = { started: 0, done: 0 };
  function track(promise) {
    progress.started++;
    updateProgress();
    return promise.finally(() => { progress.done++; updateProgress(); });
  }
  function updateProgress() {
    $('barFill').style.width = (progress.started ? progress.done / progress.started * 100 : 0) + '%';
  }

  let stickyUntil = 0;
  function setStatus(text, loading = false, sticky = false) {
    if (sticky) stickyUntil = Date.now() + 6000;
    $('statusTxt').textContent = text;
    $('bar').hidden = !loading;
    $('status').hidden = !(text || loading);
  }
  const softStatus = (text, loading) => { if (Date.now() > stickyUntil) setStatus(text, loading); };

  // ---------------------------------------------------------------------------
  // City data
  // ---------------------------------------------------------------------------

  async function datastore(resource, { fields, offset = 0, limit = 32000 } = {}) {
    const params = new URLSearchParams({ resource_id: resource, limit, offset, records_format: 'lists', sort: '_id' });
    if (fields) params.set('fields', fields.join(','));
    const res = await track(fetch(CKAN + 'datastore_search?' + params));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json.success) throw new Error('CKAN error');
    return json.result;
  }

  async function datastoreAll(resource, fields) {
    const first = await datastore(resource, { fields });
    const page = first.records.length;
    if (!page || page >= first.total) return first.records;
    const rest = [];
    for (let offset = page; offset < first.total; offset += page) rest.push(datastore(resource, { fields, offset, limit: page }));
    return first.records.concat(...(await Promise.all(rest)).map(r => r.records));
  }

  const loadPaidParking = () => cached('amd', DAY_MS, async () => {
    const [spots, placeRules, rules, rulePeriods, periods] = await Promise.all([
      datastoreAll(RESOURCES.places, ['sNoPlace', 'nPositionCentreLatitude', 'nPositionCentreLongitude', 'nTarifHoraire', 'sNomRue', 'nTarifMax']),
      datastoreAll(RESOURCES.placeRules, ['sNoEmplacement', 'sCodeAutocollant']),
      datastoreAll(RESOURCES.rules, ['Name', 'Type', 'DateDebut', 'DateFin', 'maxHeures']),
      datastoreAll(RESOURCES.rulePeriods, ['sCode', 'noPeriode', 'sDescription']),
      datastoreAll(RESOURCES.periods, ['nID', 'dtHeureDebut', 'dtHeureFin', 'bLun', 'bMar', 'bMer', 'bJeu', 'bVen', 'bSam', 'bDim'])
    ]);
    return { places: spots, placeRules, rules, rulePeriods, periods };
  });

  // About 145,000 signs, stored compactly: each distinct text once, then
  // [latitude × 1e5, longitude × 1e5, text index] for every sign.
  const loadSigns = () => cached('signs2', 3 * DAY_MS, async () => {
    const rows = await datastoreAll(RESOURCES.signs, ['Latitude', 'Longitude', 'DESCRIPTION_RPA']);
    const texts = [], ids = new Map(), coords = [];
    for (const [lat, lng, text] of rows) {
      const la = Math.round(Number(lat) * 1e5), ln = Math.round(Number(lng) * 1e5);
      if (!la || !ln) continue;
      const t = String(text || '').trim();
      let id = ids.get(t);
      if (id === undefined) { id = texts.length; texts.push(t); ids.set(t, id); }
      coords.push(la, ln, id);
    }
    return { texts, coords };
  });

  async function loadCityData() {
    setStatus('Chargement…', true);
    const [paid, signs] = await Promise.all([loadPaidParking(), loadSigns()]);
    const marks = new Set([0]);
    places = buildPlaces(paid, marks);
    poles = buildPoles(signs, marks);
    boundaries = [...marks].filter(m => m >= 0 && m < 1440).sort((a, b) => a - b);
    placeIndex = new Grid(places);
    poleIndex = new Grid(poles);
    ready = true;
    resetStreets();
    setStatus('');
    render();
  }

  // City hydrant inventory, added to the OpenStreetMap hydrants. The dataset is sometimes
  // empty while the City republishes it: an empty answer is retried the next day.
  async function loadCityHydrants() {
    let list;
    const hit = await db.get('data', 'hydrants');
    if (hit && Date.now() - hit.time < (hit.count ? 30 : 1) * DAY_MS) list = JSON.parse(hit.json);
    else {
      const head = await datastore(RESOURCES.hydrants, { limit: 0 });
      const field = re => (head.fields.find(f => re.test(f.id)) || {}).id;
      const lat = field(/^lat/i), lng = field(/^lon/i), gone = field(/abandon/i), active = field(/statut/i);
      list = [];
      if (head.total && lat && lng) {
        const fields = [lat, lng, gone, active].filter(Boolean);
        const value = (row, f) => (f ? String(row[fields.indexOf(f)] ?? '').trim() : '');
        for (const row of await datastoreAll(RESOURCES.hydrants, fields)) {
          const y = toNumber(value(row, lat)), x = toNumber(value(row, lng));
          if (/^(o|oui|y|yes|1|true|vrai)$/i.test(value(row, gone))) continue;
          if (/^(n|non|0|false|faux|inactif)$/i.test(value(row, active))) continue;
          if (inMontreal(y, x)) list.push([+y.toFixed(6), +x.toFixed(6)]);
        }
      }
      db.put('data', 'hydrants', { time: Date.now(), count: list.length, json: JSON.stringify(list) });
    }
    if (!list.length) return;
    hydrantIndex = new Grid(list.map(([lat, lng]) => ({ lat, lng })));
    resetStreets();
    scheduleRender();
  }

  const toMinutes = s => { const [h, m] = String(s || '0:0').split(':'); return Number(h) * 60 + (Number(m) || 0); };
  const toMonthDay = s => { s = String(s || '').padStart(4, '0'); return Number(s.slice(2, 4)) * 100 + Number(s.slice(0, 2)); };

  // Paid spots from the Agence de mobilité durable, each with its schedule of rules.
  function buildPlaces(data, marks) {
    const periods = new Map();
    for (const [id, start, end, ...days] of data.periods) {
      const s = toMinutes(start);
      let e = toMinutes(end);
      if (e === 0 && s > 0) e = 1440;
      periods.set(String(id), { s, e, d: days.map(v => String(v) === '1') });
      marks.add(s); marks.add(e % 1440);
    }

    const rules = new Map();
    for (const [name, type, from, to, maxHours] of data.rules) {
      rules.set(name, { type, dates: [toMonthDay(from), toMonthDay(to)], maxHours: Number(maxHours) || 0, periods: [], text: '' });
    }
    for (const [code, periodId, text] of data.rulePeriods) {
      const rule = rules.get(code);
      if (!rule) continue;
      const period = periods.get(String(periodId));
      if (period) rule.periods.push(period);
      if (text && !rule.text) rule.text = text;
    }

    const codesBySpot = new Map();
    for (const [spot, code] of data.placeRules) {
      const list = codesBySpot.get(spot);
      if (list) list.push(code); else codesBySpot.set(spot, [code]);
    }

    // Many spots share the same set of rules: build each schedule once.
    const schedules = new Map();
    const scheduleFor = codes => {
      const key = codes.slice().sort().join('|');
      let s = schedules.get(key);
      if (s) return s;
      s = { id: schedules.size, paid: [], banned: [], texts: [], maxHours: 0 };
      for (const code of codes) {
        const rule = rules.get(code);
        if (!rule) continue;
        if (rule.maxHours && (rule.type === 'P' || rule.type === 'U')) s.maxHours = Math.max(s.maxHours, rule.maxHours);
        if (PAID_TYPES.has(rule.type)) s.paid.push(rule);
        else if (BANNED_TYPES.has(rule.type)) s.banned.push(rule);
        else continue;
        if (rule.text) s.texts.push(rule.text);
      }
      s.texts = [...new Set(s.texts)];
      schedules.set(key, s);
      return s;
    };

    const out = [];
    for (const [spot, lat, lng, rate, street, maxRate] of data.places) {
      if (!Number(lat) || !Number(lng)) continue;
      out.push({ kind: 'spot', lat: Number(lat), lng: Number(lng), id: spot, rate: Number(rate) || 0, street: street || '', maxRate: Number(maxRate) || 0, schedule: scheduleFor(codesBySpot.get(spot) || []) });
    }
    return out;
  }

  const coverKey = (lat, lng) => Math.floor(lat / 0.001) * 1e6 + Math.floor(lng / 0.0014);

  // Sign poles: the signs found at the same position (to the metre), each sign parsed once per distinct text.
  function buildPoles({ texts, coords }, marks) {
    const panels = texts.map(text => {
      const panel = { text, kind: classifyPanel(text), rule: parseSign(text), limit: limitOf(text) };
      for (const [s, e] of panel.rule.ranges) { marks.add(s); marks.add(e % 1440); }
      return panel;
    });

    coverage = new Set();
    const byPosition = new Map();
    for (let k = 0; k < coords.length; k += 3) {
      const la = coords[k], ln = coords[k + 1], panel = panels[coords[k + 2]];
      coverage.add(coverKey(la / 1e5, ln / 1e5));
      if (panel.kind === 'ignore') continue;
      const key = la * 1e8 + ln;
      let pole = byPosition.get(key);
      if (!pole) byPosition.set(key, pole = { kind: 'pole', lat: la / 1e5, lng: ln / 1e5, panels: [] });
      if (!pole.panels.includes(panel)) pole.panels.push(panel);
    }

    const out = [...byPosition.values()];
    out.forEach((pole, i) => {
      pole.id = i;
      // A "except permit holders" tab turns the other restrictions on the same pole into permit zones.
      if (!pole.panels.some(p => p.kind === 'permit-tab')) return;
      const restrictive = p => p.kind === 'timed' || p.kind === 'banned';
      const asPermit = p => Object.assign({}, p, { kind: 'permit' });
      pole.panels = pole.panels.some(restrictive)
        ? pole.panels.filter(p => p.kind !== 'permit-tab').map(p => (restrictive(p) ? asPermit(p) : p))
        : pole.panels.map(p => (p.kind === 'permit-tab' ? asPermit(p) : p));
    });
    return out;
  }

  function isCovered(lat, lng) {
    const i0 = Math.floor(lat / 0.001), j0 = Math.floor(lng / 0.0014);
    for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) if (coverage.has(i * 1e6 + j)) return true;
    return false;
  }

  // ---------------------------------------------------------------------------
  // Rule evaluation
  // ---------------------------------------------------------------------------

  // Every state stays the same between two rule boundaries, so results are cached per "epoch".
  function epochOf(T) {
    let lo = 0, hi = boundaries.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (boundaries[mid] <= T.min) lo = mid; else hi = mid - 1; }
    return T.md + ':' + T.dow + ':' + boundaries[lo];
  }

  let memoCache = new Map(), memoEpoch = '';
  function memo(key, T, compute) {
    const epoch = epochOf(T);
    if (epoch !== memoEpoch) { memoCache = new Map(); memoEpoch = epoch; }
    let value = memoCache.get(key);
    if (value === undefined) { value = compute(); memoCache.set(key, value); }
    return value;
  }

  function spotState(schedule, T) {
    const inForce = rule => inDateRange(rule.dates, T.md) && rule.periods.some(p => isPeriodActive(p, T));
    if (schedule.banned.some(inForce)) return 'banned';
    const known = schedule.paid.some(rule => rule.periods.length);
    return !known || schedule.paid.some(inForce) ? 'paid' : 'free';
  }

  // `close`: the street piece is within SHORT_ZONE of the pole (corner, reserved spot…).
  function poleState(panels, T, close) {
    let state = 'free';
    for (const p of panels) {
      if (p.kind === 'limit') continue;
      if ((p.kind === 'banned' || p.kind === 'reserved') && !close) continue;
      if (!isSignActive(p.rule, T)) continue;
      if (p.kind === 'banned' || p.kind === 'reserved' || p.kind === 'timed') return 'banned';
      if (p.kind === 'cleaning') state = 'cleaning';
      else if (p.kind === 'permit' && state === 'free' && !p.rule.limit) state = 'permit';
    }
    return state;
  }

  function pieceState(piece, T) {
    if (piece.clear) return 'banned';
    if (!piece.covered) return 'unknown';
    let state = 'free';
    if (piece.pole) {
      state = poleState(piece.pole.panels, T, piece.close);
      if (state === 'banned' || state === 'cleaning') return state;
    }
    if (piece.spot) {
      const spot = spotState(piece.spot.schedule, T);
      if (spot !== 'free') return spot;
    }
    return state;
  }

  function stateAt(item, T) {
    switch (item.kind) {
      case 'piece': return pieceState(item, T);
      case 'spot': return spotState(item.schedule, T);
      case 'pole': return poleState(item.panels, T, true);
      default: return null;
    }
  }

  function stateOf(item, T) {
    switch (item.kind) {
      case 'piece': return memo('c' + item.key, T, () => pieceState(item, T));
      case 'spot': return memo('s' + item.schedule.id, T, () => spotState(item.schedule, T));
      default: return memo('p' + item.id, T, () => poleState(item.panels, T, true));
    }
  }

  const untilOf = (item, from) => nextChange(T => stateAt(item, T), from);
  const isShown = state => (state === 'unknown' ? visible.free && !freeOnly() : visible[state]);
  const filterKey = () => ['free', 'paid', 'permit', 'cleaning', 'banned'].map(k => (visible[k] ? 1 : 0)).join('');
  const freeOnly = () => visible.free && !visible.paid && !visible.permit && !visible.cleaning && !visible.banned;

  // ---------------------------------------------------------------------------
  // Streets (OpenStreetMap via Overpass, cut into street-side pieces by streets.js)
  // ---------------------------------------------------------------------------

  function tileAt(lat, lng) {
    const n = 2 ** TILE_ZOOM, r = lat * Math.PI / 180;
    return [Math.floor((lng + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
  }

  function tileBounds(x, y) {
    const n = 2 ** TILE_ZOOM, lat = t => Math.atan(Math.sinh(Math.PI * (1 - 2 * t / n))) * 180 / Math.PI;
    return [lat(y + 1), x / n * 360 - 180, lat(y), (x + 1) / n * 360 - 180];
  }

  function visibleTiles() {
    const b = map.getBounds();
    const [x0, y0] = tileAt(b.getNorth(), b.getWest());
    const [x1, y1] = tileAt(b.getSouth(), b.getEast());
    const out = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push({ key: x + ':' + y, x, y });
    return out;
  }

  // Public Overpass servers are sometimes slow: start with the one that answered last time,
  // and if it takes more than 6 s, ask the next one as well and keep the first answer.
  let overpassFirst = prefs.get('mtlpark.overpass') || 0;
  function askOverpass(query) {
    const order = OVERPASS.map((_, i) => (i + overpassFirst) % OVERPASS.length);
    const controllers = [];
    return new Promise((resolve, reject) => {
      let next = 0, failures = 0, settled = false, hedge = null;
      const finish = (ok, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(hedge);
        clearTimeout(deadline);
        controllers.forEach(c => c.abort());
        if (ok) resolve(value); else reject(value);
      };
      const launch = () => {
        if (settled || next >= order.length) return;
        const i = order[next++], controller = new AbortController();
        controllers.push(controller);
        clearTimeout(hedge);
        hedge = setTimeout(launch, 6000);
        fetch(OVERPASS[i], {
          method: 'POST',
          body: 'data=' + encodeURIComponent(query),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: controller.signal
        })
          .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
          .then(json => {
            if (!json.elements || /error/i.test(json.remark || '')) throw new Error(json.remark || 'Overpass error');
            if (!settled) { overpassFirst = i; prefs.set('mtlpark.overpass', i); }
            finish(true, json);
          })
          .catch(() => {
            if (settled) return;
            if (++failures === order.length) finish(false, new Error('Overpass unavailable'));
            else launch();
          });
      };
      const deadline = setTimeout(() => finish(false, new Error('Overpass timeout')), 30000);
      launch();
    });
  }

  const fetchStreets = async bounds => Streets.parseOverpass((await askOverpass(Streets.overpassQuery(bounds))).elements);

  // Streets are stored for 30 days; an older copy is still used while a fresh one is fetched.
  async function loadTile({ key, x, y }) {
    const tile = { status: 'loading', bounds: tileBounds(x, y), data: null, lines: null, retryAt: 0, used: 0 };
    tiles.set(key, tile);
    try {
      const hit = await db.get('streets', key);
      if (hit && hit.data) {
        tile.data = hit.data;
        if (Date.now() - hit.time > 30 * DAY_MS) fetchStreets(tile.bounds).then(data => db.put('streets', key, { time: Date.now(), data }), () => {});
      } else {
        tile.data = await fetchStreets(tile.bounds);
        db.put('streets', key, { time: Date.now(), data: tile.data });
      }
      tile.status = 'ok';
    } catch {
      tile.status = 'error';
      tile.retryAt = Date.now() + 60000;
    }
    scheduleRender();
  }

  // Street pieces must be rebuilt when the signs or the hydrants change.
  function resetStreets() {
    for (const tile of tiles.values()) tile.lines = null;
    for (const entry of tileLayers.values()) entry.stamp = '';
  }

  function buildLines(tile) {
    const [south, west, north, east] = tile.bounds, hydrants = [];
    hydrantIndex.box(south - 0.0003, west - 0.0004, north + 0.0003, east + 0.0004, h => hydrants.push([h.lat, h.lng]));
    const runs = Streets.buildSides(tile.data, tile.bounds, hydrants);
    for (const run of runs) for (const piece of run.pieces) attachSigns(piece);
    return runs;
  }

  // Links a street piece to the nearest sign pole on its side and to an adjacent paid spot.
  function attachSigns(piece) {
    piece.kind = 'piece';
    piece.pole = piece.spot = null;
    piece.close = false;
    piece.covered = true;
    if (piece.clear) { piece.key = piece.clear; return; }

    const { lat, lng, ux, uy, nx, ny, length } = piece;
    const kx = metersPerLng(lat);
    let poleScore = Infinity, poleDist = 0, spotScore = Infinity;

    poleIndex.around(lat, lng, Math.hypot(SIGN_REACH, SIGN_ACROSS), pole => {
      const ex = (pole.lng - lng) * kx, ey = (pole.lat - lat) * 111320;
      const across = ex * nx + ey * ny, along = ex * ux + ey * uy;
      if (across < 2 || across > SIGN_ACROSS || Math.abs(along) > SIGN_REACH) return;
      const score = Math.hypot(across * 0.5, along);
      if (score < poleScore) { poleScore = score; piece.pole = pole; poleDist = Math.hypot(ex, ey); }
    });

    const reach = length / 2 + 4;
    placeIndex.around(lat, lng, Math.hypot(reach, 15), spot => {
      const ex = (spot.lng - lng) * kx, ey = (spot.lat - lat) * 111320;
      const across = ex * nx + ey * ny, along = Math.abs(ex * ux + ey * uy);
      if (across < 0.5 || across > 15 || along > reach) return;
      if (along < spotScore) { spotScore = along; piece.spot = spot; }
    });

    piece.close = !!piece.pole && poleDist <= SHORT_ZONE;
    piece.covered = isCovered(lat, lng);
    piece.key = (piece.pole ? piece.pole.id : '-') + '|' + (piece.close ? 1 : 0) + '|' + (piece.spot ? piece.spot.schedule.id : '-') + '|' + (piece.covered ? 1 : 0);
  }

  const lineWeight = zoom => (zoom >= 19 ? 8 : zoom >= 18 ? 6 : zoom >= 17 ? 4.5 : 3.2);
  // Distance (m) between a street's centre line and each side's coloured line, so both stay visible at any zoom.
  const sideOffset = (zoom, cos) => (lineWeight(zoom) / 2 + 1.5) * 156543.03 * cos / 2 ** zoom;

  // One canvas polyline per run of consecutive pieces in the same state.
  function buildTileLayer(tile, T, zoom) {
    const weight = lineWeight(zoom);
    const cos0 = Math.cos((tile.bounds[0] + tile.bounds[2]) / 2 * Math.PI / 180);
    const offset = sideOffset(zoom, cos0);
    const shift = (pt, piece) => [pt[0] + piece.ny * offset / 111320, pt[1] + piece.nx * offset / (111320 * cos0)];

    const groups = [];
    for (const line of tile.lines) {
      let current = null;
      for (const piece of line.pieces) {
        const state = stateOf(piece, T);
        if (!isShown(state)) { current = null; continue; }
        if (current && current.state === state) current.points.push(shift(piece.b, piece));
        else groups.push(current = { state, points: [shift(piece.a, piece), shift(piece.b, piece)] });
      }
    }
    groups.sort((g1, g2) => DRAW_ORDER[g1.state] - DRAW_ORDER[g2.state]);

    const layer = L.featureGroup();
    for (const { state, points } of groups) {
      const unknown = state === 'unknown';
      layer.addLayer(L.polyline(points, {
        renderer,
        color: COLORS[state],
        weight: unknown ? Math.max(2, weight - 1.5) : weight,
        opacity: unknown ? 0.55 : 0.95,
        dashArray: unknown ? '3 6' : null,
        lineCap: 'butt'
      }));
    }
    return layer;
  }

  let frame = 0;
  function renderStreets(T) {
    const zoom = map.getZoom();
    const stamp = epochOf(T) + '|' + zoom + '|' + filterKey();
    const keys = new Set(), waiting = [];
    let pending = 0, failed = 0, built = 0, deferred = false;
    frame++;

    for (const t of visibleTiles()) {
      keys.add(t.key);
      let tile = tiles.get(t.key);
      if (!tile || (tile.status === 'error' && Date.now() > tile.retryAt)) { loadTile(t); tile = tiles.get(t.key); }
      tile.used = frame;
      if (tile.status !== 'ok') {
        if (tile.status === 'loading') pending++; else failed++;
        waiting.push(tile.bounds);
        continue;
      }
      // Building a tile takes a moment on a phone: one per frame keeps the map responsive.
      if (!tile.lines) {
        if (built++) { deferred = true; continue; }
        tile.lines = buildLines(tile);
      }
      let entry = tileLayers.get(t.key);
      if (!entry || entry.stamp !== stamp) {
        if (entry) streetLayer.removeLayer(entry.layer);
        entry = { stamp, layer: buildTileLayer(tile, T, zoom) };
        tileLayers.set(t.key, entry);
      }
      if (!streetLayer.hasLayer(entry.layer)) streetLayer.addLayer(entry.layer);
    }

    for (const [key, entry] of tileLayers) {
      if (keys.has(key)) continue;
      streetLayer.removeLayer(entry.layer);
      if (tileLayers.size > 16) tileLayers.delete(key);
    }
    forgetOldTiles();
    if (deferred) setTimeout(render, 16);  // next tile after the browser has painted
    return { pending, failed, waiting };
  }

  function forgetOldTiles() {
    if (tiles.size <= MAX_TILES) return;
    const old = [...tiles].filter(([, t]) => t.status !== 'loading' && t.used < frame).sort((a, b) => a[1].used - b[1].used);
    for (const [key] of old.slice(0, tiles.size - MAX_TILES)) {
      tiles.delete(key);
      const entry = tileLayers.get(key);
      if (entry) { streetLayer.removeLayer(entry.layer); tileLayers.delete(key); }
    }
  }

  function* visiblePieces() {
    for (const t of visibleTiles()) {
      const tile = tiles.get(t.key);
      if (tile && tile.lines) for (const line of tile.lines) yield* line.pieces;
    }
  }

  // Both sides of a street are a few pixels apart: pick the side closest to the tap
  // rather than the line Leaflet hit first.
  streetLayer.on('click', e => {
    const T = timeOf(now()), { lat, lng } = e.latlng;
    const cos = Math.cos(lat * Math.PI / 180), offset = sideOffset(map.getZoom(), cos);
    let best = null, bestDist = 900;  // 30 m
    for (const piece of visiblePieces()) {
      const dy = (piece.lat - lat) * 111320 + piece.ny * offset;
      const dx = (piece.lng - lng) * 111320 * cos + piece.nx * offset;
      const d = dx * dx + dy * dy;
      if (d < bestDist && isShown(stateOf(piece, T))) { bestDist = d; best = piece; }
    }
    if (best) openItem(best, stateOf(best, T), e.latlng);
  });

  // ---------------------------------------------------------------------------
  // Points (overview, and stand-in while streets load)
  // ---------------------------------------------------------------------------

  // Draws the poles and paid spots of the whole view, or only of the given areas [south, west, north, east].
  function renderDots(T, areas) {
    dotLayer.clearLayers();
    const zoom = map.getZoom(), radius = zoom >= 18 ? 6 : zoom >= 17 ? 5 : zoom >= 16 ? 4 : 3;
    const b = map.getBounds().pad(0.2), view = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
    const items = [];
    const visit = item => { const state = stateOf(item, T); if (visible[state]) items.push([item, state]); };
    for (const [s, w, n, e] of areas || [view]) {
      const box = [Math.max(s, view[0]), Math.max(w, view[1]), Math.min(n, view[2]), Math.min(e, view[3])];
      if (box[0] >= box[2] || box[1] >= box[3]) continue;
      placeIndex.box(...box, visit);
      poleIndex.box(...box, visit);
    }
    items.sort((x, y) => DRAW_ORDER[x[1]] - DRAW_ORDER[y[1]]);
    for (const [item, state] of items.slice(-9000)) {
      const dot = L.circleMarker([item.lat, item.lng], { renderer, radius, weight: 1.2, color: '#fff', fillColor: COLORS[state], fillOpacity: 1 });
      dot.item = item;
      dot.state = state;
      dotLayer.addLayer(dot);
    }
  }

  dotLayer.on('click', e => { if (e.layer && e.layer.item) openItem(e.layer.item, e.layer.state); });

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  let renderTimer = null, renderedEpoch = '';
  const scheduleRender = () => { clearTimeout(renderTimer); renderTimer = setTimeout(render, 80); };

  function render() {
    if (!ready) {
      // Fetch the streets while the city data is still loading.
      if (map.getZoom() >= STREET_ZOOM) for (const t of visibleTiles()) if (!tiles.has(t.key)) loadTile(t);
      return;
    }
    const zoom = map.getZoom(), T = timeOf(now());
    renderedEpoch = epochOf(T);

    if (zoom < STREET_ZOOM) {
      streetLayer.clearLayers();
      if (zoom < DOT_ZOOM) { dotLayer.clearLayers(); softStatus('Zoome pour voir les rues'); return; }
      renderDots(T);
      softStatus('');
      return;
    }

    // Points stand in for the streets that are not loaded yet.
    const { pending, failed, waiting } = renderStreets(T);
    if (waiting.length) renderDots(T, waiting); else dotLayer.clearLayers();
    if (pending) softStatus('Chargement des rues…', true);
    else if (failed) softStatus('Rues indisponibles : affichage par points');
    else softStatus('');
  }

  // Only redraw when a rule boundary is crossed (e.g. 9h00, 23h00), not every minute.
  setInterval(() => {
    if (!customTime && ready && epochOf(timeOf(new Date())) !== renderedEpoch) render();
  }, 30000);

  map.on('moveend', () => {
    scheduleRender();
    const c = map.getCenter();
    prefs.set('mtlpark.view', [Number(c.lat.toFixed(5)), Number(c.lng.toFixed(5)), map.getZoom()]);
  });

  // ---------------------------------------------------------------------------
  // Snow removal parking lots
  // ---------------------------------------------------------------------------

  async function loadSnowLots() {
    try {
      const res = await fetch(CKAN + 'package_show?id=stationnements-deneigement');
      const json = await res.json();
      const resource = latestSeason(json.result && json.result.resources);
      if (!resource) throw new Error('No season');
      snowSeason = (String(resource.name).match(/\d{4}\s*-\s*\d{4}/) || [''])[0].replace(/\s/g, '');
      const today = new Date();
      const seasonStart = today.getMonth() >= 6 ? today.getFullYear() : today.getFullYear() - 1;
      snowOutdated = Number(snowSeason.slice(0, 4)) < seasonStart;

      const out = await datastore(resource.id, { limit: 5000 });
      const fields = out.fields.map(f => String(f.id).toLowerCase());
      const get = (row, name) => { const i = fields.indexOf(name); return i < 0 ? '' : row[i]; };
      snowLots = [];
      for (const row of out.records) {
        let lat = toNumber(get(row, 'latitude')), lng = toNumber(get(row, 'longitude'));
        if (!(lat && lng)) {
          const x = toNumber(get(row, 'x')), y = toNumber(get(row, 'y'));
          if (x && y) [lat, lng] = mtm8ToLatLng(x, y);
        }
        if (!inMontreal(lat, lng)) continue;
        snowLots.push({
          kind: 'snow', lat, lng,
          name: get(row, 'emplacement'), hours: get(row, 'heures'), spaces: get(row, 'nbr_pla'),
          note: get(row, 'note_fr'), paid: String(get(row, 'type_pay')) === '1'
        });
      }
    } catch {
      snowLots = [];
    }
    renderSnowLots();
  }

  function renderSnowLots() {
    snowLayer.clearLayers();
    if (!visible.snow || !snowLots) return;
    for (const lot of snowLots) {
      const icon = L.divIcon({ className: '', html: `<div class="snowpin${lot.paid ? ' paid' : ''}">P</div>`, iconSize: [24, 24], iconAnchor: [12, 12] });
      L.marker([lot.lat, lot.lng], { icon, keyboard: false }).on('click', () => openItem(lot)).addTo(snowLayer);
    }
  }

  // ---------------------------------------------------------------------------
  // Popups
  // ---------------------------------------------------------------------------

  const money = cents => (cents / 100).toFixed(2).replace('.', ',') + ' $';
  const PARK_BUTTON = '<button class="park" data-act="park">Je me stationne ici</button>';
  const readableSign = t => t.replace(/^\\\s*P\b\s*/i, 'Stationnement interdit ').replace(/^\\\s*A\b\s*/i, 'Arrêt interdit ');
  const badge = state => `<span class="badge" style="background:${COLORS[state]}">${esc(LABELS[state])}</span>`;

  function untilHtml(item) {
    const from = now(), change = untilOf(item, from);
    if (!change.from || change.from === 'unknown') return '';
    if (!change.at) return '<div class="until">En tout temps</div>';
    return `<div class="until">Jusqu'à ${formatUntil(change.at, from)} (dans ${formatDuration(change.at - from)}), ${THEN[change.to] || ''}</div>`;
  }

  function directions(item) {
    const ll = item.lat.toFixed(6) + ',' + item.lng.toFixed(6);
    return '<div class="go">'
      + `<a href="https://maps.apple.com/?daddr=${ll}" target="_blank" rel="noopener">Plans</a>`
      + `<a class="alt" href="https://www.google.com/maps/dir/?api=1&destination=${ll}" target="_blank" rel="noopener">Google Maps</a>`
      + '</div>';
  }

  function spotDetails(spot) {
    const parts = [];
    if (spot.rate) parts.push(money(spot.rate) + '/h');
    if (spot.maxRate) parts.push('max ' + money(spot.maxRate) + '/jour');
    if (spot.schedule.maxHours) parts.push('max ' + spot.schedule.maxHours + ' h');
    return (parts.length ? `<div>${esc(parts.join(' · '))}</div>` : '')
      + spot.schedule.texts.map(t => `<div class="sign">${esc(t)}</div>`).join('');
  }

  function poleDetails(panels, close) {
    return panels
      .filter(p => close || (p.kind !== 'banned' && p.kind !== 'reserved'))
      .map(p => `<div class="sign">${esc(readableSign(p.text))}${p.kind === 'limit' && p.limit ? ` <span class="muted">(max ${esc(p.limit)})</span>` : ''}</div>`)
      .join('');
  }

  function itemHtml(item, state) {
    let html = '<div class="card">' + badge(state) + untilHtml(item);
    if (item.kind === 'piece') {
      html += `<h4>${esc(item.way.name || 'Rue')}</h4>`;
      if (item.clear) {
        html += `<div class="sign">${CLEAR_TEXT[item.clear]}</div>`
          + '<div class="muted">Interdit même sans panneau (Code de la sécurité routière). Distance estimée.</div>';
      } else {
        if (state === 'unknown') html += '<div class="muted">Aucun panneau répertorié dans ce secteur.</div>';
        if (item.spot) html += spotDetails(item.spot);
        if (item.pole) html += poleDetails(item.pole.panels, item.close);
        else if (state === 'free') html += '<div class="muted">Aucun panneau à proximité</div>';
      }
    } else if (item.kind === 'spot') {
      html += `<h4>${esc(item.street || 'Parcomètre')}</h4>` + spotDetails(item);
    } else {
      html += '<h4>Panneaux</h4>' + poleDetails(item.panels, true);
    }
    return html + directions(item) + PARK_BUTTON + '<div class="warn">Vérifie toujours la signalisation sur place.</div></div>';
  }

  function snowLotHtml(lot) {
    const meta = [lot.hours, lot.spaces ? lot.spaces + ' places' : ''].filter(Boolean);
    return '<div class="card">'
      + `<span class="badge" style="background:${lot.paid ? '#5a6b85' : '#1667d9'}">Déneigement · ${lot.paid ? 'payant' : 'gratuit'}</span>`
      + `<h4>${esc(lot.name || 'Stationnement')}</h4>`
      + `<div>${esc(meta.join(' · '))}</div>`
      + (lot.note ? `<div class="sign">${esc(lot.note)}</div>` : '')
      + (snowSeason ? `<div class="warn">Liste ${esc(snowSeason)}${snowOutdated ? ' (nouvelle liste pas encore publiée)' : ''}</div>` : '')
      + directions(lot) + PARK_BUTTON + '</div>';
  }

  const popupOptions = () => ({ maxWidth: 300, autoPanPaddingTopLeft: [10, 80], autoPanPaddingBottomRight: [10, $('sheet').offsetHeight + 16] });
  let selected = null;

  function openItem(item, state, at) {
    foldSheet();
    selected = item;
    const content = item.kind === 'snow' ? snowLotHtml(item) : itemHtml(item, state || stateOf(item, timeOf(now())));
    L.popup(popupOptions()).setLatLng(at || [item.lat, item.lng]).setContent(content).openOn(map);
  }

  // ---------------------------------------------------------------------------
  // Bottom sheet: 'mini' (title only), 'compact' (filters) or 'open' (everything).
  // Swipe it, tap the handle or the arrow, or touch the map to fold it.
  // ---------------------------------------------------------------------------

  const SHEET_STATES = ['mini', 'compact', 'open'];
  const sheet = $('sheet');
  let sheetState = 'compact';

  function setSheet(state) {
    sheetState = state;
    sheet.classList.toggle('open', state === 'open');
    sheet.classList.toggle('mini', state === 'mini');
    $('grab').setAttribute('aria-expanded', String(state !== 'mini'));
    $('foldBtn')?.setAttribute('aria-label', state === 'mini' ? 'Afficher le menu' : 'Masquer le menu');
    if (state === 'open') return;
    sheet.scrollTop = 0;
    prefs.set('mtlpark.sheet', state);
  }
  const stepSheet = steps => setSheet(SHEET_STATES[Math.max(0, Math.min(2, SHEET_STATES.indexOf(sheetState) + steps))]);
  const foldSheet = () => { if (sheetState === 'open') setSheet('compact'); };

  // Pulling down from the top drags the sheet along; letting go far enough folds it one step (two for a long pull).
  let drag = null;
  sheet.addEventListener('touchstart', e => {
    drag = e.touches.length === 1 && !e.target.closest('input')
      ? { y: e.touches[0].clientY, dy: 0, pull: !!e.target.closest('.grab') || sheet.scrollTop <= 0 }
      : null;
  }, { passive: true });

  sheet.addEventListener('touchmove', e => {
    if (!drag) return;
    drag.dy = e.touches[0].clientY - drag.y;
    if (drag.pull && drag.dy > 0 && sheetState !== 'mini') {
      e.preventDefault();
      sheet.classList.add('dragging');
      sheet.style.transform = `translateY(${drag.dy}px)`;
    } else if (sheetState !== 'open' && drag.dy < 0) {
      e.preventDefault();
    }
  }, { passive: false });

  function endDrag() {
    if (!drag) return;
    const { dy, pull } = drag;
    drag = null;
    if (pull && dy > 60 && sheetState !== 'mini') {
      stepSheet(dy > 240 ? -2 : -1);
      sheet.style.transform = '';
      requestAnimationFrame(() => sheet.classList.remove('dragging'));
      return;
    }
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (dy < -40 && sheetState !== 'open') stepSheet(1);
  }
  sheet.addEventListener('touchend', endDrag);
  sheet.addEventListener('touchcancel', endDrag);

  $('grab').addEventListener('click', () => setSheet(sheetState === 'compact' ? 'mini' : 'compact'));
  // Optional chaining: these buttons are missing if an older index.html is still cached.
  $('foldBtn')?.addEventListener('click', () => setSheet(sheetState === 'mini' ? 'compact' : 'mini'));
  $('moreBtn')?.addEventListener('click', () => setSheet('open'));
  sheet.addEventListener('click', e => { if (sheetState === 'mini' && !e.target.closest('button')) setSheet('compact'); });
  $('map').addEventListener('pointerdown', foldSheet);
  if (prefs.get('mtlpark.sheet') === 'mini') setSheet('mini');

  // ---------------------------------------------------------------------------
  // Filters and time
  // ---------------------------------------------------------------------------

  function syncFilters() {
    for (const chip of document.querySelectorAll('.chip[data-cat]')) chip.setAttribute('aria-pressed', String(!!visible[chip.dataset.cat]));
    $('freeOnly').checked = freeOnly();
    prefs.set('mtlpark.filters', visible);
  }

  $('chips').addEventListener('click', e => {
    const chip = e.target.closest('.chip[data-cat]');
    if (!chip) return;
    const key = chip.dataset.cat;
    visible[key] = !visible[key];
    syncFilters();
    map.closePopup();
    if (key === 'snow') renderSnowLots(); else render();
  });

  $('freeOnly').addEventListener('change', e => {
    visible.free = true;
    visible.paid = visible.permit = visible.cleaning = visible.banned = !e.target.checked;
    syncFilters();
    map.closePopup();
    render();
  });

  const pad = n => String(n).padStart(2, '0');
  const WEEKDAYS = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];

  function syncClock() {
    const d = now();
    $('whenTxt').textContent = customTime
      ? `${WEEKDAYS[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1} · ${d.getHours()}h${pad(d.getMinutes())}`
      : 'Maintenant';
    $('whenBtn').classList.toggle('custom', !!customTime);
    if (document.activeElement !== $('dt')) {
      $('dt').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }

  function setTime(date) {
    customTime = date;
    syncClock();
    map.closePopup();
    render();
  }

  $('whenBtn').addEventListener('click', () => { setSheet('open'); setTimeout(() => $('dt').focus(), 50); });
  $('dt').addEventListener('change', e => { const d = new Date(e.target.value); if (!isNaN(d)) setTime(d); });
  $('nowBtn').addEventListener('click', () => setTime(null));

  // ---------------------------------------------------------------------------
  // Location and nearest free spot
  // ---------------------------------------------------------------------------

  let positionMarker = null;

  function getPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Geolocation unavailable'));
      navigator.geolocation.getCurrentPosition(
        p => resolve([p.coords.latitude, p.coords.longitude]),
        reject,
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
      );
    });
  }

  function showPosition(ll) {
    if (positionMarker) { positionMarker.setLatLng(ll); return; }
    positionMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18] }), interactive: false }).addTo(map);
  }

  $('locate').addEventListener('click', async () => {
    $('locate').classList.add('busy');
    try {
      const ll = await getPosition();
      showPosition(ll);
      map.setView(ll, Math.max(map.getZoom(), 17));
    } catch (err) {
      setStatus(err && err.code === 1 ? 'Localisation refusée' : 'Position introuvable', false, true);
    }
    $('locate').classList.remove('busy');
  });

  // Searches the loaded street pieces first, then paid spots and poles.
  function nearest(ll, accept, maxMeters) {
    const cos = Math.cos(ll[0] * Math.PI / 180);
    let best = null, bestDist = Infinity;
    const consider = item => {
      const dx = (item.lng - ll[1]) * cos, dy = item.lat - ll[0], d = dx * dx + dy * dy;
      if (d < bestDist && accept(item)) { bestDist = d; best = item; }
    };
    for (const tile of tiles.values()) if (tile.lines) for (const line of tile.lines) line.pieces.forEach(consider);
    if (!best) { places.forEach(consider); poles.forEach(consider); }
    const meters = Math.sqrt(bestDist) * 111320;
    return best && (!maxMeters || meters <= maxMeters) ? { item: best, meters } : null;
  }

  const distance = m => (m < 1000 ? Math.max(10, Math.round(m / 10) * 10) + ' m' : (m / 1000).toFixed(1).replace('.', ',') + ' km');

  $('nearBtn').addEventListener('click', async () => {
    if (!ready) { setStatus('Chargement…', true); return; }
    $('nearBtn').disabled = true;
    let ll, fromGps = true;
    try { ll = await getPosition(); showPosition(ll); } catch { const c = map.getCenter(); ll = [c.lat, c.lng]; fromGps = false; }
    const T = timeOf(now());
    const found = nearest(ll, item => stateOf(item, T) === 'free');
    $('nearBtn').disabled = false;
    if (!found) { setStatus('Aucune place gratuite trouvée', false, true); return; }
    map.setView([found.item.lat, found.item.lng], Math.max(map.getZoom(), 17));
    openItem(found.item, 'free');
    setStatus(`Gratuit à ${distance(found.meters)} ${fromGps ? 'de toi' : 'du centre de la carte'}`, false, true);
  });

  // ---------------------------------------------------------------------------
  // My car
  // ---------------------------------------------------------------------------

  const CAR_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="M5 11l1.5-4.5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5L19 11h1a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1v1.5a1.5 1.5 0 0 1-3 0V18H8v1.5a1.5 1.5 0 0 1-3 0V18H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1h1zm2.1 0h9.8l-1.1-3.4a1 1 0 0 0-.9-.6H9.1a1 1 0 0 0-.9.6L7.1 11zM7 15.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm10 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z"/></svg>';

  // Saved cars from older versions used other field names.
  function migrateCar(saved) {
    if (!saved || !('st' in saved)) return saved;
    const renamed = { pay: 'paid', srrr: 'permit', clean: 'cleaning', ban: 'banned', nodata: 'unknown' };
    const { st, next, ...rest } = saved;
    return Object.assign(rest, { state: renamed[st] || st, next: renamed[next] || next });
  }

  let car = migrateCar(prefs.get('mtlpark.car'));
  let carMarker = null;

  function placeName(item) {
    if (!item) return 'Ma position';
    switch (item.kind) {
      case 'piece': return item.way.name || 'Rue';
      case 'spot': return item.street || 'Parcomètre';
      case 'snow': return item.name || 'Stationnement déneigement';
      default: return "Près d'un panneau";
    }
  }

  function parkAt(item, ll) {
    const parkedAt = new Date();
    const change = item && item.kind !== 'snow' ? untilOf(item, parkedAt) : null;
    const state = change && change.from !== 'unknown' ? change.from : null;
    car = {
      lat: ll ? ll[0] : item.lat,
      lng: ll ? ll[1] : item.lng,
      label: placeName(item),
      saved: parkedAt.getTime(),
      state,
      until: state && change.at ? change.at.getTime() : null,
      next: state ? change.to : null
    };
    prefs.set('mtlpark.car', car);
    renderCar();
    openCar();
  }

  function renderCar() {
    if (carMarker) { map.removeLayer(carMarker); carMarker = null; }
    $('carBtn').textContent = car ? 'Mon auto' : 'Marquer mon auto';
    if (!car) return;
    const icon = L.divIcon({ className: '', html: `<div class="carpin">${CAR_ICON}</div>`, iconSize: [32, 32], iconAnchor: [16, 16] });
    carMarker = L.marker([car.lat, car.lng], { icon, zIndexOffset: 1000, keyboard: false, title: 'Mon auto' }).on('click', openCar).addTo(map);
  }

  function carHtml() {
    const t = Date.now();
    let html = `<div class="card"><h4>Mon auto</h4><div>${esc(car.label)} · depuis ${formatHour(new Date(car.saved))}</div>`;
    if (car.state && car.until) {
      html += car.until <= t
        ? `<div class="until late">Règle changée à ${formatHour(new Date(car.until))}${car.next ? ' : ' + LABELS[car.next].toLowerCase() : ''}</div>`
        : `<div class="until">${esc(LABELS[car.state])} jusqu'à ${formatUntil(new Date(car.until), new Date())} (dans ${formatDuration(car.until - t)})</div>`;
    } else if (car.state) {
      html += `<div class="until">${esc(LABELS[car.state])} en tout temps</div>`;
    } else {
      html += '<div class="warn">Aucune règle connue ici, vérifie les panneaux.</div>';
    }
    const ll = car.lat.toFixed(6) + ',' + car.lng.toFixed(6);
    return html + '<div class="go">'
      + (car.until && car.until > t ? '<button data-act="ics">Rappel</button>' : '')
      + `<a class="alt" href="https://maps.apple.com/?daddr=${ll}" target="_blank" rel="noopener">Y aller</a>`
      + '<button class="alt" data-act="unpark">Effacer</button></div></div>';
  }

  function openCar() {
    if (!car) return;
    foldSheet();
    selected = null;
    map.setView([car.lat, car.lng], Math.max(map.getZoom(), 16));
    L.popup(popupOptions()).setLatLng([car.lat, car.lng]).setContent(carHtml()).openOn(map);
  }

  // Calendar event ending when the rule changes, with an alert 30 minutes before.
  function downloadReminder() {
    const stamp = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const text = s => String(s).replace(/[\\,;]/g, m => '\\' + m);
    const end = new Date(car.until), start = new Date(car.until - 30 * 60000);
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Parking MTL//FR', 'BEGIN:VEVENT',
      'UID:' + car.saved + '@parking-mtl', 'DTSTAMP:' + stamp(new Date()), 'DTSTART:' + stamp(start), 'DTEND:' + stamp(end),
      "SUMMARY:Déplacer l'auto", 'LOCATION:' + text(car.label),
      'DESCRIPTION:' + text(`${LABELS[car.state]} jusqu'à ${formatHour(end)}${car.next ? ', ' + (THEN[car.next] || '') : ''}`),
      'BEGIN:VALARM', 'ACTION:DISPLAY', "DESCRIPTION:Déplacer l'auto", 'TRIGGER:PT0M', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR'
    ].join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
    link.download = 'deplacer-auto.ics';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => { URL.revokeObjectURL(link.href); link.remove(); }, 2000);
  }

  $('carBtn').addEventListener('click', async () => {
    if (car) { openCar(); return; }
    $('carBtn').disabled = true;
    try {
      const ll = await getPosition();
      showPosition(ll);
      const found = nearest(ll, () => true, 30);
      parkAt(found ? found.item : null, ll);
    } catch {
      setStatus('Touche une rue puis « Je me stationne ici »', false, true);
    }
    $('carBtn').disabled = false;
  });

  // Buttons inside popups. Capture phase: Leaflet stops click propagation in popups.
  document.addEventListener('click', e => {
    const button = e.target.closest('[data-act]');
    if (!button) return;
    switch (button.dataset.act) {
      case 'park': if (selected) parkAt(selected); break;
      case 'unpark': car = null; prefs.set('mtlpark.car', null); renderCar(); map.closePopup(); break;
      case 'ics': if (car) downloadReminder(); break;
    }
  }, true);

  // ---------------------------------------------------------------------------
  // Address search (Nominatim)
  // ---------------------------------------------------------------------------

  const results = $('results');
  const hideResults = () => results.classList.remove('show');

  $('searchForm').addEventListener('submit', async e => {
    e.preventDefault();
    const q = $('q').value.trim();
    if (!q) return;
    $('q').blur();
    results.innerHTML = '<div class="none">Recherche…</div>';
    results.classList.add('show');
    try {
      const params = new URLSearchParams({ format: 'jsonv2', q, countrycodes: 'ca', viewbox: '-73.99,45.71,-73.47,45.40', bounded: '1', limit: '6', 'accept-language': 'fr' });
      const list = await (await fetch('https://nominatim.openstreetmap.org/search?' + params)).json();
      results.innerHTML = list.length ? '' : '<div class="none">Aucun résultat</div>';
      for (const place of list) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = place.display_name.replace(/, (Québec|Canada).*$/, '');
        button.addEventListener('click', () => { hideResults(); map.setView([Number(place.lat), Number(place.lon)], 17); });
        results.appendChild(button);
      }
    } catch {
      results.innerHTML = '<div class="none">Recherche indisponible</div>';
    }
  });

  map.on('click', hideResults);
  sheet.addEventListener('pointerdown', hideResults);
  $('q').addEventListener('input', () => { if (!$('q').value) hideResults(); });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    hideResults();
    foldSheet();
  });

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  function init() {
    cleanUpStorage();
    syncFilters();
    syncClock();
    renderCar();
    render();
    loadSnowLots();
    loadCityData().then(() => loadCityHydrants().catch(() => {}), err => {
      console.error(err);
      $('statusTxt').innerHTML = 'Données indisponibles <button class="btn primary" id="retry">Réessayer</button>';
      $('bar').hidden = true;
      $('status').hidden = false;
      $('retry').addEventListener('click', () => loadCityData().catch(() => setStatus('Toujours indisponible')));
    });
  }

  init();
})();
