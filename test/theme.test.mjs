// Synthetic data only: fixed instants, injected clocks and timers, and a hand-built
// page. Covers the sun maths (against an independent calculation), the zone table, the
// day/night schedule either side of sunrise, sunset and midnight, and the controller
// that keeps the page in step.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import vm from 'node:vm';
import '../src/theme-core.js';
import {createTheme} from '../src/theme.mjs';

const core = globalThis.XerisThemeCore;
const RAD = Math.PI / 180, MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000, DEGREE_MS = 240_000;
const KEY = 'xeris:explorer:theme';
const NEW_YORK = {timeZone: 'America/New_York', offsetMinutes: -300};
// [latitude, longitude, zone] of the city itself, not the rounded table entry.
const CITIES = {
  'New York': [40.7128, -74.0060, 'America/New_York'], London: [51.5074, -0.1278, 'Europe/London'], Tokyo: [35.6762, 139.6503, 'Asia/Tokyo'],
  Sydney: [-33.8688, 151.2093, 'Australia/Sydney'], Nairobi: [-1.2921, 36.8219, 'Africa/Nairobi'], Reykjavik: [64.1466, -21.9426, 'Atlantic/Reykjavik'],
  'Sao Paulo': [-23.5505, -46.6333, 'America/Sao_Paulo']};
const DATES = {march: '2026-03-20', june: '2026-06-21', september: '2026-09-23', december: '2026-12-21'};
/** An instant in the middle of that date's solar day at this longitude. */
const solarNoon = (date, lon) => Date.parse(date + 'T12:00:00Z') - lon * DEGREE_MS;
const clockTime = (ms, timeZone) => new Intl.DateTimeFormat('en-GB', {timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
  .format(new Date(Math.round(ms / MINUTE) * MINUTE));
const minutesOfDay = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));

// The independent check. The core takes the NOAA route: equation of time plus a
// closed-form hour angle. This takes a different one end to end: the Astronomical
// Almanac's low-precision sun position (its own constants; right ascension and
// Greenwich sidereal time instead of an equation of time), the sun's altitude from
// the spherical triangle, and the horizon crossing found by bisection. The only thing
// shared is the definition of sunrise: the sun's centre 0.833 degrees below the horizon.
function sunAltitude(ms, lat, lon) {
  const days = ms / DAY + 2440587.5 - 2451545.0, anomaly = (357.528 + 0.9856003 * days) * RAD;
  const longitude = (280.460 + 0.9856474 * days + 1.915 * Math.sin(anomaly) + 0.020 * Math.sin(2 * anomaly)) * RAD, tilt = (23.439 - 0.0000004 * days) * RAD;
  const rightAscension = Math.atan2(Math.cos(tilt) * Math.sin(longitude), Math.cos(longitude)), declination = Math.asin(Math.sin(tilt) * Math.sin(longitude));
  const sidereal = (18.697374558 + 24.06570982441908 * days) * 15 * RAD;
  return Math.asin(Math.sin(lat * RAD) * Math.sin(declination) + Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(sidereal + lon * RAD - rightAscension)) / RAD;
}
function almanacSunTimes(ms, lat, lon) {
  const start = Math.floor((ms + lon * DEGREE_MS) / DAY) * DAY - lon * DEGREE_MS, up = at => sunAltitude(at, lat, lon) > -0.833, found = {};
  for (let at = start; at < start + DAY; at += 5 * MINUTE) {
    if (up(at) === up(at + 5 * MINUTE)) continue;
    let low = at, high = at + 5 * MINUTE;
    while (high - low > 500) { const middle = (low + high) / 2; if (up(middle) === up(low)) low = middle; else high = middle; }
    found[up(at) ? 'sunsetMs' : 'sunriseMs'] = Math.round((low + high) / 2);
  }
  return found;
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial)), writes = [];
  return {writes, getItem: key => data.has(key) ? data.get(key) : null, setItem(key, value) { writes.push([key, value]); data.set(key, String(value)); },
    removeItem(key) { data.delete(key); }};
}
const blockedStorage = {getItem() { throw new Error('storage is blocked'); }, setItem() { throw new Error('storage is blocked'); }};
/** A stand-in page: <html>, <head>, a window, and a record of what was done to them. */
function page({search = ''} = {}) {
  const classes = new Set(), added = [], metas = [], changes = [];
  let theme;
  const emitter = () => {
    const handlers = new Map();
    return {addEventListener(type, handler) { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type).add(handler); },
      removeEventListener(type, handler) { handlers.get(type)?.delete(handler); },
      fire(type, event = {}) { for (const handler of [...(handlers.get(type) || [])]) handler(event); },
      listening: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)};
  };
  const view = emitter();
  const document = {...emitter(), defaultView: view, visibilityState: 'visible',
    // Each theme change is recorded with whether the fade class was already on at that moment.
    documentElement: {dataset: {get theme() { return theme; }, set theme(value) { theme = value; changes.push([value, classes.has('theme-transition')]); }},
      classList: {add(name) { classes.add(name); added.push(name); }, remove(name) { classes.delete(name); }}},
    head: {appendChild(node) { metas.push(node); return node; }},
    querySelector: selector => selector === 'meta[name="theme-color"]' ? metas.find(meta => meta.name === 'theme-color') || null : null,
    createElement: tag => ({tag})};
  return {document, view, classes, added, metas, changes, location: {search}, shown: () => theme};
}
/** A clock and its timers. runTo() moves time forward, firing each timer at its own due time. */
function timeline(start) {
  let now = start, serial = 0;
  const pending = new Map(), delays = [];
  return {pending, delays, now: () => now, jump(to) { now = to; },
    setTimeout(run, delay) { delays.push(delay); pending.set(++serial, {run, at: now + delay}); return serial; },
    clearTimeout(id) { pending.delete(id); },
    runTo(until) {
      for (;;) {
        const due = [...pending].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]); now = Math.max(now, due[1].at); due[1].run();
      }
      now = until;
    }};
}
const controller = (time, site, extra = {}) => createTheme({now: time.now, ...NEW_YORK, document: site?.document ?? null,
  setTimeout: time.setTimeout, clearTimeout: time.clearTimeout, ...extra});
// 3 PM on the shortest day in New York: light now, sunset about 4:32 PM.
const AFTERNOON = Date.UTC(2026, 11, 21, 20, 0, 0), EVENING = Date.UTC(2026, 11, 22, 3, 0, 0);

test('sunrise and sunset match an independent almanac calculation on both solstices and both equinoxes', () => {
  let worst = 0;
  for (const date of Object.values(DATES)) for (const [city, [lat, lon]] of Object.entries(CITIES)) {
    const at = solarNoon(date, lon), ours = core.sunTimes(at, lat, lon), theirs = almanacSunTimes(at, lat, lon);
    assert.equal(ours.polar, null, `${city} ${date}`);
    for (const event of ['sunriseMs', 'sunsetMs']) {
      assert.ok(Number.isSafeInteger(ours[event]) && Number.isSafeInteger(theirs[event]), `${city} ${date} ${event}`);
      worst = Math.max(worst, Math.abs(ours[event] - theirs[event]));
      assert.ok(Math.abs(ours[event] - theirs[event]) <= 3 * MINUTE, `${city} ${date} ${event}: ${(ours[event] - theirs[event]) / 1000}s apart`);
    }
    // The solar day runs from one local midnight by the sun to the next, so sunrise comes first.
    assert.ok(ours.sunriseMs < at && at < ours.sunsetMs, `${city} ${date} order`);
  }
  // Two unrelated methods agreeing this closely is the evidence; three minutes is only the promise.
  assert.ok(worst < 30_000, `worst disagreement ${worst} ms`);
});

