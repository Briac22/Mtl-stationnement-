// Run with: node rules.test.js
'use strict';
const assert = require('node:assert/strict');
const R = require('./rules.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failed++; console.error('✗ ' + name + '\n  ' + e.message); }
}

// T: dow 0 = Monday, min = minutes since midnight, md = MMDD
const T = (dow, h, m = 0, md = 1127) => ({ dow, min: h * 60 + m, md });
const active = (text, t) => R.isSignActive(R.parseSign(text), t);

test('time range', () => {
  assert.equal(active('\\P 9h-23h EXCEPTE S3R', T(4, 15, 55)), true);
  assert.equal(active('\\P 9h-23h EXCEPTE S3R', T(4, 23, 30)), false);
  assert.equal(active('\\P 9h30-18h EXCEPTE S3R', T(1, 9, 15)), false);
  assert.equal(active('\\P 9h30-18h EXCEPTE S3R', T(1, 9, 45)), true);
});

test('at all times', () => {
  assert.equal(active('\\P (EN TOUT TEMPS) EXCEPTE S3R', T(6, 3)), true);
  assert.equal(active('\\P EXCEPTE TITULAIRES DE PERMIS', T(3, 2)), true);
});

test('day ranges and single days', () => {
  assert.equal(active('\\P 8h-17h LUN A VEN EXCEPTE S3R', T(5, 12)), false);
  assert.equal(active('\\P 8h-17h LUN A VEN EXCEPTE S3R', T(2, 12)), true);
  assert.equal(active('\\P 9h-20h LUN A SAM EXCEPTE S3R', T(6, 12)), false);
  assert.deepEqual([...R.parseSign('\\P 9h30-10h30 MARDI 1 AVRIL AU 1 DEC').days], [1]);
  assert.deepEqual([...R.parseSign('\\P 19h30-20h30 LUNDRI 1 AVRIL AU 1 DEC').days], [0]);
  assert.equal(R.parseSign('\\P 15 MARS AU 15 NOV 9h-12h').days, null);
});

test('overnight range', () => {
  const rule = R.parseSign('P RÉSERVÉ LUN AU VEN 18 @ 8H ET SAM-DIM DÉTENTEURS DE PERMIS #11');
  assert.equal(R.isSignActive(rule, T(0, 22)), true);
  assert.equal(R.isSignActive(rule, T(1, 7)), true);
  assert.equal(R.isSignActive(rule, T(1, 12)), false);
});

test('seasonal street cleaning', () => {
  const rule = R.parseSign('\\P 8h30-11h30 MERCREDI 1 AVRIL AU 1 DEC');
  assert.equal(R.isSignActive(rule, T(2, 9, 0, 1125)), true);
  assert.equal(R.isSignActive(rule, T(2, 9, 0, 115)), false);
  assert.equal(R.isSignActive(rule, T(3, 9, 0, 1125)), false);
  const winter = R.parseSign('\\P EN TOUT TEMPS 1 NOV. AU 1 AVRIL');
  assert.equal(R.isSignActive(winter, T(0, 12, 0, 110)), true);
  assert.equal(R.isSignActive(winter, T(0, 12, 0, 710)), false);
});

test('time limit', () => {
  const rule = R.parseSign('P 2h 9h-21h EXCEPTE S3R');
  assert.equal(rule.limit, '2 h');
  assert.deepEqual(rule.ranges, [[540, 1260]]);
  assert.equal(R.limitOf('P 04h 06h-18h LUN A VEN'), '4 h');
});

test('paid period', () => {
  const p = { s: 540, e: 1260, d: [1, 1, 1, 1, 1, 0, 0].map(Boolean) };
  assert.equal(R.isPeriodActive(p, T(4, 20)), true);
  assert.equal(R.isPeriodActive(p, T(4, 21, 30)), false);
  assert.equal(R.isPeriodActive(p, T(5, 12)), false);
});

