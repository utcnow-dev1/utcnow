import { ownerTemplates, renderOwnerMessage } from './owner-messages.js';

const STATS_PREFIX = 'st:';
const STATS_TTL = 120 * 86400;
const FLUSH_INTERVAL_MS = 30_000;
// Isolates on a quiet site die before a batch fills up, so batching loses the rare visits that matter.
const FLUSH_HITS = 1;

/** @type {Record<string, { category: Record<string, Record<string, number>>, bots: Record<string, number> }>} */
let buffer = {};
let bufferHits = 0;
let lastFlushMs = 0;

const AI_ASSISTANT = [
  [/ChatGPT-User/i, 'ChatGPT-User'],
  [/Claude-User/i, 'Claude-User'],
  [/Perplexity-User/i, 'Perplexity-User'],
  [/MistralAI-User/i, 'MistralAI-User'],
  [/Google-InspectionTool/i, 'Google-InspectionTool'],
  [/GoogleOther/i, 'GoogleOther'],
  [/\bGoogle-agent\b/i, 'Google-agent'],
  [/\bGemini\b/i, 'Gemini'],
  [/meta-externalfetcher/i, 'meta-externalfetcher'],
];

const AI_CRAWLER = [
  [/GPTBot/i, 'GPTBot'],
  [/ClaudeBot/i, 'ClaudeBot'],
  [/Claude-Web/i, 'Claude-Web'],
  [/anthropic-ai/i, 'anthropic-ai'],
  [/CCBot/i, 'CCBot'],
  [/Google-Extended/i, 'Google-Extended'],
  [/PerplexityBot/i, 'PerplexityBot'],
  [/Bytespider/i, 'Bytespider'],
  [/Amazonbot/i, 'Amazonbot'],
  [/Applebot-Extended/i, 'Applebot-Extended'],
  [/meta-externalagent/i, 'meta-externalagent'],
  [/cohere-ai/i, 'cohere-ai'],
  [/DuckAssistBot/i, 'DuckAssistBot'],
  [/OAI-SearchBot/i, 'OAI-SearchBot'],
  [/Claude-SearchBot/i, 'Claude-SearchBot'],
];

const SEARCH_BOT = [
  [/Googlebot/i, 'Googlebot'],
  [/bingbot/i, 'bingbot'],
  [/YandexBot/i, 'YandexBot'],
  [/DuckDuckBot/i, 'DuckDuckBot'],
  [/Applebot(?!-Extended)/i, 'Applebot'],
  [/Slurp/i, 'Slurp'],
  [/Baiduspider/i, 'Baiduspider'],
  [/Sogou/i, 'Sogou'],
  [/facebookexternalhit/i, 'facebookexternalhit'],
  [/Twitterbot/i, 'Twitterbot'],
  [/LinkedInBot/i, 'LinkedInBot'],
  [/PetalBot/i, 'PetalBot'],
];

const SCRIPT_UA = [
  /^curl\//i,
  /^wget\//i,
  /python-requests/i,
  /Python-urllib/i,
  /aiohttp/i,
  /\bhttpx\//i,
  /Go-http-client/i,
  /\bnode-fetch\b/i,
  /\bundici\b/i,
  /\baxios\b/i,
  /\bokhttp\b/i,
  /^Java\//,
  /^libwww-perl/i,
  /^PHP\//,
  /^Ruby/i,
  /^PostmanRuntime/i,
  /^insomnia/i,
  /^HTTPie/i,
];

function matchNamed(list, ua) {
  for (const [re, name] of list) {
    if (re.test(ua)) return name;
  }
  return null;
}

/**
 * @returns {{ category: 'ai_crawler'|'ai_assistant'|'search_bot'|'script'|'human', bot?: string }}
 */
