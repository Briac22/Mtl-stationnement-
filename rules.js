/*
 * Parking MTL: parking rules engine.
 * Parses Montreal sign texts and regulation schedules. No DOM access, so it
 * runs in the browser (window.Rules) and in Node for tests.
 */
(function (root) {
  'use strict';

  const MONTHS = '(JANV(?:IER)?|JAN|FEVR(?:IER)?|FEV|MARS|AVR(?:IL)?|MAI|JUIN|JUIL(?:LET)?|AOUT|SEPT(?:EMBRE)?|SEP|OCT(?:OBRE)?|NOV(?:EMBRE)?|DEC(?:EMBRE)?)\\.?';
  const DAY = '(LUN|MAR|MER|JEU|VEN|SAM|DIM)(?:DI|DRI|CREDI|DREDI|EDI|ANCHE)?\\.?';
  const DAYS = ['LUN', 'MAR', 'MER', 'JEU', 'VEN', 'SAM', 'DIM'];
  const MONTH_PREFIXES = [['JUIN', 6], ['JUIL', 7], ['JAN', 1], ['FEV', 2], ['MAR', 3], ['AVR', 4], ['MAI', 5], ['AOU', 8], ['SEP', 9], ['OCT', 10], ['NOV', 11], ['DEC', 12]];
  const SCHOOL_YEAR = [825, 623];

  const RE_MONTH_RANGE = new RegExp('(\\d{1,2})\\s*(?:ER)?\\s*' + MONTHS + '\\s*(?:AU|A|-)\\s*(\\d{1,2})\\s*(?:ER)?\\s*' + MONTHS);
  const RE_TIME_RANGE = /(\d{1,2})\s*(?:[H:]\s*(\d{2})?)?\s*(?:-|@|\bA\b|\bAU\b)\s*(\d{1,2})\s*[H:]\s*(\d{2})?/g;
  const RE_DAY_RANGE = new RegExp('\\b' + DAY + '\\s*(?:AU|A|-)\\s*' + DAY + '(?![A-Z])', 'g');
  const RE_DAY = new RegExp('\\b' + DAY + '(?![A-Z])', 'g');
  const RE_LIMIT = /^\s*P\s+(\d{1,3})\s*(MIN|H)\b/;

  const WEEKDAYS_SHORT = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];

  /** Uppercase, accents removed. */
  const normalize = s => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

  function monthNumber(token) {
    const t = token.replace('.', '');
    for (const [prefix, n] of MONTH_PREFIXES) if (t.startsWith(prefix)) return n;
    return 0;
  }

  /** Dates are encoded as MMDD (e.g. 401 = April 1). Ranges may wrap over New Year. */
  const inDateRange = ([start, end], md) => (start <= end ? md >= start && md <= end : md >= start || md <= end);

  /**
   * Parses a sign text such as "\P 9h-23h LUN A VEN EXCEPTE S3R".
   * Minutes are counted from midnight; days run Monday (0) to Sunday (6).
   */
  function parseSign(raw) {
    let t = ' ' + normalize(raw).replace(/\s+/g, ' ') + ' ';
    const rule = { always: false, ranges: [], days: null, months: null, limit: null, school: false };

    const m = t.match(RE_MONTH_RANGE);
    if (m) {
      const start = monthNumber(m[2]) * 100 + Number(m[1]);
      const end = monthNumber(m[4]) * 100 + Number(m[3]);
      if (start >= 100 && end >= 100) rule.months = [start, end];
      t = t.replace(m[0], ' ');
    }

    if (/TOUT TEMPS/.test(t)) rule.always = true;

    const school = /JOURS? D.?ECOLE/.test(t);
    if (school && !rule.months) { rule.months = SCHOOL_YEAR; rule.school = true; }

    const limit = t.match(RE_LIMIT);
    if (limit) {
      if (/EXCEPT/.test(t)) rule.limit = limit[1] + (limit[2] === 'H' ? ' h' : ' min');
      t = t.replace(limit[0], ' ');
    }

    RE_TIME_RANGE.lastIndex = 0;
    let x;
    while ((x = RE_TIME_RANGE.exec(t))) {
      const start = Number(x[1]) * 60 + Number(x[2] || 0);
      const end = Number(x[3]) * 60 + Number(x[4] || 0);
      if (start <= 1440 && end <= 1440) rule.ranges.push([start, end === 0 ? 1440 : end]);
    }
    t = t.replace(RE_TIME_RANGE, ' ');

    const days = new Set();
    t = t.replace(RE_DAY_RANGE, (_, a, b) => {
      let i = DAYS.indexOf(a);
      const j = DAYS.indexOf(b);
      for (let k = 0; k < 7; k++) { days.add(i); if (i === j) break; i = (i + 1) % 7; }
      return ' ';
    });
    t.replace(RE_DAY, (_, a) => { days.add(DAYS.indexOf(a)); return ' '; });
    if (school && !days.size) for (let d = 0; d < 5; d++) days.add(d);
    if (days.size) rule.days = days;

    return rule;
  }

  /** Is a parsed sign in force at time T ({ dow, min, md })? Handles overnight ranges. */
  function isSignActive(rule, T) {
    if (rule.months && !inDateRange(rule.months, T.md)) return false;
    if (rule.always) return true;
    const onDay = d => !rule.days || rule.days.has(d);
    if (!rule.ranges.length) return onDay(T.dow);
    const yesterday = (T.dow + 6) % 7;
    return rule.ranges.some(([s, e]) => (e > s
      ? onDay(T.dow) && T.min >= s && T.min < e
      : (onDay(T.dow) && T.min >= s) || (onDay(yesterday) && T.min < e)));
  }

  /** Paid-parking period from the Agence de mobilité durable: { s, e, d: [mon..sun] }. */
  function isPeriodActive(p, T) {
    if (p.e > p.s) return p.d[T.dow] && T.min >= p.s && T.min < p.e;
    if (p.e === p.s) return p.d[T.dow];
    return (p.d[T.dow] && T.min >= p.s) || (p.d[(T.dow + 6) % 7] && T.min < p.e);
  }

  const timeOf = date => ({
    dow: (date.getDay() + 6) % 7,
    min: date.getHours() * 60 + date.getMinutes(),
    md: (date.getMonth() + 1) * 100 + date.getDate()
  });

  /** Next time stateAt() returns a different value, searched in 5-minute steps over a week. */
  function nextChange(stateAt, from) {
    const initial = stateAt(timeOf(from));
    const t = new Date(from);
    t.setSeconds(0, 0);
    t.setMinutes(Math.floor(t.getMinutes() / 5) * 5 + 5);
    for (let i = 0; i < 2016; i++) {
      const state = stateAt(timeOf(t));
      if (state !== initial) return { from: initial, to: state, at: new Date(t) };
      t.setMinutes(t.getMinutes() + 5);
    }
    return { from: initial, to: null, at: null };
  }

  const formatHour = d => d.getHours() + 'h' + (d.getMinutes() ? String(d.getMinutes()).padStart(2, '0') : '');

  function formatUntil(at, from) {
    const a = new Date(at); a.setHours(0, 0, 0, 0);
    const b = new Date(from); b.setHours(0, 0, 0, 0);
    const days = Math.round((a - b) / 864e5);
    const prefix = days === 0 ? '' : days === 1 ? 'demain ' : WEEKDAYS_SHORT[at.getDay()] + ' ';
    return prefix + formatHour(at);
  }

  function formatDuration(ms) {
    const total = Math.max(1, Math.round(ms / 60000));
    if (total < 60) return total + ' min';
    const h = Math.floor(total / 60), m = total % 60;
    if (h >= 24) return Math.floor(h / 24) + ' j' + (h % 24 ? ' ' + (h % 24) + ' h' : '');
    return h + ' h' + (m ? ' ' + String(m).padStart(2, '0') : '');
  }

  /** NAD83 / MTM zone 8 (used by the City) to WGS84 [lat, lng]. */
  function mtm8ToLatLng(x, y) {
    const a = 6378137, f = 1 / 298.257222101, k0 = 0.9999, lon0 = -73.5 * Math.PI / 180, falseEasting = 304800;
    const e2 = f * (2 - f), ep2 = e2 / (1 - e2);
    const mu = (y / k0) / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256));
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const p = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
      + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
    const s = Math.sin(p), c = Math.cos(p), t = Math.tan(p);
    const N = a / Math.sqrt(1 - e2 * s * s), R = a * (1 - e2) / Math.pow(1 - e2 * s * s, 1.5);
    const C = ep2 * c * c, T = t * t, D = (x - falseEasting) / (N * k0);
    const lat = p - (N * t / R) * (D * D / 2 - (5 + 3 * T + 10 * C - 4 * C * C - 9 * ep2) * D ** 4 / 24
      + (61 + 90 * T + 298 * C + 45 * T * T - 252 * ep2 - 3 * C * C) * D ** 6 / 720);
    const lon = lon0 + (D - (1 + 2 * T + C) * D ** 3 / 6 + (5 - 2 * C + 28 * T - 3 * C * C + 8 * ep2 + 24 * T * T) * D ** 5 / 120) / c;
    return [lat * 180 / Math.PI, lon * 180 / Math.PI];
  }

  /** Most recent "Saison AAAA-AAAA" resource that is queryable through the datastore. */
  function latestSeason(resources) {
    const year = r => Number((String(r.name).match(/(\d{4})\s*-\s*\d{4}/) || [0, 0])[1]);
    return (resources || []).filter(r => r.datastore_active && year(r)).sort((a, b) => year(b) - year(a))[0] || null;
  }

  /**
   * Sign category:
   * permit (residential permit, S3R), permit-tab (permit tab that applies to the other signs on the pole),
   * cleaning (seasonal street cleaning), timed (no parking at given hours), banned (at all times),
   * reserved (disabled, delivery, taxi…), limit (time limit), ignore.
   */
  function classifyPanel(raw) {
    const t = normalize(raw).replace(/\s+/g, ' ').trim();
    if (/PANONCEAU/.test(t)) return /PERMIS|S3R/.test(t) ? 'permit-tab' : 'ignore';
    if (/S3R|SRRR|VIGNETTE|PERMIS/.test(t)) return 'permit';
    if (!/^\\ ?[PA]\b/.test(t)) return /^P \d{1,3} ?(MIN|H)\b/.test(t) ? 'limit' : 'ignore';
    if (/DEUX COTES/.test(t)) return 'ignore';
    if (/EXCEPT|RESERVE/.test(t)) return 'reserved';
    const rule = parseSign(raw);
    if (rule.always || (!rule.ranges.length && !rule.days && !rule.months)) return 'banned';
    if (rule.months && !rule.school) return 'cleaning';
    return 'timed';
  }

  function limitOf(raw) {
    const m = normalize(raw).match(RE_LIMIT);
    return m ? Number(m[1]) + (m[2] === 'H' ? ' h' : ' min') : '';
  }

  const Rules = {
    normalize, inDateRange, parseSign, isSignActive, isPeriodActive, timeOf, nextChange,
    formatHour, formatUntil, formatDuration, mtm8ToLatLng, latestSeason, classifyPanel, limitOf
  };

  if (typeof module === 'object' && module.exports) module.exports = Rules;
  else root.Rules = Rules;
})(typeof self !== 'undefined' ? self : this);