test('timeOf', () => {
  assert.deepEqual(R.timeOf(new Date(2026, 10, 27, 15, 55)), { dow: 4, min: 955, md: 1127 });
});

test('next change', () => {
  const rule = R.parseSign('\\P 9h-23h EXCEPTE S3R');
  const state = t => (R.isSignActive(rule, t) ? 'permit' : 'free');
  let from = new Date(2026, 10, 27, 18, 10);
  let r = R.nextChange(state, from);
  assert.equal(r.from + ' ' + R.formatUntil(r.at, from) + ' ' + R.formatDuration(r.at - from) + ' ' + r.to, 'permit 23h 4 h 50 free');
  from = new Date(2026, 10, 27, 23, 30);
  r = R.nextChange(state, from);
  assert.equal(R.formatUntil(r.at, from) + ' ' + R.formatDuration(r.at - from), 'demain 9h 9 h 30');
  const p = { s: 540, e: 1260, d: [1, 1, 1, 1, 1, 0, 0].map(Boolean) };
  from = new Date(2026, 10, 27, 22, 0);
  r = R.nextChange(t => (R.isPeriodActive(p, t) ? 'paid' : 'free'), from);
  assert.equal(R.formatUntil(r.at, from) + ' ' + R.formatDuration(r.at - from), 'lun. 9h 2 j 11 h');
  assert.equal(R.nextChange(() => 'permit', from).at, null);
});

test('sign categories', () => {
  const cases = {
    '\\P EN TOUT TEMPS': 'banned',
    '\\A EN TOUT TEMPS': 'banned',
    '\\P 9h-23h EXCEPTE S3R': 'permit',
    '\\P (EN TOUT TEMPS) EXCEPTE S3R': 'permit',
    '\\P EXCEPTE TITULAIRES DE PERMIS': 'permit',
    'PANONCEAU EXCEPTÉ DETENTEURS DE PERMIS SECTEUR XX': 'permit-tab',
    '\\P 8h30-11h30 MERCREDI 1 AVRIL AU 1 DEC': 'cleaning',
    '\\p 08h - 12h jeudi 1er mars - 1er déc': 'cleaning',
    '\\P 12h30-15h30 MARDI 1AVRIL AU 1DEC': 'cleaning',
    '\\A 16h-18h LUN. AU VEN.': 'timed',
    '\\P 9h-22h30': 'timed',
    '\\P 19h-7h': 'timed',
    "\\P 8h-16h JOURS D'ECOLE": 'timed',
    '\\P EXCEPTE HANDICAPES (PICTO)': 'reserved',
    '\\P EXCEPTE LIVRAISON (EN TOUT TEMPS)': 'reserved',
    '\\A RESERVE AUTOBUS': 'reserved',
    '\\P DEUX COTES': 'ignore',
    'P 2h 7h-22h SAMEDI DIMANCHE': 'limit',
    'P 15 min': 'limit',
    "P 15 MIN. 07h30-17h30 JOURS D'ECOLE": 'limit'
  };
  for (const [text, kind] of Object.entries(cases)) assert.equal(R.classifyPanel(text), kind, text);
});

test('MTM8 conversion', () => {
  const [lat, lng] = R.mtm8ToLatLng(301134.875, 5048277.5);
  assert.ok(Math.abs(lat - 45.574396) < 2e-5 && Math.abs(lng + 73.54696) < 2e-5, lat + ',' + lng);
});

test('latest season', () => {
  const res = R.latestSeason([
    { name: 'Stationnements (déneigement) - Saison 2024-2025', datastore_active: true, id: 'a' },
    { name: 'Stationnements (déneigement) - Saison 2025-2026', datastore_active: true, id: 'b' },
    { name: 'Stationnements (déneigement) - Saison 2025-2026', datastore_active: false, id: 'geojson' }
  ]);
  assert.equal(res.id, 'b');
});

console.log(failed ? `${failed} échec(s), ${passed} réussi(s)` : `${passed} tests réussis`);
process.exit(failed ? 1 : 0);
