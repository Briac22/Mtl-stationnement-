// Tests for streets.js. Run: node streets.test.js
'use strict';
const assert = require('assert');
const { buildSides, parseOverpass, halfWidth, overpassQuery, metersPerLng } = require('./streets.js');

// A small grid of streets sharing nodes at every crossing, as Overpass returns it.
const nodeId = (lat, lng) => Math.round(lat * 1e5) * 1e6 + Math.round(-lng * 1e4);
let wayId = 0;
const way = (name, points, highway = 'residential', tags = {}) => ({
  type: 'way', id: ++wayId, tags: { name, highway, ...tags },
  nodes: points.map(([la, ln]) => nodeId(la, ln)), geometry: points.map(([lat, lon]) => ({ lat, lon }))
});
const row = (lat, lngs) => [...new Set(lngs)].sort((a, b) => a - b).map(ln => [lat, ln]);
const col = (lng, lats) => [...new Set(lats)].sort((a, b) => a - b).map(la => [la, lng]);
const AVES = [-73.5820, -73.5795];

const elements = [
  way('Rue A', row(45.5195, [-73.5835, -73.5775, ...AVES]), 'secondary'),
  // Rue B is split at the second avenue and bends there: same street, so no extra corner.
  way('Rue B', row(45.5205, [-73.5835, -73.5775, ...AVES])),
  // Rue C has a crosswalk between the avenues.
  way('Rue C', row(45.5215, [-73.5835, -73.5807, -73.5775, ...AVES])),
  way('Av. 1', col(AVES[0], [45.5185, 45.5195, 45.5205, 45.5215, 45.5245])),
  // Av. 2 ends at Rue D: a T junction, from the south.
  way('Av. 2', col(AVES[1], [45.5185, 45.5195, 45.5205, 45.5215, 45.5232])),
  way('Rue D', [[45.5232, -73.5840], [45.5232, -73.5795], [45.5232, -73.5750]]),
  // Av. 1 ends at Rue E, which is split at that node and bends north-east: same street, no extra corner.
  way('Rue E', [[45.5245, -73.5840], [45.5245, -73.5820]]),
  way('Rue E', [[45.5245, -73.5820], [45.5252, -73.5811]]),
  { type: 'node', id: nodeId(45.5215, -73.5807), lat: 45.5215, lon: -73.5807, tags: { highway: 'crossing', crossing: 'marked' } },
  { type: 'node', id: 1, lat: 45.5195 + 0.00007, lon: -73.5808, tags: { emergency: 'fire_hydrant' } },
  { type: 'node', id: 2, lat: 45.52, lon: -73.58, tags: { highway: 'crossing', crossing: 'unmarked' } }
];
const BOUNDS = [45.51, -73.59, 45.53, -73.57];
const data = parseOverpass(elements);

// Clear stretches per street and side, as "street side reason" -> lengths in metres.
function clearStretches(runs) {
  const out = {};
  for (const run of runs) {
    let current = null;
    for (const p of run.pieces) {
      const side = Math.abs(p.ny) > Math.abs(p.nx) ? (p.ny > 0 ? 'N' : 'S') : (p.nx > 0 ? 'E' : 'W');
      const key = `${run.way.name} ${side} ${p.clear}`;
      if (!p.clear) { current = null; continue; }
      if (current && current.key === key) current.length += p.length;
      else { current = { key, length: p.length }; (out[key] = out[key] || []).push(current); }
    }
  }
  for (const key of Object.keys(out)) out[key] = out[key].map(c => Math.round(c.length));
  return out;
}

const tests = {
  'parses ways, marked crosswalks and hydrants'() {
    assert.strictEqual(data.ways.length, 8);
    assert.deepStrictEqual(data.crossings, [nodeId(45.5215, -73.5807)]);
    assert.strictEqual(data.hydrants.length, 1);
  },

  'road half width from width, lanes or type'() {
    assert.strictEqual(halfWidth({ width: '12' }), 6);
    assert.strictEqual(halfWidth({ lanes: '2', highway: 'primary' }), 6);
    assert.strictEqual(halfWidth({ highway: 'secondary' }), 7);
    assert.strictEqual(halfWidth({ highway: 'service' }), 4);
  },

  'query covers the tile with a margin'() {
    const q = overpassQuery([45.5, -73.6, 45.51, -73.59]);
    assert.ok(q.includes('(45.49950,-73.60070,45.51050,-73.58930)'));
    assert.ok(q.includes('fire_hydrant') && q.includes('crossing'));
  },

  'corners are clear up to 5 m past the curb of the crossing street'() {
    const z = clearStretches(buildSides(data, BOUNDS));
    // Rue A is a secondary street (half width 7 m): 12 m on each side of the corner.
    assert.deepStrictEqual(z['Av. 1 E intersection'].slice(0, 1), [24]);
    // Residential avenues (half width 5 m): 10 m each way, so 20 m across the crossing.
    assert.deepStrictEqual(z['Rue C N intersection'], [20, 20]);
  },

  'T junction: only the side the street comes from'() {
    const z = clearStretches(buildSides(data, BOUNDS));
    assert.deepStrictEqual(z['Rue D S intersection'], [20]);
    assert.strictEqual(z['Rue D N intersection'], undefined);
  },

  'a street split at a bend is not a crossing street'() {
    const z = clearStretches(buildSides(data, BOUNDS));
    assert.deepStrictEqual(z['Rue E S intersection'], [10]);
    assert.strictEqual(z['Rue E N intersection'], undefined);
  },

  'marked crosswalk: 13 m on both sides, unmarked ignored'() {
    const z = clearStretches(buildSides(data, BOUNDS));
    assert.deepStrictEqual(z['Rue C N crosswalk'], [13]);
    assert.deepStrictEqual(z['Rue C S crosswalk'], [13]);
  },

  'hydrant: 6 m on its own side only'() {
    const z = clearStretches(buildSides(data, BOUNDS));
    assert.deepStrictEqual(z['Rue A N hydrant'], [6]);
    assert.strictEqual(z['Rue A S hydrant'], undefined);
    const extra = clearStretches(buildSides(data, BOUNDS, [[45.52043, -73.58075]]));
    assert.deepStrictEqual(extra['Rue B S hydrant'], [6]);
  },

  'pieces are short, contiguous and inside the tile'() {
    const tile = [45.519, -73.583, 45.522, -73.579];
    const runs = buildSides(data, tile);
    for (const run of runs) {
      run.pieces.forEach((p, i) => {
        assert.ok(p.length <= 20.5, 'piece too long: ' + p.length);
        assert.ok(p.lat >= tile[0] && p.lat < tile[2] && p.lng >= tile[1] && p.lng < tile[3]);
        if (i) assert.strictEqual(run.pieces[i - 1].b, p.a);
      });
    }
  },

  'normals point to the side, 1 = left of the way direction'() {
    const run = buildSides(data, BOUNDS).find(r => r.way.name === 'Rue D');
    const p = run.pieces[0];
    assert.ok(Math.abs(p.ux - 1) < 1e-6 && Math.abs(p.ny - 1) < 1e-6, 'eastbound way, left side faces north');
    assert.ok(Math.abs(metersPerLng(45.5) - 78000) < 100);
  }
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  try { test(); } catch (err) { failed++; console.error('✗ ' + name + '\n  ' + err.message); }
}
console.log(failed ? `${failed} test(s) en échec` : `${Object.keys(tests).length} tests réussis`);
process.exitCode = failed ? 1 : 0;