test('local sunrise and sunset clock times stay within three minutes of the frozen reference table', () => {
  // Frozen from the independent calculation above, as each city's own clock reads
  // (to the minute). Reykjavik's midsummer sunset falls just after midnight.
  const table = [
    ['march', 'New York', '06:59', '19:08'], ['march', 'London', '06:03', '18:14'], ['march', 'Tokyo', '05:46', '17:53'], ['march', 'Sydney', '06:58', '19:07'],
    ['march', 'Nairobi', '06:37', '18:43'], ['march', 'Reykjavik', '07:29', '19:43'], ['march', 'Sao Paulo', '06:10', '18:17'],
    ['june', 'New York', '05:25', '20:31'], ['june', 'London', '04:43', '21:22'], ['june', 'Tokyo', '04:26', '19:00'], ['june', 'Sydney', '07:00', '16:54'],
    ['june', 'Nairobi', '06:33', '18:36'], ['june', 'Reykjavik', '02:55', '00:04'], ['june', 'Sao Paulo', '06:48', '17:29'],
    ['september', 'New York', '06:45', '18:51'], ['september', 'London', '06:48', '18:57'], ['september', 'Tokyo', '05:30', '17:38'], ['september', 'Sydney', '05:44', '17:52'],
    ['september', 'Nairobi', '06:22', '18:28'], ['september', 'Reykjavik', '07:13', '19:25'], ['september', 'Sao Paulo', '05:55', '18:03'],
    ['december', 'New York', '07:17', '16:32'], ['december', 'London', '08:04', '15:53'], ['december', 'Tokyo', '06:47', '16:32'], ['december', 'Sydney', '05:41', '20:05'],
    ['december', 'Nairobi', '06:25', '18:37'], ['december', 'Reykjavik', '11:22', '15:29'], ['december', 'Sao Paulo', '05:17', '18:52']];
  const apart = (a, b) => { const gap = Math.abs(minutesOfDay(a) - minutesOfDay(b)); return Math.min(gap, 1440 - gap); };
  for (const [season, city, sunrise, sunset] of table) {
    const [lat, lon, timeZone] = CITIES[city], exact = core.sunTimes(solarNoon(DATES[season], lon), lat, lon);
    assert.ok(apart(clockTime(exact.sunriseMs, timeZone), sunrise) <= 3, `${city} ${season} sunrise ${clockTime(exact.sunriseMs, timeZone)} vs ${sunrise}`);
    assert.ok(apart(clockTime(exact.sunsetMs, timeZone), sunset) <= 3, `${city} ${season} sunset ${clockTime(exact.sunsetMs, timeZone)} vs ${sunset}`);
    // What a reader gets from the zone name alone (the table's rounded city coordinates) is as good.
    const place = core.zoneCoordinates(timeZone), rounded = core.sunTimes(solarNoon(DATES[season], lon), place.lat, place.lon);
    assert.ok(apart(clockTime(rounded.sunriseMs, timeZone), sunrise) <= 3 && apart(clockTime(rounded.sunsetMs, timeZone), sunset) <= 3, `${city} ${season} by zone`);
  }
});

test('day length follows latitude: longest in the north in June, in the south in December, even at the equinoxes', () => {
  const northward = ['Sydney', 'Sao Paulo', 'Nairobi', 'Tokyo', 'New York', 'London', 'Reykjavik'];
  const length = (city, date) => { const [lat, lon] = CITIES[city], day = core.sunTimes(solarNoon(date, lon), lat, lon); return day.sunsetMs - day.sunriseMs; };
  const june = northward.map(city => length(city, DATES.june)), december = northward.map(city => length(city, DATES.december));
  for (let i = 1; i < northward.length; i++) {
    assert.ok(june[i] > june[i - 1], `June: ${northward[i]} has more daylight than ${northward[i - 1]}`);
    assert.ok(december[i] < december[i - 1], `December: ${northward[i]} has less daylight than ${northward[i - 1]}`);
  }
  assert.ok(june.at(-1) > 20 * HOUR && december.at(-1) < 5 * HOUR);   // Reykjavik's white nights and short days
  for (const city of northward) for (const date of [DATES.march, DATES.september]) {
    const hours = length(city, date) / HOUR;
    assert.ok(hours > 12 && hours < 12.4, `${city} ${date}: ${hours} h`);   // a little over 12 h: refraction and the sun's width
  }
  // On the equator the day barely changes all year.
  for (const date of Object.values(DATES)) assert.ok(Math.abs(length('Nairobi', date) - 12.12 * HOUR) < 6 * MINUTE);
});

test('polar day and polar night are reported, and the theme falls back to the plain clock there', () => {
  const tromso = [69.6492, 18.9553], longyearbyen = [78.2232, 15.6267];
  for (const [lat, lon] of [tromso, longyearbyen]) {
    assert.deepEqual(core.sunTimes(solarNoon(DATES.december, lon), lat, lon), {sunriseMs: null, sunsetMs: null, polar: 'night'});
    assert.deepEqual(core.sunTimes(solarNoon(DATES.june, lon), lat, lon), {sunriseMs: null, sunsetMs: null, polar: 'day'});
    assert.equal(core.sunTimes(solarNoon(DATES.march, lon), lat, lon).polar, null);
  }
  assert.equal(core.sunTimes(solarNoon(DATES.december, 0), -90, 0).polar, 'day'); assert.equal(core.sunTimes(solarNoon(DATES.december, 0), 90, 0).polar, 'night');
  // Longyearbyen has its own zone. Winter (UTC+1): 07:00-19:00 local is 06:00-18:00 UTC.
  const winter = hour => core.daylight(Date.UTC(2026, 11, 21, hour, 30), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 60});
  assert.deepEqual(winter(5), {isDay: false, sunriseMs: Date.UTC(2026, 11, 21, 6), sunsetMs: Date.UTC(2026, 11, 21, 18), nextChangeMs: Date.UTC(2026, 11, 21, 6), source: 'clock'});
  assert.deepEqual(winter(6), {isDay: true, sunriseMs: Date.UTC(2026, 11, 21, 6), sunsetMs: Date.UTC(2026, 11, 21, 18), nextChangeMs: Date.UTC(2026, 11, 21, 18), source: 'clock'});
  assert.deepEqual(winter(18), {isDay: false, sunriseMs: Date.UTC(2026, 11, 21, 6), sunsetMs: Date.UTC(2026, 11, 21, 18), nextChangeMs: Date.UTC(2026, 11, 22, 6), source: 'clock'});
  // Summer (UTC+2), the midnight sun: still the clock, so the page is dark at night.
  const summer = core.daylight(Date.UTC(2026, 5, 21, 22, 0), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 120});
  assert.equal(summer.source, 'clock'); assert.equal(summer.isDay, false); assert.equal(summer.nextChangeMs, Date.UTC(2026, 5, 22, 5));
  assert.equal(core.resolve('auto', Date.UTC(2026, 5, 21, 10, 0), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 120}).theme, 'light');
  assert.equal(core.daylight(Date.UTC(2026, 11, 21, 12, 0), {timeZone: 'Antarctica/McMurdo', offsetMinutes: 780}).source, 'clock');
  // With no offset either, the device's own clock is used; whatever it is, the answer is complete.
  const bare = core.daylight(Date.UTC(2026, 11, 21, 12, 0), {timeZone: 'Arctic/Longyearbyen'});
  assert.equal(bare.source, 'clock'); assert.ok(bare.nextChangeMs > Date.UTC(2026, 11, 21, 12, 0) && bare.nextChangeMs <= Date.UTC(2026, 11, 22, 12, 0));
  // Out of the polar seasons the same zone follows the real sun again.
  assert.equal(core.daylight(Date.UTC(2026, 2, 20, 12, 0), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 60}).source, 'zone');
});

test('on the eve of a polar season the next switch is by the clock, and nobody calls it a sunrise', () => {
  const place = core.zoneCoordinates('Arctic/Longyearbyen'), status = (now, env) => createTheme({now: () => now, ...env}).describe();
  // 26 October 2026 is Longyearbyen's last day with a sun (up for about an hour at midday); the 27th has none.
  const winter = {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 60}, last = core.sunTimes(Date.UTC(2026, 9, 26, 11), place.lat, place.lon);
  assert.equal(last.polar, null); assert.ok(last.sunsetMs - last.sunriseMs < 2 * HOUR);
  assert.equal(core.sunTimes(Date.UTC(2026, 9, 27, 11), place.lat, place.lon).polar, 'night');
  assert.deepEqual(core.daylight(last.sunsetMs - 1, winter), {isDay: true, sunriseMs: last.sunriseMs, sunsetMs: last.sunsetMs, nextChangeMs: last.sunsetMs, source: 'zone'});
  // After that sunset nothing rises tomorrow: light comes back at 07:00 on the clock (06:00 UTC), and the answer says so.
  assert.deepEqual(core.daylight(last.sunsetMs + MINUTE, winter), {isDay: false, sunriseMs: last.sunriseMs, sunsetMs: last.sunsetMs, nextChangeMs: Date.UTC(2026, 9, 27, 6), source: 'clock'});
  assert.match(status(last.sunsetMs + MINUTE, winter), /^Auto · dark until 7:00\sAM$/);
  assert.match(status(last.sunsetMs - MINUTE, winter), /^Auto · light until sunset, about 12:\d\d\sPM$/);
  // The evening before, there is still a sunrise to wait for.
  const before = core.daylight(Date.UTC(2026, 9, 25, 18), winter);
  assert.equal(before.source, 'zone'); assert.equal(before.nextChangeMs, last.sunriseMs); assert.match(status(Date.UTC(2026, 9, 25, 18), winter), /^Auto · dark until sunrise, about 1[01]:\d\d\sAM$/);
  // The same on the eve of the midnight sun: 18 April's sunset (after midnight on the clock, UTC+2) is the last until August.
  const summer = {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 120}, final = core.sunTimes(Date.UTC(2026, 3, 18, 11), place.lat, place.lon);
  assert.equal(final.polar, null); assert.equal(core.sunTimes(Date.UTC(2026, 3, 19, 11), place.lat, place.lon).polar, 'day');
  const dusk = core.daylight(final.sunsetMs + MINUTE, summer);
  assert.equal(dusk.isDay, false); assert.equal(dusk.source, 'clock'); assert.equal(dusk.nextChangeMs, Date.UTC(2026, 3, 19, 5));
  assert.match(status(final.sunsetMs + MINUTE, summer), /^Auto · dark until 7:00\sAM$/);
});

