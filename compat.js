// Адреса и формат ответов worldtimeapi.org: /api/timezone, /api/timezone/<Area>[/<Location>[/<Region>]], /api/ip, суффикс .txt.
// Возвращает { status, body, type } или null, если путь не относится к совместимому API.

const fmtCache = new Map();

function formatter(timeZone) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}

function validZone(name) {
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
    return resolved === 'UTC' && name.toUpperCase() !== 'UTC' ? name : resolved;
  } catch {
    return null;
  }
}

function offsetSec(ms, timeZone) {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 1000);
}

function pad(n, w = 2) {
  return String(Math.abs(n)).padStart(w, '0');
}

function fmtOffset(sec) {
  const m = Math.round(Math.abs(sec) / 60);
  return `${sec < 0 ? '-' : '+'}${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

function isoWithOffset(ms, sec) {
  const d = new Date(ms + sec * 1000);
  const micro = pad(d.getUTCMilliseconds(), 3) + '000';
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${micro}${fmtOffset(sec)}`;
}

function transition(fromMs, toMs, timeZone) {
  const start = offsetSec(fromMs, timeZone);
  let lo = fromMs;
  let hi = toMs;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetSec(mid, timeZone) === start) lo = mid; else hi = mid;
  }
  return hi;
}

function dstInfo(nowMs, timeZone) {
  const year = new Date(nowMs).getUTCFullYear();
  const jan = offsetSec(Date.UTC(year, 0, 1), timeZone);
  const jul = offsetSec(Date.UTC(year, 6, 1), timeZone);
  const cur = offsetSec(nowMs, timeZone);
  const standard = Math.min(jan, jul);
  if (jan === jul || cur === standard) {
    return { dst: false, dst_offset: 0, raw_offset: cur, dst_from: null, dst_until: null };
  }
  const day = 86400000;
  let from = null;
  let until = null;
  for (let t = nowMs; t > nowMs - 370 * day; t -= day) {
    if (offsetSec(t - day, timeZone) !== cur) { from = transition(t - day, t, timeZone); break; }
  }
  for (let t = nowMs; t < nowMs + 370 * day; t += day) {
    if (offsetSec(t + day, timeZone) !== cur) { until = transition(t, t + day, timeZone); break; }
  }
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00'));
  return { dst: true, dst_offset: cur - standard, raw_offset: standard, dst_from: iso(from), dst_until: iso(until) };
}

function abbreviation(nowMs, timeZone) {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
    .formatToParts(new Date(nowMs)).find((p) => p.type === 'timeZoneName');
  const name = part?.value ?? '';
  if (/^GMT[+-]/.test(name)) return fmtOffset(offsetSec(nowMs, timeZone)).replace(':00', '').replace(':', '');
  return name === 'GMT' && timeZone !== 'Europe/London' ? 'UTC' : name;
}

export function timeRecord(nowMs, timeZone, clientIp) {
  const off = offsetSec(nowMs, timeZone);
  const local = new Date(nowMs + off * 1000);
  const y = local.getUTCFullYear();
  const startOfYear = Date.UTC(y, 0, 1);
  const dayOfYear = Math.floor((Date.UTC(y, local.getUTCMonth(), local.getUTCDate()) - startOfYear) / 86400000) + 1;
  const th = new Date(Date.UTC(y, local.getUTCMonth(), local.getUTCDate()));
  th.setUTCDate(th.getUTCDate() + 4 - (th.getUTCDay() || 7));
  const week = Math.ceil(((th - Date.UTC(th.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  const dst = dstInfo(nowMs, timeZone);
  return {
    abbreviation: abbreviation(nowMs, timeZone),
    client_ip: clientIp,
    datetime: isoWithOffset(nowMs, off),
    day_of_week: local.getUTCDay(),
    day_of_year: dayOfYear,
    dst: dst.dst,
    dst_from: dst.dst_from,
    dst_offset: dst.dst_offset,
    dst_until: dst.dst_until,
    raw_offset: dst.raw_offset,
    timezone: timeZone,
    unixtime: Math.floor(nowMs / 1000),
    utc_datetime: isoWithOffset(nowMs, 0),
    utc_offset: fmtOffset(off),
    week_number: week,
  };
}

function asText(obj) {
  return Object.entries(obj).map(([k, v]) => `${k}: ${v ?? ''}`).join('\n') + '\n';
}

function reply(data, status, txt) {
  if (txt) {
    const body = Array.isArray(data) ? data.join('\n') + '\n' : data.error ? `Error: ${data.error}\n` : asText(data);
    return { status, body, type: 'text/plain; charset=utf-8' };
  }
  return { status, body: JSON.stringify(data) + '\n', type: 'application/json; charset=utf-8' };
}

function allZones() {
  const list = Intl.supportedValuesOf('timeZone').slice();
  for (const z of ['Etc/UTC', 'UTC']) if (!list.includes(z)) list.push(z);
  return list.sort();
}

export function worldTimeApi(pathname, request, nowMs = Date.now()) {
  let path = pathname.replace(/\/+$/, '');
  const txt = path.endsWith('.txt');
  if (txt) path = path.slice(0, -4);
  if (path !== '/api/ip' && path !== '/api/timezone' && !path.startsWith('/api/timezone/') && !path.startsWith('/api/ip/')) {
    return null;
  }
  const clientIp = request.headers.get('CF-Connecting-IP') ?? '';

  if (path === '/api/timezone') return reply(allZones(), 200, txt);

  if (path.startsWith('/api/timezone/')) {
    let name;
    try {
      name = decodeURIComponent(path.slice('/api/timezone/'.length));
    } catch {
      return reply({ error: 'unknown location' }, 404, txt);
    }
    const zone = validZone(name);
    if (zone && name.includes('/') || zone && /^(utc|gmt|etc\/.+)$/i.test(name)) {
      return reply(timeRecord(nowMs, zone, clientIp), 200, txt);
    }
    const area = allZones().filter((z) => z.toLowerCase().startsWith(name.toLowerCase() + '/'));
    if (area.length) return reply(area, 200, txt);
    return reply({ error: 'unknown location' }, 404, txt);
  }

  if (path === '/api/ip') {
    const zone = validZone(request.cf?.timezone ?? '') ?? 'Etc/UTC';
    return reply(timeRecord(nowMs, zone, clientIp), 200, txt);
  }

  if (path.startsWith('/api/ip/')) {
    return reply({ error: 'lookup of other IP addresses is not supported, use /api/ip or /api/timezone/<Area>/<Location>' }, 404, txt);
  }
  return null;
}
