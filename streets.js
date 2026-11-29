/*
 * Parking MTL: street geometry.
 * Turns OpenStreetMap data into street sides cut into short pieces, and marks the
 * stretches where the Highway Safety Code forbids parking without any sign.
 * No DOM access: runs in the browser (window.Streets) and in Node for tests.
 */
(function (root) {
  'use strict';

  const PIECE_LENGTH = 20;  // m
  const PARKING_TYPES = new Set(['residential', 'tertiary', 'secondary', 'primary', 'unclassified', 'living_street']);
  // Also fetched, only to detect intersections.
  const OTHER_TYPES = ['trunk', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link', 'motorway_link'];
  const HALF_WIDTH = { trunk: 10, primary: 9, secondary: 7, tertiary: 6, residential: 5, unclassified: 5, living_street: 3.5 };

  // Code de la sécurité routière: no stopping within 5 m of an intersection or a crosswalk,
  // nor within 3 m of a fire hydrant. Distances in metres.
  const CLEARANCE = {
    intersection: 5,  // from the curb of the crossing street
    crosswalk: 6.5,   // from the crosswalk centre line: 5 m + half its width
    hydrant: 3
  };
  const CLEAR_ORDER = ['intersection', 'crosswalk', 'hydrant'];

  const M_PER_DEG = 111320;
  const metersPerLng = lat => M_PER_DEG * Math.cos(lat * Math.PI / 180);

  /** Overpass QL for one tile. The ~50 m margin catches streets that meet just outside it. */
  function overpassQuery([south, west, north, east]) {
    const bbox = [south - 0.0005, west - 0.0007, north + 0.0005, east + 0.0007].map(v => v.toFixed(5)).join(',');
    const types = [...PARKING_TYPES, ...OTHER_TYPES].join('|');
    return `[out:json][timeout:25];(way["highway"~"^(${types})$"](${bbox});`
      + `node["highway"="crossing"](${bbox});node["emergency"="fire_hydrant"](${bbox}););out geom qt;`;
  }

  /** Keeps what the app needs from an Overpass answer. */
  function parseOverpass(elements) {
    const data = { ways: [], crossings: [], hydrants: [] };
    for (const e of elements || []) {
      const tags = e.tags || {};
      if (e.type === 'way') {
        if (!e.geometry || !e.nodes || e.nodes.length !== e.geometry.length || e.nodes.length < 2) continue;
        data.ways.push({ name: tags.name || '', type: tags.highway, half: halfWidth(tags), nodes: e.nodes, points: e.geometry.map(g => [g.lat, g.lon]) });
      } else if (e.type === 'node' && tags.emergency === 'fire_hydrant') {
        data.hydrants.push([e.lat, e.lon]);
      } else if (e.type === 'node' && !/^(no|unmarked|informal)$/.test(tags.crossing || '') && tags['crossing:markings'] !== 'no') {
        data.crossings.push(e.id);
      }
    }
    return data;
  }

  /** Half the roadway width, so that clearances are measured from the curb, not the centre line. */
  function halfWidth(tags) {
    const width = parseFloat(tags.width), lanes = parseInt(tags.lanes, 10);
    if (width > 3 && width < 60) return width / 2;
    if (lanes > 0 && lanes < 9) return lanes * 1.75 + 2.5;
    return HALF_WIDTH[tags.highway] || 4;
  }

  /**
   * Cuts both sides of every parking street into pieces of at most ~20 m, plus shorter pieces
   * where parking is never allowed. Returns runs of consecutive pieces:
   * [{ way, pieces: [{ way, a, b, lat, lng, ux, uy, nx, ny, length, clear }] }]
   * (u: unit vector along the street, n: unit normal towards the side, clear: reason or null).
   * Only pieces whose middle lies inside `bounds` are kept, so adjacent tiles never overlap.
   */
  function buildSides(data, bounds, extraHydrants = []) {
    const [south, west, north, east] = bounds;
    const geoms = data.ways.map(measure);
    const zones = clearZones(geoms, new Set(data.crossings), data.hydrants.concat(extraHydrants));
    const runs = [];
    geoms.forEach((g, w) => {
      if (!PARKING_TYPES.has(g.way.type)) return;
      for (const side of [1, -1]) {
        let run = null;
        for (const p of cutSide(g, side, zones.get(w + ':' + side) || [])) {
          if (p.lat < south || p.lat >= north || p.lng < west || p.lng >= east) { run = null; continue; }
          if (!run) runs.push(run = { way: g.way, pieces: [] });
          run.pieces.push(p);
        }
      }
    });
    return runs;
  }

  /** Distance along the way at each point, and bounding box [s, w, n, e]. */
  function measure(way) {
    const s = new Float64Array(way.points.length), box = [Infinity, Infinity, -Infinity, -Infinity];
    way.points.forEach(([lat, lng], i) => {
      if (lat < box[0]) box[0] = lat;
      if (lng < box[1]) box[1] = lng;
      if (lat > box[2]) box[2] = lat;
      if (lng > box[3]) box[3] = lng;
      if (i) s[i] = s[i - 1] + Math.hypot((lng - way.points[i - 1][1]) * metersPerLng(lat), (lat - way.points[i - 1][0]) * M_PER_DEG);
    });
    return { way, s, box, length: s[s.length - 1] };
  }

  /** Unit vector (east, north) from point i of a way towards point j, or null if they coincide. */
  function heading(way, i, j) {
    const [lat1, lng1] = way.points[i], [lat2, lng2] = way.points[j];
    const x = (lng2 - lng1) * metersPerLng(lat1), y = (lat2 - lat1) * M_PER_DEG, n = Math.hypot(x, y);
    return n > 0.1 ? [x / n, y / n] : null;
  }

  /** Stretches [from, to, reason] of each side ("way:side", side 1 = left) where parking is never allowed. */
  function clearZones(geoms, crossings, hydrants) {
    const zones = new Map();
    const add = (w, side, from, to, reason) => {
      const key = w + ':' + side;
      if (!zones.has(key)) zones.set(key, []);
      zones.get(key).push([from, to, reason]);
    };

    // Intersections: nodes where at least three street branches meet.
    const uses = new Map();
    geoms.forEach((g, w) => g.way.nodes.forEach((id, i) => {
      if (!uses.has(id)) uses.set(id, []);
      uses.get(id).push([w, i]);
    }));
    for (const list of uses.values()) {
      if (list.length < 2) continue;
      const branchCount = list.reduce((n, [w, i]) => n + (i === 0 || i === geoms[w].way.nodes.length - 1 ? 1 : 2), 0);
      if (branchCount < 3) continue;
      for (const [w, i] of list) {
        const g = geoms[w];
        if (!PARKING_TYPES.has(g.way.type)) continue;
        // Branches of the other streets. A street split in two at the node is not a crossing.
        const branches = [];
        for (const [w2, j] of list) {
          const other = geoms[w2].way;
          if (w2 === w || (other.name && other.name === g.way.name)) continue;
          for (const k of [j - 1, j + 1]) {
            const dir = k >= 0 && k < other.nodes.length ? heading(other, j, k) : null;
            if (dir) branches.push([dir, other.half + CLEARANCE.intersection]);
          }
        }
        // Each corner: the side of an approach that a crossing branch turns towards.
        const last = g.way.nodes.length - 1;
        for (const forward of [true, false]) {
          const k = forward ? i + 1 : i - 1;
          if (k < 0 || k > last) continue;
          const dir = forward ? heading(g.way, i, k) : heading(g.way, k, i);
          if (!dir) continue;
          for (const side of [1, -1]) {
            const nx = -dir[1] * side, ny = dir[0] * side;
            let reach = 0;
            for (const [[bx, by], clearance] of branches) if (bx * nx + by * ny > 0.5 && clearance > reach) reach = clearance;
            if (reach) add(w, side, forward ? g.s[i] : g.s[i] - reach, forward ? g.s[i] + reach : g.s[i], 'intersection');
          }
        }
      }
    }

    // Marked crosswalks: both sides.
    geoms.forEach((g, w) => {
      if (!PARKING_TYPES.has(g.way.type)) return;
      g.way.nodes.forEach((id, i) => {
        if (!crossings.has(id)) return;
        for (const side of [1, -1]) add(w, side, g.s[i] - CLEARANCE.crosswalk, g.s[i] + CLEARANCE.crosswalk, 'crosswalk');
      });
    });

    // Hydrants: the side of the nearest street, within 15 m.
    for (const [lat, lng] of hydrants) {
      const kx = metersPerLng(lat);
      let best = null, bestDist = 15;
      geoms.forEach((g, w) => {
        const [s0, w0, n0, e0] = g.box;
        if (lat < s0 - 0.00015 || lat > n0 + 0.00015 || lng < w0 - 0.0002 || lng > e0 + 0.0002) return;
        const pts = g.way.points;
        for (let i = 0; i < pts.length - 1; i++) {
          const hx = (lng - pts[i][1]) * kx, hy = (lat - pts[i][0]) * M_PER_DEG;
          const dx = (pts[i + 1][1] - pts[i][1]) * kx, dy = (pts[i + 1][0] - pts[i][0]) * M_PER_DEG;
          const len = Math.hypot(dx, dy);
          if (len < 0.1) continue;
          const along = (hx * dx + hy * dy) / len, across = (dx * hy - dy * hx) / len;
          if (along < -2 || along > len + 2 || Math.abs(across) >= bestDist) continue;
          const dist = Math.hypot(across, Math.max(0, -along, along - len));
          if (dist < bestDist) { bestDist = dist; best = { w, side: across > 0 ? 1 : -1, s: g.s[i] + Math.min(Math.max(along, 0), len) }; }
        }
      });
      if (best && PARKING_TYPES.has(geoms[best.w].way.type)) add(best.w, best.side, best.s - CLEARANCE.hydrant, best.s + CLEARANCE.hydrant, 'hydrant');
    }
    return zones;
  }

  /** Pieces of one side: cut at most every ~20 m, at each vertex and at each zone boundary. */
  function cutSide(g, side, zones) {
    const cuts = [g.length];
    for (let i = 0; i < g.s.length - 1; i++) {
      const length = g.s[i + 1] - g.s[i], count = Math.max(1, Math.ceil(length / PIECE_LENGTH - 0.05));
      for (let k = 0; k < count; k++) cuts.push(g.s[i] + length * k / count);
    }
    for (const [from, to] of zones) cuts.push(from, to);
    cuts.sort((x, y) => x - y);

    const at = [];
    for (const d of cuts) if (d >= 0 && d <= g.length && (!at.length || d - at[at.length - 1] >= 0.3)) at.push(d);

    // Points at increasing distances: walk the vertices once.
    const pts = g.way.points, points = [];
    let v = 0;
    for (const d of at) {
      while (v < pts.length - 2 && g.s[v + 1] < d) v++;
      const t = g.s[v + 1] > g.s[v] ? (d - g.s[v]) / (g.s[v + 1] - g.s[v]) : 0;
      points.push([pts[v][0] + (pts[v + 1][0] - pts[v][0]) * t, pts[v][1] + (pts[v + 1][1] - pts[v][1]) * t]);
    }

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
    const dx = (b[1] - a[1]) * metersPerLng(lat), dy = (b[0] - a[0]) * M_PER_DEG, length = Math.hypot(dx, dy) || 1;
    const ux = dx / length, uy = dy / length;
    return { way, a, b, lat, lng, ux, uy, nx: -uy * side, ny: ux * side, length, clear };
  }

  const Streets = { PIECE_LENGTH, PARKING_TYPES, CLEARANCE, metersPerLng, overpassQuery, parseOverpass, halfWidth, buildSides, measure, clearZones };

  if (typeof module === 'object' && module.exports) module.exports = Streets;
  else root.Streets = Streets;
})(typeof self !== 'undefined' ? self : this);