test('zone names resolve to their city, legacy aliases to the same place, and nothing else resolves', () => {
  const near = (zone, lat, lon) => { const place = core.zoneCoordinates(zone); assert.ok(place && Math.abs(place.lat - lat) <= 0.15 && Math.abs(place.lon - lon) <= 0.15, `${zone} -> ${JSON.stringify(place)}`); };
  for (const [lat, lon, zone] of Object.values(CITIES)) near(zone, lat, lon);
  near('Asia/Kolkata', 22.53, 88.37); near('Europe/Amsterdam', 52.37, 4.9); near('Europe/Oslo', 59.92, 10.75); near('Pacific/Auckland', -36.87, 174.77);
  near('America/Argentina/Buenos_Aires', -34.6, -58.45); near('America/Los_Angeles', 34.05, -118.24); near('Pacific/Kiritimati', 1.87, -157.33);
  const aliases = {'Asia/Calcutta': 'Asia/Kolkata', 'US/Eastern': 'America/New_York', 'US/Pacific': 'America/Los_Angeles', 'Europe/Kiev': 'Europe/Kyiv',
    'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Katmandu': 'Asia/Kathmandu', 'America/Buenos_Aires': 'America/Argentina/Buenos_Aires', 'America/Indianapolis': 'America/Indiana/Indianapolis',
    'Australia/NSW': 'Australia/Sydney', Japan: 'Asia/Tokyo', GB: 'Europe/London', 'Brazil/East': 'America/Sao_Paulo', Iceland: 'Atlantic/Reykjavik',
    'Atlantic/Faeroe': 'Atlantic/Faroe', 'America/Godthab': 'America/Nuuk', PST8PDT: 'America/Los_Angeles', 'asia/tokyo': 'Asia/Tokyo', 'AMERICA/NEW_YORK': 'America/New_York'};
  for (const [alias, target] of Object.entries(aliases)) {
    assert.ok(core.zoneCoordinates(target), target);
    assert.deepEqual(core.zoneCoordinates(alias), core.zoneCoordinates(target), `${alias} -> ${target}`);
  }
  // Names with no place, and anything that is not a zone name at all.
  for (const nowhere of ['UTC', 'GMT', 'Etc/UTC', 'Etc/GMT+5', 'Mars/Olympus', 'America', 'America/', '/New_York', 'New_York', '', ' ', '__proto__', 'constructor', 'toString',
    'America/New_York ', 'x'.repeat(65), 'America/New_York'.repeat(400), null, undefined, 0, 40.7, {}, [], ['Asia/Tokyo'], () => 'Asia/Tokyo', Symbol('zone')])
    assert.equal(core.zoneCoordinates(nowhere), null, String(nowhere).slice(0, 40));
  // Each answer is a fresh object: a caller cannot corrupt the table.
  core.zoneCoordinates('Asia/Tokyo').lat = 0; assert.equal(core.zoneCoordinates('Asia/Tokyo').lat, 35.7);
});

test('every place-based zone this runtime can report has coordinates', () => {
  const zones = Intl.supportedValuesOf('timeZone').filter(zone => zone.includes('/') && !zone.startsWith('Etc/'));
  const unknown = zones.filter(zone => !core.zoneCoordinates(zone));
  // A newer runtime may know a zone or two younger than the table; a real hole is far bigger.
  assert.ok(zones.length > 300 && unknown.length <= zones.length * 0.02, `${unknown.length} of ${zones.length} unknown: ${unknown.slice(0, 20).join(', ')}`);
  for (const zone of zones) {
    const place = core.zoneCoordinates(zone);
    if (place) assert.ok(Math.abs(place.lat) <= 90 && Math.abs(place.lon) <= 180 && Number.isFinite(place.lat + place.lon), zone);
  }
});

const ZONE_TAB = '/usr/share/zoneinfo/zone.tab';
test('the built-in zone table agrees with the system tz database where one is installed', {skip: !existsSync(ZONE_TAB)}, () => {
  // ISO 6709 as the tz database writes it: ±DDMM±DDDMM or ±DDMMSS±DDDMMSS.
  const degrees = (sign, d, m, s) => (sign === '-' ? -1 : 1) * (Number(d) + Number(m) / 60 + Number(s || 0) / 3600);
  let checked = 0, known = 0;
  for (const line of readFileSync(ZONE_TAB, 'utf8').split('\n')) {
    const [, coordinates, zone] = line.startsWith('#') ? [] : line.split('\t');
    const match = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(coordinates || '');
    if (!match || !zone) continue;
    checked++;
    const place = core.zoneCoordinates(zone);
    if (!place) continue;
    known++;
    // The table is rounded to a tenth of a degree; half a degree leaves room for the database revising a city.
    assert.ok(Math.abs(place.lat - degrees(match[1], match[2], match[3], match[4])) <= 0.5, `${zone} latitude`);
    assert.ok(Math.abs(place.lon - degrees(match[5], match[6], match[7], match[8])) <= 0.5, `${zone} longitude`);
  }
  assert.ok(checked > 300 && known >= checked * 0.95, `${known} of ${checked} system zones known`);
});

test('an unknown zone falls back to the UTC offset, and no usable offset falls back to the clock', () => {
  // India's offset with a zone name the table does not know: the sun over the equator at 82.5°E.
  const now = Date.UTC(2026, 5, 21, 6, 30), india = core.daylight(now, {timeZone: 'Mars/Olympus', offsetMinutes: 330});
  assert.equal(india.source, 'offset'); assert.equal(india.isDay, true);
  const local = ms => (ms + 330 * MINUTE) % DAY / HOUR;
  assert.ok(Math.abs(local(india.sunriseMs) - 6) < 0.4 && Math.abs(local(india.sunsetMs) - 18) < 0.4, `${local(india.sunriseMs)} to ${local(india.sunsetMs)}`);
  assert.equal(india.nextChangeMs, india.sunsetMs);
  assert.deepEqual(core.daylight(now, {offsetMinutes: 330}), india); assert.deepEqual(core.daylight(now, {timeZone: 'UTC', offsetMinutes: 330}), india);
  // The far ends of the real offset range still give a sensible local day.
  for (const offsetMinutes of [-720, -210, 0, 345, 765, 840]) {
    const sky = core.daylight(now, {offsetMinutes}), localHour = ms => ((ms + offsetMinutes * MINUTE) % DAY + DAY) % DAY / HOUR;
    assert.equal(sky.source, 'offset'); assert.ok(Math.abs(localHour(sky.sunriseMs) - 6) < 0.4 && Math.abs(localHour(sky.sunsetMs) - 18) < 0.4, String(offsetMinutes));
    assert.ok(sky.nextChangeMs > now && sky.nextChangeMs - now < DAY);
  }
  // A known zone always wins over the offset.
  assert.equal(core.daylight(now, {timeZone: 'Asia/Kolkata', offsetMinutes: 330}).source, 'zone');
  // Offsets that cannot be real leave only the device clock: 07:00-19:00 on it.
  const device = -new Date(now).getTimezoneOffset(), hour = ((now + device * MINUTE) % DAY + DAY) % DAY / HOUR;
  for (const offsetMinutes of [undefined, null, NaN, Infinity, -Infinity, 841, -841, 100_000, '330', {}, []]) {
    const sky = core.daylight(now, {timeZone: 'Mars/Olympus', offsetMinutes});
    assert.equal(sky.source, 'clock', String(offsetMinutes)); assert.equal(sky.isDay, hour >= 7 && hour < 19);
    assert.equal(sky.sunsetMs - sky.sunriseMs, 12 * HOUR); assert.ok(sky.nextChangeMs > now && sky.nextChangeMs - now <= 12 * HOUR);
  }
  for (const env of [undefined, null, {}, 'Asia/Tokyo', 42]) assert.equal(core.daylight(now, env).source, 'clock');
});

