/*
 * Parking MTL: map and UI.
 * Data: Ville de Montréal open data (signs, paid spots, snow lots) and OpenStreetMap (streets, search).
 */
(function () {
  'use strict';

  const {
    parseSign, isSignActive, isPeriodActive, inDateRange, timeOf, nextChange,
    formatHour, formatUntil, formatDuration, mtm8ToLatLng, latestSeason, classifyPanel, limitOf
  } = window.Rules;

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
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
  ];
  const DAY_MS = 864e5;
  const PAID_TYPES = new Set(['U', 'V', 'M', 'F']);
  const BANNED_TYPES = new Set(['I', 'R', 'E', 'A']);
  const STREET_ZOOM = 16, DOT_ZOOM = 15, TILE_ZOOM = 14;
  const PIECE_LENGTH = 20;      // m, street side segment length
  const SIGN_REACH = 45;        // m along the street
  const SHORT_ZONE = 15;        // m, reach of "at all times" and reserved signs
  const CELL = 0.0005;          // spatial index cell, degrees

  // Parking bans that apply without any sign (Code de la sécurité routière), in metres.
  const INTERSECTION_CLEARANCE = 5;  // from the curb of the crossing street
  const CROSSWALK_CLEARANCE = 6.5;   // from the crosswalk centre: 5 m + half its width
  const HYDRANT_CLEARANCE = 3;
  const CLEAR_ORDER = ['intersection', 'crosswalk', 'hydrant'];
  const CLEAR_TEXT = {
    intersection: "À moins de 5 m d'une intersection",
    crosswalk: "À moins de 5 m d'un passage pour piétons",
    hydrant: "À moins de 3 m d'une borne d'incendie"
  };
  const PARKING_TYPES = new Set(['residential', 'tertiary', 'secondary', 'primary', 'unclassified', 'living_street']);
  // Roads fetched only to detect intersections.
  const STREET_TYPES = [...PARKING_TYPES, 'trunk', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link', 'motorway_link'].join('|');
  const HALF_WIDTH = { trunk: 10, primary: 9, secondary: 7, tertiary: 6, residential: 5, unclassified: 5, living_street: 3.5 };
  const STREETS_VERSION = 2;    // bump when the cached street format changes

  const COLORS = { free: '#13a457', paid: '#d62b23', permit: '#6d3bd6', cleaning: '#ea7a00', banned: '#4a5057', unknown: '#9aa3ab' };
  const DRAW_ORDER = { unknown: 0, banned: 1, paid: 2, permit: 3, cleaning: 4, free: 5 };
  const LABELS = { free: 'Gratuit', paid: 'Payant', permit: 'Vignette requise', cleaning: 'Nettoyage', banned: 'Interdit', unknown: 'Pas de données' };
  const THEN = { free: 'puis gratuit', paid: 'puis payant', permit: 'puis vignette', cleaning: 'puis nettoyage', banned: 'puis interdit' };

  // ---------------------------------------------------------------------------
  // Helpers and storage
  // ---------------------------------------------------------------------------

  const $ = id => document.getElementById(id);
  const toNumber = v => parseFloat(String(v ?? '').replace(',', '.'));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const prefs = {
    get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } }
  };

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
      clear: store => run(store, 'readwrite', s => s.clear())
    };
  })();
  if (prefs.get('mtlpark.streets') !== STREETS_VERSION) { db.clear('streets'); prefs.set('mtlpark.streets', STREETS_VERSION); }
  try { ['parkingmtl', 'parkingmtl-panneaux', 'parkingmtl-rues'].forEach(n => indexedDB.deleteDatabase(n)); } catch { /* no IndexedDB */ }

  async function cached(key, maxAge, load) {
    const hit = await db.get('data', key);
    if (hit && Date.now() - hit.time < maxAge) {
      try { return JSON.parse(hit.json); } catch { /* corrupted entry: reload */ }
    }
    const value = await load();
    setTimeout(() => db.put('data', key, { time: Date.now(), json: JSON.stringify(value) }), 2500);
    return value;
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
  let ready = false;
  let places = [], poles = [];
  let placeIndex = new Map(), poleIndex = new Map(), hydrantIndex = new Map(), coverage = new Set();
  let boundaries = [0];
  let snowLots = null, snowSeason = '', snowOutdated = false;
  const tiles = new Map();       // OSM tile key -> { status, bounds, data, lines, retryAt }
  const tileLayers = new Map();  // OSM tile key -> { stamp, layer }

  const now = () => customTime || new Date();

  // ---------------------------------------------------------------------------
  // Status bar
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
    const [places, placeRules, rules, rulePeriods, periods] = await Promise.all([
      datastoreAll(RESOURCES.places, ['sNoPlace', 'nPositionCentreLatitude', 'nPositionCentreLongitude', 'nTarifHoraire', 'sNomRue', 'nTarifMax']),
      datastoreAll(RESOURCES.placeRules, ['sNoEmplacement', 'sCodeAutocollant']),
      datastoreAll(RESOURCES.rules, ['Name', 'Type', 'DateDebut', 'DateFin', 'maxHeures']),
      datastoreAll(RESOURCES.rulePeriods, ['sCode', 'noPeriode', 'sDescription']),
      datastoreAll(RESOURCES.periods, ['nID', 'dtHeureDebut', 'dtHeureFin', 'bLun', 'bMar', 'bMer', 'bJeu', 'bVen', 'bSam', 'bDim'])
    ]);
    return { places, placeRules, rules, rulePeriods, periods };
  });

  const loadSigns = () => cached('signs', 3 * DAY_MS, () => datastoreAll(RESOURCES.signs, ['Latitude', 'Longitude', 'DESCRIPTION_RPA']));

  async function loadCityData() {
    setStatus('Chargement…', true);
    const [paid, signs] = await Promise.all([loadPaidParking(), loadSigns()]);
    const marks = new Set([0]);
    buildPlaces(paid, marks);
    buildPoles(signs, marks);
    boundaries = [...marks].filter(m => m >= 0 && m < 1440).sort((a, b) => a - b);
    placeIndex = indexOf(places);
    poleIndex = indexOf(poles);
    ready = true;
    for (const tile of tiles.values()) tile.lines = null;
    tileLayers.clear();
    setStatus('');
    render();
  }

  // City hydrant inventory, added to the OpenStreetMap hydrants. The dataset is sometimes
  // empty while the city republishes it: an empty result is retried the next day.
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
        for (const row of await datastoreAll(RESOURCES.hydrants, fields)) {
          const [la, ln, g, a] = [lat, lng, gone, active].map(f => (f ? row[fields.indexOf(f)] : ''));
          const y = toNumber(la), x = toNumber(ln);
          if (gone && /^(o|oui|y|yes|1|true|vrai)$/i.test(String(g).trim())) continue;
          if (active && /^(n|non|0|false|faux|inactif)$/i.test(String(a).trim())) continue;
          if (y > 45 && y < 46 && x > -74.5 && x < -73) list.push([+y.toFixed(6), +x.toFixed(6)]);
        }
      }
      db.put('data', 'hydrants', { time: Date.now(), count: list.length, json: JSON.stringify(list) });
    }
    hydrantIndex = indexOf(list.map(([lat, lng]) => ({ lat, lng })));
    if (!list.length) return;
    for (const tile of tiles.values()) tile.lines = null;
    for (const entry of tileLayers.values()) entry.stamp = '';
    scheduleRender();
  }

  const toMinutes = s => { const [h, m] = String(s || '0:0').split(':'); return Number(h) * 60 + (Number(m) || 0); };
  const toMonthDay = s => { s = String(s || '').padStart(4, '0'); return Number(s.slice(2, 4)) * 100 + Number(s.slice(0, 2)); };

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

    places = [];
    for (const [spot, lat, lng, rate, street, maxRate] of data.places) {
      if (!Number(lat) || !Number(lng)) continue;
      places.push({ kind: 'spot', lat: Number(lat), lng: Number(lng), id: spot, rate: Number(rate) || 0, street: street || '', maxRate: Number(maxRate) || 0, schedule: scheduleFor(codesBySpot.get(spot) || []) });
    }
  }

  function buildPoles(rows, marks) {
    const parsed = new Map();
    const byPosition = new Map();
    coverage = new Set();
    for (const [lat, lng, text] of rows) {
      const la = Number(lat), ln = Number(lng);
      if (!la || !ln) continue;
      coverage.add(Math.floor(la / 0.001) + ':' + Math.floor(ln / 0.0014));
      const txt = String(text || '').trim();
      let panel = parsed.get(txt);
      if (!panel) {
        panel = { text: txt, kind: classifyPanel(txt), rule: parseSign(txt), limit: limitOf(txt) };
        parsed.set(txt, panel);
        for (const [s, e] of panel.rule.ranges) { marks.add(s); marks.add(e % 1440); }
      }
      if (panel.kind === 'ignore') continue;
      const key = la.toFixed(5) + ',' + ln.toFixed(5);
      let pole = byPosition.get(key);
      if (!pole) { pole = { kind: 'pole', lat: la, lng: ln, panels: [] }; byPosition.set(key, pole); }
      if (!pole.panels.includes(panel)) pole.panels.push(panel);
    }

    poles = [...byPosition.values()];
    poles.forEach((pole, i) => {
      pole.id = i;
      // A "except permit holders" tab turns the other restrictions on the same pole into permit zones.
      if (!pole.panels.some(p => p.kind === 'permit-tab')) return;
      const restrictive = p => p.kind === 'timed' || p.kind === 'banned';
      const asPermit = p => Object.assign({}, p, { kind: 'permit' });
      pole.panels = pole.panels.some(restrictive)
        ? pole.panels.filter(p => p.kind !== 'permit-tab').map(p => (restrictive(p) ? asPermit(p) : p))
        : pole.panels.map(p => (p.kind === 'permit-tab' ? asPermit(p) : p));
    });
  }

  // ---------------------------------------------------------------------------
  // Spatial index
  // ---------------------------------------------------------------------------

  function indexOf(items) {
    const index = new Map();
    for (const item of items) {
      const key = Math.floor(item.lat / CELL) + ':' + Math.floor(item.lng / CELL);
      const cell = index.get(key);
      if (cell) cell.push(item); else index.set(key, [item]);
    }
    return index;
  }

  function near(index, lat, lng, radius) {
    const i0 = Math.floor(lat / CELL), j0 = Math.floor(lng / CELL), out = [];
    for (let i = i0 - radius; i <= i0 + radius; i++) {
      for (let j = j0 - radius; j <= j0 + radius; j++) {
        const cell = index.get(i + ':' + j);
        if (cell) for (const item of cell) out.push(item);
      }
    }
    return out;
  }

  function inBox(index, south, west, north, east, visit) {
    for (let i = Math.floor(south / CELL); i <= Math.floor(north / CELL); i++) {
      for (let j = Math.floor(west / CELL); j <= Math.floor(east / CELL); j++) {
        const cell = index.get(i + ':' + j);
        if (cell) for (const item of cell) visit(item);
      }
    }
  }

  function isCovered(lat, lng) {
    const i0 = Math.floor(lat / 0.001), j0 = Math.floor(lng / 0.0014);
    for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) if (coverage.has(i + ':' + j)) return true;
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

  let cache = new Map(), cacheEpoch = '';
  function memo(key, T, compute) {
    const epoch = epochOf(T);
    if (epoch !== cacheEpoch) { cache = new Map(); cacheEpoch = epoch; }
    let value = cache.get(key);
    if (value === undefined) { value = compute(); cache.set(key, value); }
    return value;
  }

  function spotState(schedule, T) {
    const inForce = rule => inDateRange(rule.dates, T.md) && rule.periods.some(p => isPeriodActive(p, T));
    if (schedule.banned.some(inForce)) return 'banned';
    const known = schedule.paid.some(rule => rule.periods.length);
    return !known || schedule.paid.some(inForce) ? 'paid' : 'free';
  }

  // `close`: the street segment is within SHORT_ZONE of the pole (corner, hydrant, reserved spot).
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

  function untilHtml(item) {
    const from = now(), change = untilOf(item, from);
    if (!change.from || change.from === 'unknown') return '';
    if (!change.at) return '<div class="until">En tout temps</div>';
    return `<div class="until">Jusqu'à ${formatUntil(change.at, from)} (dans ${formatDuration(change.at - from)}), ${THEN[change.to] || ''}</div>`;
  }

  // ---------------------------------------------------------------------------
  // Streets (OpenStreetMap via Overpass)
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

  async function fetchStreets([south, west, north, east]) {
    // ~50 m margin so that streets meeting just outside the tile still count as intersections.
    const bbox = [south - 0.0005, west - 0.0007, north + 0.0005, east + 0.0007].map(v => v.toFixed(5)).join(',');
    const query = `[out:json][timeout:25];(way["highway"~"^(${STREET_TYPES})$"](${bbox});`
      + `node["highway"="crossing"](${bbox});node["emergency"="fire_hydrant"](${bbox}););out geom;`;
    for (const endpoint of OVERPASS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          body: 'data=' + encodeURIComponent(query),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          signal: controller.signal
        });
        if (!res.ok) continue;
        return parseStreets((await res.json()).elements);
      } catch { /* try next server */ } finally { clearTimeout(timer); }
    }
    throw new Error('Overpass unavailable');
  }

  function parseStreets(elements) {
    const data = { ways: [], crossings: [], hydrants: [] };
    for (const e of elements) {
      const tags = e.tags || {};
      if (e.type === 'way' && e.geometry && e.nodes && e.nodes.length === e.geometry.length) {
        data.ways.push({ name: tags.name || '', type: tags.highway, half: halfWidth(tags), nodes: e.nodes, points: e.geometry.map(g => [g.lat, g.lon]) });
      } else if (e.type === 'node' && tags.emergency === 'fire_hydrant') {
        data.hydrants.push([e.lat, e.lon]);
      } else if (e.type === 'node' && !/^(no|unmarked|informal)$/.test(tags.crossing || '') && tags['crossing:markings'] !== 'no') {
        data.crossings.push(e.id);
      }
    }
    return data;
  }

  // Half the roadway width, to measure clearances from the curb rather than from the centre line.
  function halfWidth(tags) {
    const width = parseFloat(tags.width), lanes = parseInt(tags.lanes, 10);
    if (width > 3 && width < 60) return width / 2;
    if (lanes > 0 && lanes < 9) return lanes * 1.75 + 2.5;
    return HALF_WIDTH[tags.highway] || 4;
  }

  async function loadTile({ key, x, y }) {
    const tile = { status: 'loading', bounds: tileBounds(x, y), data: null, lines: null, retryAt: 0 };
    tiles.set(key, tile);
    try {
      const hit = await db.get('streets', key);
      if (hit && hit.data && Date.now() - hit.time < 30 * DAY_MS) tile.data = hit.data;
      else {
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

  // Cuts each side of every street into pieces of ~20 m, plus shorter ones where the Highway
  // Safety Code forbids parking without any sign: near intersections, crosswalks and hydrants.
  function buildLines(tile) {
    const [south, west, north, east] = tile.bounds;
    const geoms = tile.data.ways.map(measure);
    const zones = clearZones(geoms, new Set(tile.data.crossings), hydrantsAround(tile));
    const lines = [];
    geoms.forEach((g, w) => {
      if (!PARKING_TYPES.has(g.way.type)) return;
      for (const side of [1, -1]) {
        let run = null;
        for (const piece of cutSide(g, side, zones.get(w + ':' + side) || [])) {
          // Ways are fetched with a margin: keep only the pieces of this tile.
          if (piece.lat < south || piece.lat >= north || piece.lng < west || piece.lng >= east) { run = null; continue; }
          if (!run) { run = { way: g.way, pieces: [] }; lines.push(run); }
          run.pieces.push(piece);
        }
      }
    });
    return lines;
  }

  const metersPerLng = lat => 111320 * Math.cos(lat * Math.PI / 180);

  // Distance along the way at each point, and bounding box.
  function measure(way) {
    const s = [0], box = [Infinity, Infinity, -Infinity, -Infinity];
    way.points.forEach(([lat, lng], i) => {
      box[0] = Math.min(box[0], lat); box[1] = Math.min(box[1], lng);
      box[2] = Math.max(box[2], lat); box[3] = Math.max(box[3], lng);
      if (i) s.push(s[i - 1] + Math.hypot((lng - way.points[i - 1][1]) * metersPerLng(lat), (lat - way.points[i - 1][0]) * 111320));
    });
    return { way, s, box, length: s[s.length - 1] };
  }

  // Points at increasing distances along a way.
  function pointsAt({ way, s }, distances) {
    let i = 0;
    return distances.map(d => {
      while (i < s.length - 2 && s[i + 1] < d) i++;
      const t = s[i + 1] > s[i] ? (d - s[i]) / (s[i + 1] - s[i]) : 0;
      const [lat1, lng1] = way.points[i], [lat2, lng2] = way.points[i + 1];
      return [lat1 + (lat2 - lat1) * t, lng1 + (lng2 - lng1) * t];
    });
  }

  // Unit vector (east, north) from point i of a way towards point j.
  function heading(way, i, j) {
    const [lat1, lng1] = way.points[i], [lat2, lng2] = way.points[j];
    const x = (lng2 - lng1) * metersPerLng(lat1), y = (lat2 - lat1) * 111320, n = Math.hypot(x, y);
    return n > 0.1 ? [x / n, y / n] : null;
  }

  // Stretches of each street side ("way:side", side 1 = left) where parking is never allowed.
  function clearZones(geoms, crossings, hydrants) {
    const zones = new Map();
    const add = (w, side, from, to, reason) => {
      const key = w + ':' + side;
      if (!zones.has(key)) zones.set(key, []);
      zones.get(key).push([from, to, reason]);
    };

    const uses = new Map();
    geoms.forEach((g, w) => g.way.nodes.forEach((id, i) => {
      if (!uses.has(id)) uses.set(id, []);
      uses.get(id).push([w, i]);
    }));

    for (const list of uses.values()) {
      const ends = list.filter(([w, i]) => i === 0 || i === geoms[w].way.nodes.length - 1).length;
      if (list.length * 2 - ends < 3) continue;
      for (const [w, i] of list) {
        const g = geoms[w], last = g.way.nodes.length - 1;
        if (!PARKING_TYPES.has(g.way.type)) continue;
        // Branches of the other streets leaving this node (a street split in two at the node is not a crossing).
        const branches = [];
        for (const [w2, j] of list) {
          const other = geoms[w2].way;
          if (w2 === w || (other.name && other.name === g.way.name)) continue;
          for (const k of [j - 1, j + 1]) {
            const dir = k >= 0 && k < other.nodes.length ? heading(other, j, k) : null;
            if (dir) branches.push([dir, other.half + INTERSECTION_CLEARANCE]);
          }
        }
        // The corner on each side of each approach: clear up to 5 m past the crossing street's curb.
        for (const [k, forward] of [[i + 1, true], [i - 1, false]]) {
          if (k < 0 || k > last) continue;
          const dir = forward ? heading(g.way, i, k) : heading(g.way, k, i);
          if (!dir) continue;
          for (const side of [1, -1]) {
            const nx = -dir[1] * side, ny = dir[0] * side;
            let reach = 0;
            for (const [[bx, by], clearance] of branches) if (bx * nx + by * ny > 0.5) reach = Math.max(reach, clearance);
            if (reach) add(w, side, forward ? g.s[i] : g.s[i] - reach, forward ? g.s[i] + reach : g.s[i], 'intersection');
          }
        }
      }
    }

    geoms.forEach((g, w) => {
      if (!PARKING_TYPES.has(g.way.type)) return;
      g.way.nodes.forEach((id, i) => {
        if (!crossings.has(id)) return;
        for (const side of [1, -1]) add(w, side, g.s[i] - CROSSWALK_CLEARANCE, g.s[i] + CROSSWALK_CLEARANCE, 'crosswalk');
      });
    });

    // Each hydrant belongs to the side of the nearest street.
    for (const [lat, lng] of hydrants) {
      let best = null, bestDist = 15;
      geoms.forEach((g, w) => {
        const pts = g.way.points, [s0, w0, n0, e0] = g.box;
        if (lat < s0 - 0.00015 || lat > n0 + 0.00015 || lng < w0 - 0.0002 || lng > e0 + 0.0002) return;
        for (let i = 0; i < pts.length - 1; i++) {
          const kx = metersPerLng(pts[i][0]);
          const hx = (lng - pts[i][1]) * kx, hy = (lat - pts[i][0]) * 111320;
          const dx = (pts[i + 1][1] - pts[i][1]) * kx, dy = (pts[i + 1][0] - pts[i][0]) * 111320;
          const len = Math.hypot(dx, dy);
          if (len < 0.1) continue;
          const along = (hx * dx + hy * dy) / len, across = (dx * hy - dy * hx) / len;
          if (along < -2 || along > len + 2) continue;
          const dist = Math.hypot(across, Math.max(0, -along, along - len));
          if (dist < bestDist) { bestDist = dist; best = { w, side: across > 0 ? 1 : -1, s: g.s[i] + Math.min(Math.max(along, 0), len) }; }
        }
      });
      if (best && PARKING_TYPES.has(geoms[best.w].way.type)) add(best.w, best.side, best.s - HYDRANT_CLEARANCE, best.s + HYDRANT_CLEARANCE, 'hydrant');
    }
    return zones;
  }

  function hydrantsAround(tile) {
    const [south, west, north, east] = tile.bounds;
    const list = tile.data.hydrants.slice();
    inBox(hydrantIndex, south - 0.0003, west - 0.0004, north + 0.0003, east + 0.0004, h => list.push([h.lat, h.lng]));
    return list;
  }

  function cutSide(g, side, zones) {
    const cuts = [g.length];
    for (let i = 0; i < g.s.length - 1; i++) {
      const length = g.s[i + 1] - g.s[i], count = Math.max(1, Math.round(length / PIECE_LENGTH));
      for (let k = 0; k < count; k++) cuts.push(g.s[i] + length * k / count);
    }
    for (const [from, to] of zones) cuts.push(from, to);
    cuts.sort((x, y) => x - y);

    const at = [];
    for (const d of cuts) if (d >= 0 && d <= g.length && (!at.length || d - at[at.length - 1] >= 0.3)) at.push(d);
    const points = pointsAt(g, at);
    const pieces = [];
    for (let k = 0; k < at.length - 1; k++) {
      const mid = (at[k] + at[k + 1]) / 2;
      let clear = null;
      for (const [from, to, reason] of zones) {
        if (mid > from && mid < to && (!clear || CLEAR_ORDER.indexOf(reason) < CLEAR_ORDER.indexOf(clear))) clear = reason;
      }
      pieces.push(makePiece(g.way, points[k], points[k + 1], side, clear));
    }
    return pieces;
  }

  function makePiece(way, a, b, side, clear) {
    const lat = (a[0] + b[0]) / 2, lng = (a[1] + b[1]) / 2;
    const kx = metersPerLng(lat), ky = 111320;
    const dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky, length = Math.hypot(dx, dy) || 1;
    const ux = dx / length, uy = dy / length, nx = -uy * side, ny = ux * side;
    const piece = { kind: 'piece', way, a, b, lat, lng, nx, ny, pole: null, spot: null, close: false, covered: true, clear };
    if (clear) { piece.key = clear; return piece; }

    const project = item => {
      const ex = (item.lng - lng) * kx, ey = (item.lat - lat) * ky;
      return { across: ex * nx + ey * ny, along: ex * ux + ey * uy, dist: Math.hypot(ex, ey) };
    };

    let poleScore = Infinity, poleDist = 0;
    for (const candidate of near(poleIndex, lat, lng, 2)) {
      const p = project(candidate);
      if (p.across < 2 || p.across > 20 || Math.abs(p.along) > SIGN_REACH) continue;
      const score = Math.hypot(p.across * 0.5, p.along);
      if (score < poleScore) { poleScore = score; piece.pole = candidate; poleDist = p.dist; }
    }

    let spotScore = Infinity;
    for (const candidate of near(placeIndex, lat, lng, 1)) {
      const p = project(candidate), along = Math.abs(p.along);
      if (p.across < 0.5 || p.across > 15 || along > length / 2 + 4) continue;
      if (along < spotScore) { spotScore = along; piece.spot = candidate; }
    }

    piece.close = !!piece.pole && poleDist <= SHORT_ZONE;
    piece.covered = isCovered(lat, lng);
    piece.key = (piece.pole ? piece.pole.id : '-') + '|' + (piece.close ? 1 : 0) + '|' + (piece.spot ? piece.spot.schedule.id : '-') + '|' + (piece.covered ? 1 : 0);
    return piece;
  }

  const lineWeight = zoom => (zoom >= 19 ? 8 : zoom >= 18 ? 6 : zoom >= 17 ? 4.5 : 3.2);
  const filterKey = () => ['free', 'paid', 'permit', 'cleaning', 'banned'].map(k => (visible[k] ? 1 : 0)).join('');
  const freeOnly = () => visible.free && !visible.paid && !visible.permit && !visible.cleaning && !visible.banned;

  // Distance (m) between a street's centre line and each side's coloured line, so both stay visible at any zoom.
  const sideOffset = (zoom, cos) => (lineWeight(zoom) / 2 + 1.5) * 156543.03 * cos / 2 ** zoom;

  function buildTileLayer(tile, T, zoom) {
    if (!tile.lines) tile.lines = buildLines(tile);
    const weight = lineWeight(zoom);
    const lat0 = tile.lines.length ? tile.lines[0].way.points[0][0] : 45.5;
    const cos0 = Math.cos(lat0 * Math.PI / 180);
    const offset = sideOffset(zoom, cos0);
    const shift = (pt, piece) => [pt[0] + piece.ny * offset / 111320, pt[1] + piece.nx * offset / (111320 * cos0)];
    const showUnknown = visible.free && !freeOnly();

    const groups = [];
    for (const line of tile.lines) {
      let current = null;
      for (const piece of line.pieces) {
        const state = stateOf(piece, T);
        if (state === 'unknown' ? !showUnknown : !visible[state]) { current = null; continue; }
        if (current && current.state === state) {
          current.points.push(shift(piece.b, piece));
          current.pieces.push(piece);
        } else {
          current = { state, points: [shift(piece.a, piece), shift(piece.b, piece)], pieces: [piece] };
          groups.push(current);
        }
      }
    }
    groups.sort((g1, g2) => DRAW_ORDER[g1.state] - DRAW_ORDER[g2.state]);

    const layer = L.featureGroup();
    for (const group of groups) {
      const unknown = group.state === 'unknown';
      const line = L.polyline(group.points, {
        renderer,
        color: COLORS[group.state],
        weight: unknown ? Math.max(2, weight - 1.5) : weight,
        opacity: unknown ? 0.55 : 0.95,
        dashArray: unknown ? '3 6' : null,
        lineCap: 'butt'
      });
      line.group = group;
      layer.addLayer(line);
    }
    return layer;
  }

  function renderStreets(T) {
    const zoom = map.getZoom();
    const stamp = epochOf(T) + '|' + zoom + '|' + filterKey();
    const keys = new Set();
    let pending = 0, failed = 0;

    for (const t of visibleTiles()) {
      keys.add(t.key);
      const tile = tiles.get(t.key);
      if (!tile || (tile.status === 'error' && Date.now() > tile.retryAt)) { loadTile(t); pending++; continue; }
      if (tile.status === 'loading') { pending++; continue; }
      if (tile.status === 'error') { failed++; continue; }
      let entry = tileLayers.get(t.key);
      if (!entry || entry.stamp !== stamp) {
        if (entry) streetLayer.removeLayer(entry.layer);
        entry = { stamp, layer: buildTileLayer(tile, T, zoom) };
        tileLayers.set(t.key, entry);
      }
      if (!streetLayer.hasLayer(entry.layer)) streetLayer.addLayer(entry.layer);
    }
    for (const [key, entry] of tileLayers) {
      if (!keys.has(key)) streetLayer.removeLayer(entry.layer);
      if (!keys.has(key) && tileLayers.size > 16) tileLayers.delete(key);
    }
    return { pending, failed };
  }

  // Both sides of a street are a few pixels apart: pick the side closest to the tap
  // rather than the line Leaflet hit first.
  streetLayer.on('click', e => {
    if (!e.layer || !e.layer.group) return;
    const T = timeOf(now()), { lat, lng } = e.latlng;
    const cos = Math.cos(lat * Math.PI / 180), offset = sideOffset(map.getZoom(), cos);
    const showUnknown = visible.free && !freeOnly();
    let best = null, bestDist = Infinity;
    for (const t of visibleTiles()) {
      const tile = tiles.get(t.key);
      if (!tile || !tile.lines) continue;
      for (const line of tile.lines) {
        for (const piece of line.pieces) {
          const dy = (piece.lat - lat) * 111320 + piece.ny * offset;
          const dx = (piece.lng - lng) * 111320 * cos + piece.nx * offset;
          const d = dx * dx + dy * dy;
          if (d >= bestDist || d > 900) continue;
          const state = stateOf(piece, T);
          if (state === 'unknown' ? !showUnknown : !visible[state]) continue;
          bestDist = d; best = piece;
        }
      }
    }
    if (best) openItem(best, stateOf(best, T), e.latlng);
  });

  // ---------------------------------------------------------------------------
  // Points (overview, or fallback when streets are unavailable)
  // ---------------------------------------------------------------------------

  function renderDots(T) {
    dotLayer.clearLayers();
    const zoom = map.getZoom(), radius = zoom >= 18 ? 6 : zoom >= 17 ? 5 : zoom >= 16 ? 4 : 3;
    const b = map.getBounds().pad(0.2);
    const items = [];
    const visit = item => { const state = stateOf(item, T); if (visible[state]) items.push([item, state]); };
    inBox(placeIndex, b.getSouth(), b.getWest(), b.getNorth(), b.getEast(), visit);
    inBox(poleIndex, b.getSouth(), b.getWest(), b.getNorth(), b.getEast(), visit);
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
    if (!ready) return;
    const zoom = map.getZoom(), T = timeOf(now());
    renderedEpoch = epochOf(T);

    if (zoom < STREET_ZOOM) {
      streetLayer.clearLayers();
      if (zoom < DOT_ZOOM) { dotLayer.clearLayers(); softStatus('Zoome pour voir les rues'); return; }
      renderDots(T);
      softStatus('');
      return;
    }

    const { pending, failed } = renderStreets(T);
    if (failed) renderDots(T); else dotLayer.clearLayers();
    if (pending) softStatus('Chargement des rues…', true);
    else if (failed) softStatus('Rues indisponibles : affichage par points');
    else softStatus('');
  }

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
        if (!(lat > 45 && lat < 46 && lng > -74.5 && lng < -73)) continue;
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
    if (item.kind === 'piece' && item.clear) {
      html += `<h4>${esc(item.way.name || 'Rue')}</h4><div class="sign">${CLEAR_TEXT[item.clear]}</div>`
        + '<div class="muted">Interdit même sans panneau (Code de la sécurité routière). Distance estimée.</div>';
    } else if (item.kind === 'piece') {
      html += `<h4>${esc(item.way.name || 'Rue')}</h4>`;
      if (state === 'unknown') html += '<div class="muted">Aucun panneau répertorié dans ce secteur.</div>';
      if (item.spot) html += spotDetails(item.spot);
      if (item.pole) html += poleDetails(item.pole.panels, item.close);
      else if (state === 'free') html += '<div class="muted">Aucun panneau à proximité</div>';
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
  // Controls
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
    const on = e.target.checked;
    visible.free = true;
    visible.paid = visible.permit = visible.cleaning = visible.banned = !on;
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

  // Bottom sheet, three heights: 'mini' (title only), 'compact' (filters) and 'open' (everything).
  // Swipe it up or down, tap the handle, or touch the map to fold it.
  const SHEET_STATES = ['mini', 'compact', 'open'];
  const sheet = $('sheet');
  let sheetState = 'compact';

  function setSheet(state) {
    sheetState = state;
    sheet.classList.toggle('open', state === 'open');
    sheet.classList.toggle('mini', state === 'mini');
    $('grab').setAttribute('aria-expanded', String(state !== 'mini'));
    if (state !== 'open') sheet.scrollTop = 0;
  }
  const stepSheet = steps => setSheet(SHEET_STATES[Math.max(0, Math.min(2, SHEET_STATES.indexOf(sheetState) + steps))]);
  const foldSheet = () => { if (sheetState === 'open') setSheet('compact'); };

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

  function endDrag(e) {
    if (!drag) return;
    const { dy, pull } = drag;
    drag = null;
    const done = e.type === 'touchend';
    if (done && pull && dy > 60 && sheetState !== 'mini') {
      stepSheet(dy > 240 ? -2 : -1);
      sheet.style.transform = '';
      requestAnimationFrame(() => sheet.classList.remove('dragging'));
      return;
    }
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (done && dy < -40 && sheetState !== 'open') stepSheet(1);
  }
  sheet.addEventListener('touchend', endDrag);
  sheet.addEventListener('touchcancel', endDrag);

  $('grab').addEventListener('click', () => setSheet(sheetState === 'compact' ? 'open' : 'compact'));
  sheet.addEventListener('click', e => { if (sheetState === 'mini' && !e.target.closest('button')) setSheet('compact'); });
  sheet.addEventListener('pointerdown', () => results.classList.remove('show'));
  $('map').addEventListener('pointerdown', foldSheet);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    results.classList.remove('show');
    foldSheet();
  });
  $('whenBtn').addEventListener('click', () => { setSheet('open'); setTimeout(() => $('dt').focus(), 50); });
  $('dt').addEventListener('change', e => { const d = new Date(e.target.value); if (!isNaN(d)) setTime(d); });
  $('nowBtn').addEventListener('click', () => setTime(null));

  // Only redraw when a rule boundary is crossed (e.g. 9h00, 23h00), not every minute.
  setInterval(() => {
    if (customTime || !ready) return;
    if (epochOf(timeOf(new Date())) !== renderedEpoch) render();
  }, 30000);

  map.on('moveend', () => {
    scheduleRender();
    const c = map.getCenter();
    prefs.set('mtlpark.view', [Number(c.lat.toFixed(5)), Number(c.lng.toFixed(5)), map.getZoom()]);
  });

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

  // Searches loaded street pieces first, then paid spots and poles.
  function nearest(ll, accept, maxMeters) {
    const cos = Math.cos(ll[0] * Math.PI / 180);
    const scan = lists => {
      let best = null, bestDist = Infinity;
      for (const list of lists) {
        for (const item of list) {
          const dx = (item.lng - ll[1]) * cos, dy = item.lat - ll[0], d = dx * dx + dy * dy;
          if (d < bestDist && accept(item)) { bestDist = d; best = item; }
        }
      }
      const meters = Math.sqrt(bestDist) * 111320;
      return best && (!maxMeters || meters <= maxMeters) ? { item: best, meters } : null;
    };
    const pieceLists = [];
    for (const tile of tiles.values()) if (tile.lines) for (const line of tile.lines) pieceLists.push(line.pieces);
    return (pieceLists.length && scan(pieceLists)) || scan([places, poles]);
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
  let car = migrateCar(prefs.get('mtlpark.car'));

  function migrateCar(saved) {
    if (!saved || !('st' in saved)) return saved;
    const renamed = { pay: 'paid', srrr: 'permit', clean: 'cleaning', ban: 'banned', nodata: 'unknown' };
    const { st, next, ...rest } = saved;
    return Object.assign(rest, { state: renamed[st] || st, next: renamed[next] || next });
  }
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
        button.addEventListener('click', () => { results.classList.remove('show'); map.setView([Number(place.lat), Number(place.lon)], 17); });
        results.appendChild(button);
      }
    } catch {
      results.innerHTML = '<div class="none">Recherche indisponible</div>';
    }
  });

  map.on('click', () => results.classList.remove('show'));
  $('q').addEventListener('input', () => { if (!$('q').value) results.classList.remove('show'); });

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  function start() {
    syncFilters();
    syncClock();
    renderCar();
    loadSnowLots();
    loadCityData().then(() => loadCityHydrants().catch(() => {}), err => {
      console.error(err);
      $('statusTxt').innerHTML = 'Données indisponibles <button class="btn primary" id="retry">Réessayer</button>';
      $('bar').hidden = true;
      $('status').hidden = false;
      $('retry').addEventListener('click', () => loadCityData().catch(() => setStatus('Toujours indisponible')));
    });
  }

  start();
})();