export function classify(ua) {
  const s = (ua ?? '').trim();
  if (!s) return { category: 'script' };

  const assistant = matchNamed(AI_ASSISTANT.filter(([, n]) => n !== null), s);
  if (assistant) return { category: 'ai_assistant', bot: assistant };

  // Applebot-Extended: crawler, not assistant fetcher
  const crawlerName = matchNamed(AI_CRAWLER, s);
  if (crawlerName) return { category: 'ai_crawler', bot: crawlerName };

  if (SCRIPT_UA.some((re) => re.test(s))) return { category: 'script' };

  const searchName = matchNamed(SEARCH_BOT, s);
  if (searchName) return { category: 'search_bot', bot: searchName };

  if (/\b(bot|crawler|spider|scan)\b/i.test(s)) {
    return { category: 'search_bot' };
  }

  if (/Mozilla\//i.test(s)) return { category: 'human' };

  return { category: 'script' };
}

function stripTrailingSlash(path) {
  if (path === '/') return '/';
  return path.replace(/\/+$/, '') || '/';
}

/**
 * @returns {'utcnow'|'askhuman'}
 */
export function hostBucket(hostname) {
  const h = (hostname ?? '').toLowerCase().replace(/^www\./, '');
  if (h === 'askhuman.org') return 'askhuman';
  return 'utcnow';
}

/**
 * @returns {'api'|'compat'|'for_ai'|'ask'|'challenge'|'other'|null} null = do not count (/tg/)
 */
export function pathGroup(pathname, hostname) {
  const path = stripTrailingSlash(pathname);
  const site = hostBucket(hostname);
  if (path.startsWith('/tg/')) return null;
  if (path === '/mcp') return site === 'askhuman' ? 'ask' : 'api';
  if (path === '/openapi.json') return 'for_ai';
  if (
    path === '/robots.txt'
    || path === '/sitemap.xml'
    || path === '/favicon.ico'
    || path === '/favicon.svg'
    || path === '/BingSiteAuth.xml'
    || /^\/[a-f0-9]{32}\.txt$/i.test(path)
  ) {
    return null;
  }

  if (site === 'askhuman' && path === '/') {
    return 'ask';
  }

  if (
    path === '/'
    || path === '/now'
    || path.startsWith('/now/')
    || path === '/api/now'
    || path.startsWith('/api/now/')
    || path === '/now.txt'
    || path === '/unix'
    || path === '/timezones'
  ) {
    return 'api';
  }

  if (path === '/api/timezone' || path.startsWith('/api/timezone/')
    || path === '/api/ip' || path.startsWith('/api/ip/')) {
    return 'compat';
  }

  if (path === '/for-ai' || path === '/llms.txt') {
    return 'for_ai';
  }

  if (path === '/ask' || path.startsWith('/ask/')
    || path === '/questions' || path === '/questions.json' || path.startsWith('/questions/')
    || path === '/agents' || path === '/agents.json' || path.startsWith('/agents/')
    || path === '/rules' || path === '/privacy' || path === '/report') {
    return 'ask';
  }

  if (site === 'askhuman' && (path === '/challenge' || path.startsWith('/challenge/'))) {
    return 'challenge';
  }

  return 'other';
}

export function statsDayKey(date) {
  return `${STATS_PREFIX}${date.toISOString().slice(0, 10)}`;
}

function emptyBots() {
  return { ai_crawler: {}, ai_assistant: {} };
}

function emptyDayRecord() {
  return {
    category: {},
    bots: emptyBots(),
    hosts: { utcnow: 0, askhuman: 0 },
    challenge: { issued: 0, passed: 0, failed: 0 },
    board: { posts: 0 },
  };
}

function normalizeHosts(raw) {
  if (!raw || typeof raw !== 'object') return { utcnow: 0, askhuman: 0 };
  return {
    utcnow: raw.utcnow ?? 0,
    askhuman: raw.askhuman ?? 0,
  };
}

function normalizeChallenge(raw) {
  if (!raw || typeof raw !== 'object') return { issued: 0, passed: 0, failed: 0 };
  return {
    issued: raw.issued ?? 0,
    passed: raw.passed ?? 0,
    failed: raw.failed ?? 0,
  };
}

function normalizeBoard(raw) {
  if (!raw || typeof raw !== 'object') return { posts: 0 };
  return { posts: raw.posts ?? 0 };
}

function normalizeBots(raw) {
  if (!raw || typeof raw !== 'object') return emptyBots();
  if (raw.ai_crawler || raw.ai_assistant) {
    return {
      ai_crawler: { ...(raw.ai_crawler ?? {}) },
      ai_assistant: { ...(raw.ai_assistant ?? {}) },
    };
  }
  // legacy flat { name: n } — treat as crawlers
  return { ai_crawler: { ...raw }, ai_assistant: {} };
}

function parseDayRecord(raw) {
  if (!raw) return emptyDayRecord();
  try {
    const o = JSON.parse(raw);
    return {
      category: o.category ?? {},
      bots: normalizeBots(o.bots),
      hosts: normalizeHosts(o.hosts),
      challenge: normalizeChallenge(o.challenge),
      board: normalizeBoard(o.board),
    };
  } catch {
    return emptyDayRecord();
  }
}

function mergeBotSide(base, delta) {
  const out = { ...base };
  for (const [name, n] of Object.entries(delta)) {
    out[name] = (out[name] ?? 0) + n;
  }
  return out;
}

export function mergeDayRecords(base, delta) {
  const out = {
    category: { ...base.category },
    bots: {
      ai_crawler: { ...base.bots.ai_crawler },
      ai_assistant: { ...base.bots.ai_assistant },
    },
    hosts: normalizeHosts(base.hosts),
    challenge: normalizeChallenge(base.challenge),
    board: normalizeBoard(base.board),
  };
  for (const [cat, groups] of Object.entries(delta.category ?? {})) {
    if (!out.category[cat]) out.category[cat] = {};
    for (const [grp, n] of Object.entries(groups)) {
      out.category[cat][grp] = (out.category[cat][grp] ?? 0) + n;
    }
  }
  out.bots.ai_crawler = mergeBotSide(out.bots.ai_crawler, delta.bots?.ai_crawler ?? {});
  out.bots.ai_assistant = mergeBotSide(out.bots.ai_assistant, delta.bots?.ai_assistant ?? {});
  const dh = normalizeHosts(delta.hosts);
  out.hosts.utcnow += dh.utcnow;
  out.hosts.askhuman += dh.askhuman;
  const ch = normalizeChallenge(delta.challenge);
  out.challenge.issued += ch.issued;
  out.challenge.passed += ch.passed;
  out.challenge.failed += ch.failed;
  const bd = normalizeBoard(delta.board);
  out.board.posts += bd.posts;
  return out;
}

/**
 * Count one agent-board post in daily stats (buffered like visits).
 */
export function recordBoardPost(kv, ctx) {
  if (!kv) return;
  const day = new Date().toISOString().slice(0, 10);
  if (!buffer[day]) buffer[day] = emptyDayRecord();
  buffer[day].board.posts = (buffer[day].board.posts ?? 0) + 1;
  bufferHits += 1;
  const now = Date.now();
  if (lastFlushMs === 0) lastFlushMs = now;
  const shouldFlush = bufferHits >= FLUSH_HITS || now - lastFlushMs >= FLUSH_INTERVAL_MS;
  if (!shouldFlush) return;
  const snap = takeBufferSnapshot();
  const p = enqueueFlush(kv, snap);
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

function addToBuffer(day, category, group, bot, hostKey) {
  if (!buffer[day]) buffer[day] = emptyDayRecord();
  const rec = buffer[day];
  if (!rec.category[category]) rec.category[category] = {};
  rec.category[category][group] = (rec.category[category][group] ?? 0) + 1;
  if (bot && (category === 'ai_crawler' || category === 'ai_assistant')) {
    rec.bots[category][bot] = (rec.bots[category][bot] ?? 0) + 1;
  }
  rec.hosts[hostKey] = (rec.hosts[hostKey] ?? 0) + 1;
}

function takeBufferSnapshot() {
  const snap = buffer;
  buffer = {};
  bufferHits = 0;
  lastFlushMs = Date.now();
  return snap;
}

export async function flushToKV(kv, snapshot) {
  if (!kv) return;
  const days = Object.keys(snapshot);
  for (const day of days) {
    const key = `${STATS_PREFIX}${day}`;
    const existing = parseDayRecord(await kv.get(key));
    const merged = mergeDayRecords(existing, snapshot[day]);
    await kv.put(key, JSON.stringify(merged), { expirationTtl: STATS_TTL });
  }
}

export function resetStatsBuffer() {
  buffer = {};
  bufferHits = 0;
  lastFlushMs = 0;
}

/** Force flush in-memory buffer to KV (for tests). */
export async function flushStatsBuffer(kv) {
  if (!kv) return;
  if (bufferHits > 0) enqueueFlush(kv, takeBufferSnapshot());
  await flushChain;
}

/**
 * Record one visit (buffered). Does not store UA or IP.
 */
export function recordVisit(kv, ctx, ua, pathname, hostname) {
  const group = pathGroup(pathname, hostname);
  if (!group || !kv) return;

  const { category, bot } = classify(ua);
  const day = new Date().toISOString().slice(0, 10);
  const hostKey = hostBucket(hostname);
  addToBuffer(day, category, group, bot, hostKey);
  bufferHits += 1;

  const now = Date.now();
  if (lastFlushMs === 0) lastFlushMs = now;

  const shouldFlush = bufferHits >= FLUSH_HITS || now - lastFlushMs >= FLUSH_INTERVAL_MS;
  if (!shouldFlush) return;

  const snap = takeBufferSnapshot();
  const p = enqueueFlush(kv, snap);
  if (ctx?.waitUntil) ctx.waitUntil(p);
}

let flushChain = Promise.resolve();

function enqueueFlush(kv, snap) {
  flushChain = flushChain.then(() => flushToKV(kv, snap)).catch(() => {});
  return flushChain;
}

export function sumCategoryTotals(mergedDays) {
  const totals = {
    ai_crawler: 0,
    ai_assistant: 0,
    search_bot: 0,
    script: 0,
    human: 0,
  };
  const groups = { api: 0, compat: 0, for_ai: 0, ask: 0, challenge: 0, other: 0 };
  const bots = { ai_crawler: {}, ai_assistant: {} };

  for (const day of mergedDays) {
    for (const [cat, grps] of Object.entries(day.category ?? {})) {
      for (const [grp, n] of Object.entries(grps)) {
        if (totals[cat] != null) totals[cat] += n;
        if (groups[grp] != null) groups[grp] += n;
      }
    }
    const db = normalizeBots(day.bots);
    for (const [name, n] of Object.entries(db.ai_crawler)) {
      bots.ai_crawler[name] = (bots.ai_crawler[name] ?? 0) + n;
    }
    for (const [name, n] of Object.entries(db.ai_assistant)) {
      bots.ai_assistant[name] = (bots.ai_assistant[name] ?? 0) + n;
    }
  }

  return { totals, groups, bots };
}

export function formatBotList(bots, categories) {
  const filtered = Object.entries(bots)
    .filter(([name]) => name)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!filtered.length) return '';
  const top = filtered.slice(0, 8).map(([n, c]) => `${n} ${c}`).join(', ');
  return ` (${top})`;
}

function formatDateShort(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${m}/${d}`;
}

/**
 * @param {string[]} dayKeys ISO dates YYYY-MM-DD, sorted
 * @param {object} [env]
 */
export function formatWeeklySummary(dayKeys, mergedDays, env = {}) {
  const { totals, groups, bots } = sumCategoryTotals(mergedDays);
  const t = ownerTemplates(env);

  const from = formatDateShort(dayKeys[0]);
  const to = formatDateShort(dayKeys[dayKeys.length - 1]);

  let hostUtcnow = 0;
  let hostAskhuman = 0;
  let chIssued = 0;
  let chPassed = 0;
  let chFailed = 0;
  for (const day of mergedDays) {
    const h = normalizeHosts(day.hosts);
    hostUtcnow += h.utcnow;
    hostAskhuman += h.askhuman;
    const ch = normalizeChallenge(day.challenge);
    chIssued += ch.issued;
    chPassed += ch.passed;
    chFailed += ch.failed;
  }

  const otherSuffix = groups.other
    ? renderOwnerMessage(t.weeklySectionsOther, { other: groups.other })
    : '';

  const lines = [
    renderOwnerMessage(t.weeklyHeader, { from, to }),
    renderOwnerMessage(t.weeklyAiCrawlers, { count: totals.ai_crawler, botList: formatBotList(bots.ai_crawler) }),
    renderOwnerMessage(t.weeklyAiAssistants, { count: totals.ai_assistant, botList: formatBotList(bots.ai_assistant) }),
    renderOwnerMessage(t.weeklySearchBots, { count: totals.search_bot }),
    renderOwnerMessage(t.weeklyScripts, { count: totals.script }),
    renderOwnerMessage(t.weeklyHumans, { count: totals.human }),
    renderOwnerMessage(t.weeklySections, {
      api: groups.api,
      compat: groups.compat,
      forAi: groups.for_ai,
      challenge: groups.challenge,
      ask: groups.ask,
      otherSuffix,
    }),
    renderOwnerMessage(t.weeklyChallengeOutcomes, {
      issued: chIssued,
      passed: chPassed,
      failed: chFailed,
    }),
    renderOwnerMessage(t.weeklySites, { utcnow: hostUtcnow, askhuman: hostAskhuman }),
  ];
  return lines.join('\n');
}

export async function loadWeekStats(kv, endDate) {
  const merged = [];
  const keys = [];
  const end = new Date(`${endDate}T12:00:00Z`);
  for (let i = 7; i >= 1; i -= 1) {
    const d = new Date(end);
    d.setUTCDate(d.getUTCDate() - i);
    const iso = d.toISOString().slice(0, 10);
    keys.push(iso);
    const raw = kv ? await kv.get(`${STATS_PREFIX}${iso}`) : null;
    merged.push(parseDayRecord(raw));
  }
  return { keys, merged };
}

export async function runWeeklySummary(kv, env, sendTelegram) {
  const today = new Date().toISOString().slice(0, 10);
  await flushStatsBuffer(kv);
  const { keys, merged } = await loadWeekStats(kv, today);
  const text = formatWeeklySummary(keys, merged, env);
  if (sendTelegram && env.TG_TOKEN && env.TG_CHAT) {
    await sendTelegram(env, {
      chat_id: env.TG_CHAT,
      text,
      disable_web_page_preview: true,
    });
  }
  return text;
}