test('the next change is always ahead: right before and after sunrise, sunset and midnight', () => {
  const place = core.zoneCoordinates('America/New_York'), noon = Date.UTC(2026, 11, 21, 17, 0);
  const today = core.sunTimes(noon, place.lat, place.lon), tomorrow = core.sunTimes(noon + DAY, place.lat, place.lon), yesterday = core.sunTimes(noon - DAY, place.lat, place.lon);
  const at = ms => core.daylight(ms, NEW_YORK);
  const expected = [
    [today.sunriseMs - MINUTE, false, today.sunriseMs], [today.sunriseMs - 1, false, today.sunriseMs],
    [today.sunriseMs, true, today.sunsetMs], [today.sunriseMs + MINUTE, true, today.sunsetMs], [noon, true, today.sunsetMs],
    [today.sunsetMs - MINUTE, true, today.sunsetMs], [today.sunsetMs - 1, true, today.sunsetMs],
    // After today's sunset the next change is TOMORROW's sunrise, before and after midnight alike.
    [today.sunsetMs, false, tomorrow.sunriseMs], [today.sunsetMs + MINUTE, false, tomorrow.sunriseMs],
    [Date.UTC(2026, 11, 22, 4, 59), false, tomorrow.sunriseMs], [Date.UTC(2026, 11, 22, 5, 0), false, tomorrow.sunriseMs], [Date.UTC(2026, 11, 22, 5, 1), false, tomorrow.sunriseMs],
    // ... and by the sun's own midnight at that longitude (about 04:54 UTC), where the solar day turns over.
    [Date.UTC(2026, 11, 22, 4, 50), false, tomorrow.sunriseMs], [Date.UTC(2026, 11, 22, 4, 58), false, tomorrow.sunriseMs],
    [tomorrow.sunriseMs - 1, false, tomorrow.sunriseMs], [tomorrow.sunriseMs, true, tomorrow.sunsetMs],
    // Early on the 21st, before sunrise, "today" has not started and yesterday's sunset is behind us.
    [yesterday.sunsetMs + MINUTE, false, today.sunriseMs], [Date.UTC(2026, 11, 21, 5, 0), false, today.sunriseMs]];
  for (const [now, isDay, nextChangeMs] of expected) {
    const sky = at(now);
    assert.equal(sky.isDay, isDay, new Date(now).toISOString()); assert.equal(sky.nextChangeMs, nextChangeMs, new Date(now).toISOString());
    assert.ok(sky.nextChangeMs > now); assert.equal(sky.source, 'zone');
  }
  assert.ok(tomorrow.sunriseMs - today.sunriseMs > DAY - 2 * MINUTE && tomorrow.sunriseMs - today.sunriseMs < DAY + 2 * MINUTE);
  // sunriseMs/sunsetMs describe the solar day that contains "now".
  assert.equal(at(noon).sunriseMs, today.sunriseMs); assert.equal(at(noon).sunsetMs, today.sunsetMs); assert.equal(at(Date.UTC(2026, 11, 22, 5, 1)).sunriseMs, tomorrow.sunriseMs);
  // Reykjavik in June: sunset is after the clock's midnight, and the short night still ends at the right sunrise.
  const iceland = {timeZone: 'Atlantic/Reykjavik', offsetMinutes: 0}, late = Date.UTC(2026, 5, 21, 23, 50), night = Date.UTC(2026, 5, 22, 1, 0);
  assert.equal(core.daylight(late, iceland).isDay, true);
  assert.ok(core.daylight(late, iceland).nextChangeMs > Date.UTC(2026, 5, 22, 0, 0) && core.daylight(late, iceland).nextChangeMs < Date.UTC(2026, 5, 22, 0, 10));
  assert.equal(core.daylight(night, iceland).isDay, false);
  assert.ok(core.daylight(night, iceland).nextChangeMs > Date.UTC(2026, 5, 22, 2, 50) && core.daylight(night, iceland).nextChangeMs < Date.UTC(2026, 5, 22, 3, 0));
});

test('through a whole year, in every zone, the answer flips exactly at the next change and never before', () => {
  const zones = Intl.supportedValuesOf('timeZone').filter(zone => core.zoneCoordinates(zone));
  let checked = 0, longest = 0;
  for (const [index, timeZone] of zones.entries()) {
    const place = core.zoneCoordinates(timeZone), env = {timeZone, offsetMinutes: Math.round(place.lon / 15) * 60};
    // Every fifth day at a time of day that drifts, so all hours and both sides of midnight are met.
    for (let day = index % 5; day < 365; day += 5) {
      const now = Date.UTC(2026, 0, 1) + day * DAY + (day * 97 + index * 13) % 1440 * MINUTE, sky = core.daylight(now, env);
      assert.ok(sky.nextChangeMs > now && Number.isSafeInteger(sky.nextChangeMs), `${timeZone} ${new Date(now).toISOString()}`);
      assert.ok(sky.nextChangeMs - now < 25 * HOUR, `${timeZone} ${new Date(now).toISOString()} waits ${(sky.nextChangeMs - now) / HOUR} h`);
      longest = Math.max(longest, sky.nextChangeMs - now);
      assert.equal(typeof sky.isDay, 'boolean'); assert.ok(sky.sunriseMs < sky.sunsetMs);
      // Away from the polar circles the sun is the only rule, so the flip is exact.
      if (Math.abs(place.lat) < 60) {
        assert.equal(sky.source, 'zone');
        assert.equal(core.daylight(sky.nextChangeMs - 1, env).isDay, sky.isDay, `${timeZone} just before the change`);
        assert.equal(core.daylight(sky.nextChangeMs, env).isDay, !sky.isDay, `${timeZone} at the change`);
        assert.equal(core.daylight(sky.nextChangeMs - 1, env).nextChangeMs, sky.nextChangeMs);
      }
      checked++;
    }
  }
  assert.ok(checked > 20_000 && longest > 12 * HOUR);
});

test('the sun maths and schedule never throw or return a broken answer, whatever they are given', () => {
  const junk = [undefined, null, NaN, Infinity, -Infinity, '12', {}, [], 9e15, -9e15, true];
  for (const value of junk) {
    assert.deepEqual(core.sunTimes(value, 40, -74), {sunriseMs: null, sunsetMs: null, polar: null});
    if (value !== 9e15 && value !== -9e15) {
      assert.deepEqual(core.sunTimes(AFTERNOON, value, -74), {sunriseMs: null, sunsetMs: null, polar: null});
      assert.deepEqual(core.sunTimes(AFTERNOON, 40, value), {sunriseMs: null, sunsetMs: null, polar: null});
    }
    // A broken clock reading is replaced by the real time rather than propagated.
    const sky = core.daylight(value, NEW_YORK);
    assert.ok(Number.isFinite(sky.nextChangeMs) && typeof sky.isDay === 'boolean');
    assert.ok(['light', 'dark'].includes(core.resolve('auto', value, value).theme));
  }
  assert.equal(core.sunTimes(AFTERNOON, 91, 0).polar, null); assert.equal(core.sunTimes(AFTERNOON, 91, 0).sunriseMs, null);
  // Longitude wraps: 286°E is 74°W, and even an absurd one gives a day near the instant asked about.
  assert.deepEqual(core.sunTimes(AFTERNOON, 40.7, 286), core.sunTimes(AFTERNOON, 40.7, -74)); assert.deepEqual(core.sunTimes(AFTERNOON, 40.7, -434), core.sunTimes(AFTERNOON, 40.7, -74));
  for (const lon of [1e300, -1e300, 123456789.5]) {
    const far = core.sunTimes(AFTERNOON, 40.7, lon);
    assert.ok(Number.isSafeInteger(far.sunriseMs) && far.sunriseMs < far.sunsetMs && Math.abs(far.sunriseMs - AFTERNOON) < DAY && Math.abs(far.sunsetMs - AFTERNOON) < DAY, String(lon));
  }
});

