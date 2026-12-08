import { worldTimeApi } from './compat.js';

let pass = 0;
let fail = 0;
const ok = (c, name, info = '') => { if (c) pass++; else { fail++; console.log('FAIL', name, info); } };
const req = (cf) => ({ headers: new Headers({ 'CF-Connecting-IP': '203.0.113.7' }), cf });
const call = (p, now, cf) => worldTimeApi(p, req(cf), now);
const JULY = Date.UTC(2026, 6, 15, 12, 0, 0, 250);
const DEC = Date.UTC(2026, 11, 8, 20, 0, 0);

{
  const r = call('/api/timezone/Europe/Moscow', DEC);
  const d = JSON.parse(r.body);
  ok(r.status === 200, 'moscow status');
  ok(d.datetime === '2026-12-08T23:00:00.000000+03:00', 'moscow datetime', d.datetime);
  ok(d.utc_datetime === '2026-12-08T20:00:00.000000+00:00', 'moscow utc', d.utc_datetime);
  ok(d.utc_offset === '+03:00' && d.raw_offset === 10800 && d.dst === false && d.dst_offset === 0, 'moscow offsets');
  ok(d.day_of_week === 2 && d.day_of_year === 342 && d.week_number === 50, 'moscow calendar', JSON.stringify(d));
  ok(d.unixtime === DEC / 1000 && d.client_ip === '203.0.113.7' && d.timezone === 'Europe/Moscow', 'moscow misc');
  ok(Object.keys(d).join() === 'abbreviation,client_ip,datetime,day_of_week,day_of_year,dst,dst_from,dst_offset,dst_until,raw_offset,timezone,unixtime,utc_datetime,utc_offset,week_number', 'field order');
}
{
  const d = JSON.parse(call('/api/timezone/America/New_York', JULY).body);
  ok(d.dst === true && d.dst_offset === 3600 && d.raw_offset === -18000 && d.utc_offset === '-04:00', 'ny dst', JSON.stringify(d));
  ok(d.dst_from === '2026-03-08T07:00:00+00:00' && d.dst_until === '2026-11-01T06:00:00+00:00', 'ny transitions', `${d.dst_from} ${d.dst_until}`);
  ok(d.abbreviation === 'EDT', 'ny abbr', d.abbreviation);
  ok(d.datetime === '2026-07-15T08:00:00.250000-04:00', 'ny ms', d.datetime);
}
{
  const d = JSON.parse(call('/api/timezone/Etc/UTC', DEC).body);
  ok(d.timezone === 'Etc/UTC' && d.utc_offset === '+00:00' && d.abbreviation === 'UTC', 'etc/utc', JSON.stringify(d));
}
ok(JSON.parse(call('/api/timezone/europe/moscow', DEC).body).timezone === 'Europe/Moscow', 'case-insensitive');
ok(JSON.parse(call('/api/timezone/Europe/Kiev', DEC).body).utc_offset === '+02:00', 'legacy alias');
ok(JSON.parse(call('/api/timezone/America/Argentina/Buenos_Aires', DEC).body).utc_offset === '-03:00', 'three-part');
{
  const list = JSON.parse(call('/api/timezone/Europe', DEC).body);
  ok(Array.isArray(list) && list.includes('Europe/Moscow') && list.every((z) => z.startsWith('Europe/')), 'area list');
  const all = JSON.parse(call('/api/timezone', DEC).body);
  ok(all.includes('Etc/UTC') && all.length > 300, 'all zones');
}
{
  const r = call('/api/timezone/Nope/Zone', DEC);
  ok(r.status === 404 && JSON.parse(r.body).error === 'unknown location', 'unknown');
  ok(call('/api/timezone/%E0', DEC).status === 404, 'bad encoding');
}
{
  const r = call('/api/timezone/Europe/Moscow.txt', DEC);
  ok(r.type.startsWith('text/plain') && r.body.includes('utc_offset: +03:00\n') && r.body.includes('dst_from: \n'), 'txt', r.body);
  ok(call('/api/timezone.txt', DEC).body.includes('Europe/Moscow\n'), 'txt list');
}
{
  const d = JSON.parse(call('/api/ip', DEC, { timezone: 'Asia/Tokyo' }).body);
  ok(d.timezone === 'Asia/Tokyo' && d.utc_offset === '+09:00', 'ip cf tz');
  ok(JSON.parse(call('/api/ip', DEC, undefined).body).timezone === 'Etc/UTC', 'ip fallback');
  ok(call('/api/ip/8.8.8.8', DEC).status === 404, 'ip lookup unsupported');
  ok(call('/api/ip.txt', DEC, { timezone: 'Europe/Moscow' }).body.includes('timezone: Europe/Moscow'), 'ip txt');
}
ok(call('/now', DEC) === null && call('/api/now', DEC) === null && call('/api/timezones', DEC) === null, 'other paths untouched');
ok(call('/api/timezone/Europe/Moscow/', DEC).status === 200, 'trailing slash');

console.log(`--- ${pass} passed, ${fail} failed ---`);
if (fail) process.exit(1);