test('a fixed choice is honoured day or night, and anything else means auto', () => {
  for (const now of [AFTERNOON, EVENING]) {
    const sky = core.daylight(now, NEW_YORK);
    assert.deepEqual(core.resolve('light', now, NEW_YORK), {theme: 'light', mode: 'light', ...sky});
    assert.deepEqual(core.resolve('dark', now, NEW_YORK), {theme: 'dark', mode: 'dark', ...sky});
    assert.deepEqual(core.resolve('auto', now, NEW_YORK), {theme: now === AFTERNOON ? 'light' : 'dark', mode: 'auto', ...sky});
    for (const mode of [undefined, null, '', 'LIGHT', 'night', 'system', 1, {}, ['dark']]) assert.deepEqual(core.resolve(mode, now, NEW_YORK), core.resolve('auto', now, NEW_YORK));
  }
  assert.deepEqual(core.MODES, ['auto', 'light', 'dark']); assert.ok(Object.isFrozen(core) && Object.isFrozen(core.MODES));
});

test('the saved choice is read defensively: junk, missing or throwing storage all mean auto', () => {
  for (const mode of ['auto', 'light', 'dark']) assert.equal(core.readMode(memoryStorage({[KEY]: mode})), mode);
  for (const saved of ['', 'Light', 'DARK', ' dark', 'dark ', 'blue', 'null', 'true', '1', '{"mode":"dark"}', 'x'.repeat(100_000)]) assert.equal(core.readMode(memoryStorage({[KEY]: saved})), 'auto', saved.slice(0, 20));
  for (const value of [null, undefined, 0, 1, true, {}, ['dark'], {mode: 'dark'}]) assert.equal(core.readMode({getItem: () => value}), 'auto');
  assert.equal(core.readMode(memoryStorage({'xeris:explorer:other': 'dark'})), 'auto');
  for (const storage of [blockedStorage, null, undefined, {}, 'dark', 7, {getItem: 'dark'}]) assert.equal(core.readMode(storage), 'auto');
  // Writing: only real modes are stored, under the one key, and a refusal is reported, not thrown.
  const storage = memoryStorage();
  for (const mode of ['dark', 'light', 'auto']) { assert.equal(core.writeMode(storage, mode), true); assert.equal(core.readMode(storage), mode); }
  assert.deepEqual(storage.writes, [[KEY, 'dark'], [KEY, 'light'], [KEY, 'auto']]); assert.equal(core.STORAGE_KEY, KEY);
  for (const mode of ['', 'Dark', 'night', null, undefined, 3, {}]) assert.equal(core.writeMode(storage, mode), false);
  assert.equal(storage.writes.length, 3);
  for (const broken of [blockedStorage, null, undefined, {}]) assert.equal(core.writeMode(broken, 'dark'), false);
});

test('applying a theme sets it on <html> and keeps one theme-color in step', () => {
  const site = page();
  assert.equal(core.apply(site.document, 'light'), true);
  assert.equal(site.shown(), 'light'); assert.equal(site.metas.length, 1); assert.equal(site.metas[0].name, 'theme-color'); assert.equal(site.metas[0].content, '#F5F7FC');
  assert.equal(core.apply(site.document, 'dark'), true);
  assert.equal(site.shown(), 'dark'); assert.equal(site.metas.length, 1); assert.equal(site.metas[0].content, '#010414');
  // A page that already carries the tag has it updated, not duplicated.
  const existing = page(); existing.metas.push({name: 'theme-color', content: '#000000'});
  core.apply(existing.document, 'light'); assert.deepEqual(existing.metas, [{name: 'theme-color', content: '#F5F7FC'}]);
  for (const theme of ['auto', '', 'Light', null, undefined, 'light dark', {}]) assert.equal(core.apply(site.document, theme), false);
  assert.equal(site.shown(), 'dark'); assert.equal(site.metas[0].content, '#010414');
  // No <head> yet, or no page at all: the theme attribute is what matters; nothing throws.
  const headless = {documentElement: {dataset: {}}, querySelector: () => null, createElement: () => ({}), head: null};
  assert.equal(core.apply(headless, 'light'), true); assert.equal(headless.documentElement.dataset.theme, 'light');
  for (const broken of [null, undefined, {}, {documentElement: null}]) assert.equal(core.apply(broken, 'dark'), false);
  assert.deepEqual({...core.THEME_COLORS}, {light: '#F5F7FC', dark: '#010414'});
});

test('the head script decides before first paint, and a ?theme= link is honoured without being saved', () => {
  const night = {nowMs: EVENING, ...NEW_YORK}, day = {nowMs: AFTERNOON, ...NEW_YORK};
  let site = page(), storage = memoryStorage();
  assert.deepEqual(core.boot({...night, document: site.document, location: site.location, storage}), core.resolve('auto', EVENING, NEW_YORK));
  assert.equal(site.shown(), 'dark'); assert.equal(site.metas[0].content, '#010414'); assert.equal(core.bootOverride(site.document), null);
  site = page(); core.boot({...day, document: site.document, location: site.location, storage}); assert.equal(site.shown(), 'light');
  // The reader's saved choice beats the sun ...
  site = page(); storage = memoryStorage({[KEY]: 'dark'});
  assert.equal(core.boot({...day, document: site.document, location: site.location, storage}).mode, 'dark'); assert.equal(site.shown(), 'dark');
  // ... and a link beats both, for this page view only.
  site = page({search: '?network=mainnet&theme=light'});
  const linked = core.boot({...night, document: site.document, location: site.location, storage});
  assert.equal(linked.mode, 'light'); assert.equal(site.shown(), 'light'); assert.deepEqual(storage.writes, []); assert.equal(storage.getItem(KEY), 'dark');
  assert.equal(core.bootOverride(site.document), 'light'); assert.equal(core.bootOverride(page().document), null); assert.equal(core.bootOverride(null), null);
  site = page({search: '?theme=auto'}); assert.equal(core.boot({...night, document: site.document, location: site.location, storage}).mode, 'auto'); assert.equal(site.shown(), 'dark');
  assert.equal(core.queryMode('?theme=DARK'), 'dark'); assert.equal(core.queryMode('theme=light'), 'light'); assert.equal(core.queryMode('?a=1&theme=auto&b=2'), 'auto');
  for (const search of ['', '?', '?theme', '?theme=', '?theme=blue', '?theme=dark%20', '?themes=dark', '?xtheme=dark', '?theme=night&theme=dark', '#theme=dark', '?theme=dark&pad=' + 'x'.repeat(5000),
    null, undefined, 7, {}, ['?theme=dark']]) assert.equal(core.queryMode(search), null, String(search).slice(0, 30));
  // Blocked storage, an unreadable address and a missing zone each fall back; nothing throws.
  site = page();
  const hostile = core.boot({document: site.document, storage: blockedStorage, location: {get search() { throw new Error('opaque origin'); }}, nowMs: AFTERNOON, timeZone: undefined, offsetMinutes: NaN});
  assert.equal(hostile.mode, 'auto'); assert.equal(hostile.source, 'clock'); assert.ok(['light', 'dark'].includes(site.shown()));
  site = page(); assert.ok(core.boot({document: site.document, storage: null, location: null})); assert.ok(['light', 'dark'].includes(site.shown()));
  // No page (this test process has none): nothing to do.
  assert.equal(core.boot(), null); assert.equal(core.boot({document: null}), null); assert.equal(core.boot({document: {}}), null);
});

test('theme-core.js is a classic script: no module syntax, and it themes the page as it loads', () => {
  const source = readFileSync(new URL('../src/theme-core.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*(import|export)\b/m);
  const load = ({search = '', saved = null, storageBlocked = false, extras = {URLSearchParams}} = {}) => {
    const site = page({search}), storage = memoryStorage(saved ? {[KEY]: saved} : {}), sandbox = {document: site.document, location: site.location, ...extras};
    Object.defineProperty(sandbox, 'localStorage', {get() { if (storageBlocked) throw new Error('SecurityError'); return storage; }, enumerable: true});
    // Runs as a plain <script> would: a module-only construct would be a SyntaxError here.
    new vm.Script(source, {filename: 'theme-core.js'}).runInNewContext(sandbox);
    return {site, storage, api: sandbox.XerisThemeCore};
  };
  let loaded = load({saved: 'dark'});
  assert.equal(loaded.site.shown(), 'dark'); assert.equal(loaded.site.metas[0].content, '#010414'); assert.equal(typeof loaded.api.daylight, 'function');
  loaded = load({saved: 'light'}); assert.equal(loaded.site.shown(), 'light'); assert.equal(loaded.site.metas[0].content, '#F5F7FC');
  loaded = load({saved: 'dark', search: '?theme=light'});
  assert.equal(loaded.site.shown(), 'light'); assert.deepEqual(loaded.storage.writes, []); assert.equal(loaded.api.bootOverride(loaded.site.document), 'light');
  // Auto with whatever clock this machine has; blocked storage; and a browser with no URLSearchParams.
  assert.ok(['light', 'dark'].includes(load().site.shown()));
  assert.ok(['light', 'dark'].includes(load({storageBlocked: true}).site.shown()));
  loaded = load({saved: 'light', search: '?theme=dark', extras: {}}); assert.equal(loaded.site.shown(), 'light');
  // Loading it twice (say, once more as a module) keeps the first instance and what it decided.
  const sandbox = {document: page({search: '?theme=dark'}).document, location: {search: '?theme=dark'}, localStorage: memoryStorage(), URLSearchParams};
  const script = new vm.Script(source), context = vm.createContext(sandbox);
  script.runInContext(context); const first = sandbox.XerisThemeCore; sandbox.location.search = ''; script.runInContext(context);
  assert.equal(sandbox.XerisThemeCore, first); assert.equal(first.bootOverride(sandbox.document), 'dark'); assert.equal(sandbox.document.documentElement.dataset.theme, 'dark');
  // Imported here with no page, it only defined the API.
  assert.equal(globalThis.document, undefined); assert.equal(typeof core.boot, 'function');
});

test('auto switches to dark at sunset, back to light at the next sunrise, and keeps re-arming', () => {
  const time = timeline(AFTERNOON), site = page(), seen = [], sky = core.daylight(AFTERNOON, NEW_YORK);
  const theme = controller(time, site);
  theme.subscribe(state => seen.push([state.theme, time.now()]));
  assert.equal(time.pending.size, 0);   // nothing runs until start()
  theme.start();
  assert.equal(site.shown(), 'light'); assert.equal(theme.theme(), 'light'); assert.equal(time.pending.size, 1);
  time.runTo(sky.sunsetMs - 1);
  assert.equal(site.shown(), 'light'); assert.equal(time.pending.size, 1); assert.deepEqual(seen, []);
  time.runTo(sky.sunsetMs);
  assert.equal(site.shown(), 'dark'); assert.equal(theme.theme(), 'dark'); assert.equal(site.metas[0].content, '#010414');
  assert.deepEqual(seen, [['dark', sky.sunsetMs]]);
  // Re-armed for tomorrow's sunrise, through midnight, in bounded steps.
  const sunrise = theme.schedule().nextChangeMs;
  assert.ok(sunrise > Date.UTC(2026, 11, 22, 12, 0) && sunrise < Date.UTC(2026, 11, 22, 12, 30)); assert.ok(time.pending.size >= 1);
  time.runTo(sunrise - 1); assert.equal(site.shown(), 'dark');
  time.runTo(sunrise); assert.equal(site.shown(), 'light'); assert.deepEqual(seen, [['dark', sky.sunsetMs], ['light', sunrise]]);
  // ... and for the sunset after that.
  const sunset = theme.schedule().nextChangeMs;
  assert.ok(sunset > sky.sunsetMs + DAY - 2 * MINUTE && sunset < sky.sunsetMs + DAY + 2 * MINUTE);
  time.runTo(sunset); assert.equal(site.shown(), 'dark'); assert.equal(seen.length, 3);
  // No wait was ever longer than five minutes or shorter than a blink; many were needed.
  assert.ok(time.delays.length > 250 && time.delays.every(delay => delay >= 250 && delay <= 5 * MINUTE), `${Math.min(...time.delays)}..${Math.max(...time.delays)}`);
  theme.stop(); assert.equal(time.pending.size, 0);
});

test('a longer or shorter heartbeat can be chosen, a timer that fires early is harmless, and a fixed choice needs no timer', () => {
  const time = timeline(AFTERNOON), site = page(), sky = core.daylight(AFTERNOON, NEW_YORK);
  const theme = controller(time, site, {maxDelayMs: 30 * MINUTE});
  theme.start();
  assert.deepEqual(time.delays, [30 * MINUTE]);
  // A timer that fires a moment early finds it is still day and simply waits the rest out.
  time.jump(sky.sunsetMs - 40); const [early] = [...time.pending.values()]; time.pending.clear(); early.run();
  assert.equal(site.shown(), 'light'); assert.equal(time.delays.at(-1), 250);
  time.runTo(sky.sunsetMs + 210); assert.equal(site.shown(), 'dark');
  theme.setMode('light'); time.runTo(time.now() + 2000);
  assert.equal(site.shown(), 'light'); assert.equal(time.pending.size, 0);   // nothing to wait for
  time.runTo(time.now() + 3 * DAY); assert.equal(site.shown(), 'light');
  theme.setMode('auto'); assert.equal(time.pending.size, 1); assert.equal(site.shown(), core.resolve('auto', time.now(), NEW_YORK).theme);
  theme.stop();
  // Stopped, or not yet started, a choice is still applied but leaves no heartbeat running (only the 1.8 s fade).
  theme.setMode('light'); theme.setMode('auto'); time.runTo(time.now() + 2000); assert.equal(time.pending.size, 0);
  const idle = timeline(AFTERNOON), unstarted = controller(idle, page());
  unstarted.setMode('dark'); unstarted.setMode('auto'); idle.runTo(AFTERNOON + 2000); assert.equal(idle.pending.size, 0);
});

test('the fade class is added only when the theme really changes, and comes off again after 1.8 s', () => {
  const time = timeline(AFTERNOON), site = page(), sky = core.daylight(AFTERNOON, NEW_YORK);
  const theme = controller(time, site);
  theme.start();
  // The first apply only confirms what the head script painted: no fade.
  assert.deepEqual(site.added, []);
  time.runTo(sky.sunsetMs - 1); assert.deepEqual(site.added, []);   // many checks, no change
  time.runTo(sky.sunsetMs);
  assert.deepEqual(site.added, ['theme-transition']); assert.ok(site.classes.has('theme-transition')); assert.equal(site.shown(), 'dark');
  // The class goes on before the colours change, or there would be nothing to fade from.
  assert.deepEqual(site.changes, [['light', false], ['dark', true]]);
  time.runTo(sky.sunsetMs + 1799); assert.ok(site.classes.has('theme-transition'));
  time.runTo(sky.sunsetMs + 1800); assert.equal(site.classes.size, 0);
  // Choosing what is already showing changes nothing.
  theme.setMode('dark'); assert.equal(site.added.length, 1); assert.equal(site.classes.size, 0);
  // A real change by hand fades too. A second change mid-fade restarts the 1.8 s.
  theme.setMode('light'); assert.equal(site.added.length, 2); assert.ok(site.classes.has('theme-transition')); assert.equal(site.shown(), 'light');
  time.runTo(time.now() + 1000); theme.setMode('dark'); assert.equal(site.added.length, 3);
  time.runTo(time.now() + 1799); assert.ok(site.classes.has('theme-transition'));
  time.runTo(time.now() + 1); assert.equal(site.classes.size, 0);
  // Stopping mid-fade leaves no class and no timer behind.
  theme.setMode('light'); assert.ok(site.classes.has('theme-transition'));
  theme.stop(); assert.equal(site.classes.size, 0); assert.equal(time.pending.size, 0);
  // Before start(), the first choice is the first apply.
  const fresh = page(), other = controller(timeline(AFTERNOON), fresh);
  other.setMode('dark'); assert.equal(fresh.shown(), 'dark'); assert.deepEqual(fresh.added, []);
  other.setMode('light'); assert.deepEqual(fresh.added, ['theme-transition']);
});

test('a ?theme= link pins this page view in the controller too, and is never saved', () => {
  const storage = memoryStorage({[KEY]: 'light'}), site = page({search: '?network=mainnet&theme=dark'}), time = timeline(AFTERNOON);
  const theme = controller(time, site, {storage, location: site.location});
  assert.equal(theme.mode(), 'dark'); assert.equal(theme.theme(), 'dark'); assert.equal(theme.describe(), 'Always dark');
  theme.start(); time.runTo(AFTERNOON + 2 * DAY); theme.stop();
  assert.equal(site.shown(), 'dark'); assert.deepEqual(storage.writes, []); assert.equal(storage.getItem(KEY), 'light');
  // The next page view, without the link, is back to the saved choice.
  assert.equal(controller(timeline(AFTERNOON), page(), {storage, location: {search: '?network=mainnet'}}).mode(), 'light');
  for (const search of ['?theme=blue', '?theme=', '?themes=dark', '']) assert.equal(controller(timeline(AFTERNOON), null, {storage, location: {search}}).mode(), 'light', search);
  assert.equal(controller(timeline(AFTERNOON), null, {storage, location: {get search() { throw new Error('opaque'); }}}).mode(), 'light');
  // Another tab saving a choice does not disturb a pinned view ...
  theme.start(); storage.setItem(KEY, 'auto'); storage.writes.length = 0; site.view.fire('storage', {key: KEY}); assert.equal(theme.mode(), 'dark');
  // ... but the reader's own choice here replaces the link and is saved as usual.
  assert.equal(theme.setMode('light'), true);
  assert.equal(theme.mode(), 'light'); assert.equal(site.shown(), 'light'); assert.deepEqual(storage.writes, [[KEY, 'light']]);
  // From then on the view is an ordinary one again: a later choice in another tab is followed.
  storage.setItem(KEY, 'dark'); site.view.fire('storage', {key: KEY}); assert.equal(theme.mode(), 'dark'); assert.equal(site.shown(), 'dark');
  theme.stop();
  // If in-page navigation dropped the query before the controller was made, the head script still remembers it.
  const landed = page({search: '?theme=dark'}), saved = memoryStorage();
  core.boot({document: landed.document, location: landed.location, storage: saved, nowMs: AFTERNOON, ...NEW_YORK});
  const late = controller(timeline(AFTERNOON), landed, {storage: saved, location: {search: ''}});
  assert.equal(late.mode(), 'dark'); late.start(); assert.equal(landed.shown(), 'dark'); assert.deepEqual(landed.added, []); assert.deepEqual(saved.writes, []); late.stop();
});

test('the reader\'s choice is saved, applied at once, survives a reload, and works without storage', () => {
  const storage = memoryStorage(), site = page(), time = timeline(AFTERNOON), theme = controller(time, site, {storage});
  assert.equal(theme.mode(), 'auto'); theme.start(); assert.equal(site.shown(), 'light');
  assert.equal(theme.setMode('dark'), true);
  assert.equal(theme.mode(), 'dark'); assert.equal(theme.theme(), 'dark'); assert.equal(site.shown(), 'dark'); assert.equal(storage.getItem(KEY), 'dark');
  assert.deepEqual(theme.schedule(), core.resolve('dark', AFTERNOON, NEW_YORK)); assert.ok(Object.isFrozen(theme.schedule())); assert.ok(Object.isFrozen(theme));
  for (const junk of ['', 'Dark', 'night', null, undefined, 2, {}]) assert.equal(theme.setMode(junk), false);
  assert.equal(theme.mode(), 'dark'); assert.deepEqual(storage.writes, [[KEY, 'dark']]);
  theme.stop();
  assert.equal(controller(timeline(AFTERNOON), page(), {storage}).mode(), 'dark');   // the next visit
  // Storage that refuses everything: the choice still holds for this page view.
  const locked = page(), blocked = controller(timeline(AFTERNOON), locked, {storage: blockedStorage});
  assert.equal(blocked.mode(), 'auto'); assert.equal(blocked.setMode('dark'), true); assert.equal(blocked.mode(), 'dark'); assert.equal(locked.shown(), 'dark');
  const none = controller(timeline(AFTERNOON), null); assert.equal(none.setMode('dark'), true); assert.equal(none.theme(), 'dark');   // no page, no storage
});

test('listeners hear each real change once, and one that throws cannot stop the others', () => {
  const time = timeline(AFTERNOON), site = page(), theme = controller(time, site, {storage: memoryStorage()}), heard = [], second = [];
  const unsubscribe = theme.subscribe(state => { heard.push(`${state.mode}:${state.theme}`); assert.ok(Object.isFrozen(state)); });
  theme.subscribe(() => { throw new Error('a broken listener'); });
  theme.subscribe(state => second.push(state.nextChangeMs));
  assert.equal(typeof theme.subscribe('not a function'), 'function');
  theme.start(); assert.deepEqual(heard, []);   // nothing changed: the control already shows this
  theme.setMode('dark'); theme.setMode('dark'); theme.setMode('light'); theme.setMode('auto'); theme.setMode('auto');
  assert.deepEqual(heard, ['dark:dark', 'light:light', 'auto:light']); assert.equal(second.length, 3);
  time.runTo(AFTERNOON + HOUR); assert.equal(heard.length, 3);   // heartbeats with no change are silent
  unsubscribe(); unsubscribe();
  time.runTo(core.daylight(AFTERNOON, NEW_YORK).sunsetMs); assert.equal(heard.length, 3); assert.equal(second.length, 4);
  theme.stop();
  // A choice made before start() is heard as well.
  const early = controller(timeline(AFTERNOON), page()), early1 = [];
  early.subscribe(state => early1.push(state.theme)); early.setMode('dark'); assert.deepEqual(early1, ['dark']);
});

test('a laptop that slept through sunset is corrected the moment the tab is seen or focused again', () => {
  const time = timeline(AFTERNOON), site = page(), sky = core.daylight(AFTERNOON, NEW_YORK), theme = controller(time, site), heard = [];
  theme.subscribe(state => heard.push(state.theme));
  theme.start(); assert.equal(site.document.listening(), 1); assert.equal(site.view.listening(), 3);
  // Asleep: the clock moves on but no timer fires.
  time.jump(sky.sunsetMs + 2 * HOUR); assert.equal(site.shown(), 'light');
  site.document.visibilityState = 'hidden'; site.document.fire('visibilitychange'); assert.equal(site.shown(), 'light');   // nobody is looking
  site.document.visibilityState = 'visible'; site.document.fire('visibilitychange');
  assert.equal(site.shown(), 'dark'); assert.deepEqual(heard, ['dark']); assert.deepEqual(site.added, ['theme-transition']);
  // The stale timer was replaced by one aimed at the new next change.
  assert.equal([...time.pending.values()].filter(timer => timer.at > time.now() + 1800).length, 1);
  // The same through window focus, and a page restored from the back/forward cache.
  time.jump(theme.schedule().nextChangeMs + HOUR); site.view.fire('focus'); assert.equal(site.shown(), 'light');
  time.jump(theme.schedule().nextChangeMs + HOUR); site.view.fire('pageshow'); assert.equal(site.shown(), 'dark');
  // Travel: the device now reports another zone, and the next check follows it.
  const device = {timeZone: 'Asia/Tokyo', offsetMinutes: 540}, roaming = page();
  const traveller = createTheme({now: time.now, timeZone: () => device.timeZone, offsetMinutes: () => device.offsetMinutes, document: roaming.document,
    setTimeout: time.setTimeout, clearTimeout: time.clearTimeout});
  traveller.start(); assert.equal(roaming.shown(), core.resolve('auto', time.now(), device).theme); assert.equal(traveller.schedule().source, 'zone');
  const before = roaming.shown(); device.timeZone = 'America/Sao_Paulo'; device.offsetMinutes = -180; roaming.view.fire('focus');
  assert.equal(roaming.shown(), core.resolve('auto', time.now(), device).theme); assert.notEqual(roaming.shown(), before);
  traveller.stop();
  // After stop() nothing is listening and nothing is pending; start() can be called again.
  theme.stop(); assert.equal(site.document.listening(), 0); assert.equal(site.view.listening(), 0); assert.equal(time.pending.size, 0);
  const shown = site.shown(); time.jump(time.now() + 12 * HOUR); site.view.fire('focus'); site.document.fire('visibilitychange'); assert.equal(site.shown(), shown);
  theme.start(); theme.start(); assert.equal(site.document.listening(), 1); assert.equal(site.view.listening(), 3); assert.equal(time.pending.size, 1); theme.stop();
});

test('a choice saved in another tab is picked up here', () => {
  const storage = memoryStorage(), site = page(), time = timeline(AFTERNOON), theme = controller(time, site, {storage});
  theme.start(); assert.equal(site.shown(), 'light');
  storage.setItem(KEY, 'dark'); site.view.fire('storage', {key: 'xeris:explorer:block-times:v1'}); assert.equal(theme.mode(), 'auto');   // someone else's key
  site.view.fire('storage', {key: KEY}); assert.equal(theme.mode(), 'dark'); assert.equal(site.shown(), 'dark'); assert.deepEqual(site.added, ['theme-transition']);
  storage.removeItem(KEY); site.view.fire('storage', {key: null}); assert.equal(theme.mode(), 'auto'); assert.equal(site.shown(), 'light');   // storage cleared
  storage.setItem(KEY, 'purple'); site.view.fire('storage', {key: KEY}); assert.equal(theme.mode(), 'auto');
  assert.equal(storage.writes.filter(([, value]) => value !== 'dark' && value !== 'purple').length, 0);   // this tab wrote nothing
  theme.stop();
});

test('the status line is short and plain, and only calls a time sunrise or sunset when it knows the zone', () => {
  const at = (now, extra = {}) => createTheme({now: () => now, ...NEW_YORK, ...extra});
  // Sun times are for the zone's main city, so they are "about" (\s: some platforms use a narrow space before AM/PM).
  assert.match(at(AFTERNOON).describe(), /^Auto · light until sunset, about 4:32\sPM$/);
  assert.match(at(EVENING).describe(), /^Auto · dark until sunrise, about 7:17\sAM$/);
  assert.match(at(Date.UTC(2026, 11, 21, 10, 0)).describe(), /^Auto · dark until sunrise, about 7:17\sAM$/);
  assert.match(at(Date.UTC(2026, 5, 21, 16, 0), {offsetMinutes: -240}).describe(), /^Auto · light until sunset, about 8:31\sPM$/);
  const fixed = at(AFTERNOON, {storage: memoryStorage({[KEY]: 'light'})}); assert.equal(fixed.describe(), 'Always light'); fixed.setMode('dark'); assert.equal(fixed.describe(), 'Always dark');
  // Times are in the reader's zone and locale.
  assert.match(at(Date.UTC(2026, 11, 21, 3, 0), {timeZone: 'Asia/Tokyo', offsetMinutes: 540}).describe(), /^Auto · light until sunset, about 4:31\sPM$/);
  assert.equal(at(AFTERNOON, {locale: () => 'de-DE'}).describe(), 'Auto · light until sunset, about 16:32');
  assert.equal(at(AFTERNOON, {locale: 'en-GB'}).describe(), 'Auto · light until sunset, about 16:32');
  // A locale that cannot be used gives the English time, never the test machine's own way of writing it.
  for (const locale of [() => { throw new Error('no locale'); }, () => 'not a locale!', () => 42, null]) assert.match(at(AFTERNOON, {locale}).describe(), /^Auto · light until sunset, about 4:32\sPM$/);
  // Zone unknown: the switch is by the clock (here India's offset), and no sunrise or sunset is claimed.
  const unknown = at(Date.UTC(2026, 5, 21, 6, 30), {timeZone: 'Mars/Olympus', offsetMinutes: 330});
  assert.match(unknown.describe(), /^Auto · light until 6:\d\d\sPM$/); assert.equal(unknown.schedule().source, 'offset');
  assert.equal(at(Date.UTC(2026, 5, 21, 6, 30), {timeZone: null, offsetMinutes: 330}).describe(), unknown.describe());
  // Polar winter: the plain 7-to-7 clock rule.
  assert.match(at(Date.UTC(2026, 11, 21, 12, 0), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 60}).describe(), /^Auto · light until 7:00\sPM$/);
  assert.match(at(Date.UTC(2026, 11, 21, 20, 0), {timeZone: 'Arctic/Longyearbyen', offsetMinutes: 60}).describe(), /^Auto · dark until 7:00\sAM$/);
  for (const theme of [at(AFTERNOON), at(EVENING), unknown, fixed]) assert.ok(theme.describe().length <= 44, theme.describe());
});

test('with the device\'s own zone and clock, and with a broken clock, the controller still gives a full answer', () => {
  const theme = createTheme();
  assert.equal(theme.mode(), 'auto'); assert.ok(['light', 'dark'].includes(theme.theme()));
  const schedule = theme.schedule();
  assert.ok(schedule.nextChangeMs > Date.now() - 1000 && schedule.nextChangeMs < Date.now() + 25 * HOUR); assert.ok(['zone', 'offset', 'clock'].includes(schedule.source));
  assert.match(theme.describe(), /^Auto · (light|dark) until /);
  for (const now of [() => NaN, () => { throw new Error('no clock'); }, () => 'noon', () => undefined]) {
    const odd = createTheme({now, ...NEW_YORK});
    assert.ok(['light', 'dark'].includes(odd.theme())); assert.ok(odd.schedule().nextChangeMs > Date.now() - 1000); assert.match(odd.describe(), /^Auto · /);
  }
  // Settings that throw or make no sense fall through to the clock rule rather than failing.
  const lost = createTheme({now: () => AFTERNOON, timeZone: () => { throw new Error('no Intl'); }, offsetMinutes: () => NaN});
  assert.equal(lost.schedule().source, 'clock'); assert.match(lost.describe(), /^Auto · (light|dark)( until \d{1,2}:\d\d\s[AP]M)?$/);
  // A host with no timers at all still themes the page; it just cannot switch by itself,
  // and it skips the fade rather than leave the fade class on with nothing to remove it.
  for (const timers of [{setTimeout: null, clearTimeout: null}, {setTimeout() { throw new Error('no timers'); }, clearTimeout() { throw new Error('no timers'); }}]) {
    const site = page(), still = createTheme({now: () => AFTERNOON, ...NEW_YORK, document: site.document, ...timers});
    still.start(); assert.equal(site.shown(), 'light'); assert.equal(still.setMode('dark'), true); assert.equal(site.shown(), 'dark');
    assert.deepEqual(site.added, []); still.stop();
  }
  // A heartbeat that makes no sense is replaced by the default, and a huge one is capped at a day
  // (seen with a minimal core that never names a next change, so the heartbeat is the whole wait).
  const vague = {readMode: () => 'auto', writeMode: () => true, apply: () => true,
    resolve: mode => ({theme: 'light', mode, isDay: true, sunriseMs: null, sunsetMs: null, nextChangeMs: NaN, source: 'clock'})};
  for (const [maxDelayMs, expected] of [[NaN, 5 * MINUTE], [-1, 5 * MINUTE], [0, 5 * MINUTE], ['soon', 5 * MINUTE], [null, 5 * MINUTE], [Infinity, 5 * MINUTE], [2 ** 40, DAY], [1000, 1000]]) {
    const time = timeline(AFTERNOON), slow = createTheme({core: vague, now: time.now, maxDelayMs, location: {search: '?theme=dark'}, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout});
    slow.start(); assert.deepEqual(time.delays, [expected], String(maxDelayMs)); assert.equal(slow.mode(), 'auto'); assert.equal(slow.describe(), 'Auto · light'); slow.stop();
  }
});

test('if the head script never loaded, the reader\'s choice still works and auto follows the plain clock', () => {
  for (const missing of [null, {}, {resolve: () => ({})}, 'core']) {
    const storage = memoryStorage({[KEY]: 'dark'}), site = page(), time = timeline(AFTERNOON);
    const theme = createTheme({core: missing, storage, now: time.now, document: site.document, location: {search: '?theme=light'}, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout});
    assert.equal(theme.mode(), 'dark'); theme.start(); assert.equal(site.shown(), 'dark'); assert.equal(theme.describe(), 'Always dark');
    assert.equal(theme.setMode('light'), true); assert.equal(site.shown(), 'light'); assert.equal(storage.getItem(KEY), 'light'); assert.deepEqual(site.added, ['theme-transition']);
    theme.setMode('auto');
    const hour = new Date(AFTERNOON).getHours(), schedule = theme.schedule();
    assert.equal(schedule.source, 'clock'); assert.equal(schedule.theme, hour >= 7 && hour < 19 ? 'light' : 'dark'); assert.equal(site.shown(), schedule.theme);
    assert.ok(schedule.nextChangeMs > AFTERNOON && schedule.nextChangeMs - AFTERNOON <= 12 * HOUR);
    assert.ok([7, 19].includes(new Date(schedule.nextChangeMs).getHours())); assert.equal(new Date(schedule.nextChangeMs).getMinutes(), 0);
    assert.match(theme.describe(), /^Auto · (light|dark) until 7:00\s[AP]M$/);
    time.runTo(schedule.nextChangeMs); assert.notEqual(site.shown(), schedule.theme);   // and it still switches by itself
    theme.stop(); assert.equal(time.pending.size, 0);
  }
});
