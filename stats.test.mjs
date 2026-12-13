import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockD1 } from './mock-d1.mjs';
import {
  classify,
  pathGroup,
  hostBucket,
  mergeDayRecords,
  formatWeeklySummary,
  recordVisit,
  recordStat,
  flushStatsBuffer,
  resetStatsBuffer,
  sumCategoryTotals,
  rowsToDayRecord,
  loadDayStats,
  loadWeekStats,
  pruneStatsRetention,
  STAT_UPSERT_SQL,
  STAT_SELECT_DAY_SQL,
  STAT_DELETE_BEFORE_DAY_SQL,
} from './stats.js';

let pass = 0;
let fail = 0;
const ok = (c, name, info = '') => {
  if (c) pass += 1;
  else {
    fail += 1;
    console.log('FAIL', name, info);
  }
};

class MockKV {
  constructor() {
    this.store = new Map();
  }

  async get(key) {
    return this.store.get(key) ?? null;
  }

  async put(key, value) {
    this.store.set(key, value);
  }
}

// classify (~25 UAs)
const UA_CASES = [
  ['GPTBot/1.0', 'ai_crawler', 'GPTBot'],
  ['Mozilla/5.0 compatible; ClaudeBot/1.0', 'ai_crawler', 'ClaudeBot'],
  ['anthropic-ai', 'ai_crawler', 'anthropic-ai'],
  ['CCBot/2.0', 'ai_crawler', 'CCBot'],
  ['Google-Extended', 'ai_crawler', 'Google-Extended'],
  ['PerplexityBot/1.0', 'ai_crawler', 'PerplexityBot'],
  ['Bytespider', 'ai_crawler', 'Bytespider'],
  ['Amazonbot/0.1', 'ai_crawler', 'Amazonbot'],
  ['Applebot-Extended/5.0', 'ai_crawler', 'Applebot-Extended'],
  ['meta-externalagent/1.0', 'ai_crawler', 'meta-externalagent'],
  ['cohere-ai', 'ai_crawler', 'cohere-ai'],
  ['DuckAssistBot/1.0', 'ai_crawler', 'DuckAssistBot'],
  ['OAI-SearchBot/1.0', 'ai_crawler', 'OAI-SearchBot'],
  ['Claude-SearchBot/1.0', 'ai_crawler', 'Claude-SearchBot'],
  ['Mozilla/5.0 ChatGPT-User/1.0', 'ai_assistant', 'ChatGPT-User'],
  ['Claude-User/1.0', 'ai_assistant', 'Claude-User'],
  ['Perplexity-User/1.0', 'ai_assistant', 'Perplexity-User'],
  ['MistralAI-User/1.0', 'ai_assistant', 'MistralAI-User'],
  ['Google-agent/1.0', 'ai_assistant', 'Google-agent'],
  ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'search_bot', 'Googlebot'],
  ['Mozilla/5.0 (compatible; bingbot/2.0)', 'search_bot', 'bingbot'],
  ['Mozilla/5.0 (compatible; YandexBot/3.0)', 'search_bot', 'YandexBot'],
  ['DuckDuckBot/1.0', 'search_bot', 'DuckDuckBot'],
  ['curl/8.0.0', 'script', undefined],
  ['Python-urllib/3.11', 'script', undefined],
  [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'human',
    undefined,
  ],
  ['', 'script', undefined],
  ['GenericCrawler/1.0 (bot)', 'search_bot', undefined],
];

for (const [ua, cat, bot] of UA_CASES) {
  const r = classify(ua);
  ok(r.category === cat, `classify ${cat}`, `${ua} -> ${r.category}`);
  if (bot) ok(r.bot === bot, `classify bot ${bot}`, `${r.bot}`);
  if (!bot && r.bot) ok(false, `no bot for ${cat}`, r.bot);
}

ok(pathGroup('/now') === 'api', 'path /now', '');
ok(pathGroup('/api/now') === 'api', 'path /api/now', '');
ok(pathGroup('/api/timezone/Europe/Moscow') === 'compat', 'path compat tz', '');
ok(pathGroup('/api/ip') === 'compat', 'path compat ip', '');
ok(pathGroup('/for-ai') === 'for_ai', 'path for-ai', '');
ok(pathGroup('/llms.txt') === 'for_ai', 'path llms', '');
ok(pathGroup('/ask') === 'ask', 'path ask', '');
ok(pathGroup('/challenge', 'askhuman.org') === 'challenge', 'path challenge', '');
ok(pathGroup('/questions') === 'ask', 'path questions', '');
ok(pathGroup('/tg/secret') === null, 'path tg skip', '');
ok(pathGroup('/robots.txt') === null, 'path robots skip', '');
ok(pathGroup('/nope') === 'other', 'path other', '');
ok(pathGroup('/', 'askhuman.org') === 'ask', 'path askhuman home', '');
ok(hostBucket('dateapi.org') === 'utcnow', 'dateapi host bucket', '');

const m = mergeDayRecords(
  { category: { human: { api: 2 } }, bots: { ai_crawler: {}, ai_assistant: {} } },
  {
    category: { script: { api: 1 }, ai_crawler: { api: 3 } },
    bots: { ai_crawler: { GPTBot: 3 } },
  },
);
ok(m.category.human.api === 2 && m.category.script.api === 1, 'merge categories', JSON.stringify(m.category));
ok(m.bots.ai_crawler.GPTBot === 3, 'merge bots', '');

{
  const schemaPath = join(dirname(fileURLToPath(import.meta.url)), 'board-schema.sql');
  const schema = readFileSync(schemaPath, 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  for (const sql of [STAT_UPSERT_SQL, STAT_SELECT_DAY_SQL, STAT_DELETE_BEFORE_DAY_SQL]) {
    db.prepare(sql);
    ok(true, `sqlite prepare ${sql.slice(0, 24)}`, '');
  }
  const day = '2026-12-09';
  db.prepare(STAT_UPSERT_SQL).run(day, 'category', 'human:api');
  db.prepare(STAT_UPSERT_SQL).run(day, 'category', 'human:api');
  const row = db.prepare(STAT_SELECT_DAY_SQL).all(day);
  ok(row[0]?.n === 2, 'sqlite upsert increments', JSON.stringify(row));
}

resetStatsBuffer();
const kv = new MockKV();
const envKv = { Q: kv };
recordVisit(envKv, null, 'GPTBot/1.0', '/now', 'utcnow.io');
recordVisit(envKv, null, 'Mozilla/5.0', '/', 'askhuman.org');
recordVisit(envKv, null, 'curl/8.0', '/api/timezone/Etc/UTC', 'utcnow.io');
await flushStatsBuffer(envKv);
const day = new Date().toISOString().slice(0, 10);
const raw = await kv.get(`st:${day}`);
const parsed = JSON.parse(raw);
ok(parsed.category.ai_crawler.api === 1, 'record crawler kv', JSON.stringify(parsed));
ok(parsed.category.script.compat === 1, 'record script compat kv', JSON.stringify(parsed));
ok(parsed.bots.ai_crawler.GPTBot === 1, 'record bot name kv', '');
ok(parsed.hosts?.utcnow === 2 && parsed.hosts?.askhuman === 1, 'record hosts kv', JSON.stringify(parsed.hosts));

resetStatsBuffer();
const kvD1 = new MockKV();
const db = new MockD1();
const envD1 = { Q: kvD1, DB: db };
recordVisit(envD1, null, 'GPTBot/1.0', '/now', 'utcnow.io');
recordVisit(envD1, null, 'uptime-monitor (owner)', '/now', 'utcnow.io');
await flushStatsBuffer(envD1);
const d1Day = await loadDayStats(envD1, day);
ok(d1Day.category.ai_crawler?.api === 1, 'record visit d1', JSON.stringify(d1Day.category));
ok(d1Day.bots.ai_crawler.GPTBot === 1, 'record visit d1 bot', '');
ok(d1Day.hosts.utcnow === 1, 'record visit d1 host', '');

recordVisit(envD1, null, 'python-requests/2.31', '/now', 'utcnow.io');
recordVisit(envD1, null, 'python-requests/2.31', '/now', 'utcnow.io');
recordVisit(envD1, null, 'Mozilla/5.0', '/', 'askhuman.org');
await flushStatsBuffer(envD1);
const uaRows = [...db.stats.entries()].filter(([k]) => k.split('\0')[1] === 'ua:script');
ok(uaRows.length === 1 && uaRows[0][0].endsWith('api python-requests/2.31') && uaRows[0][1] === 2, 'script ua counted per string', JSON.stringify(uaRows));
const d1DayAfter = await loadDayStats(envD1, day);
ok(d1DayAfter.hosts.utcnow === 3, 'ua rows do not break day stats', JSON.stringify(d1DayAfter.hosts));

resetStatsBuffer();
const kvMerge = new MockKV();
const dbMerge = new MockD1();
await kvMerge.put(`st:${day}`, JSON.stringify({
  category: { human: { ask: 5 } },
  challenge: { passed: 2, failed: 1, issued: 0 },
  hosts: { utcnow: 0, askhuman: 5 },
}));
const envMerge = { Q: kvMerge, DB: dbMerge };
recordVisit(envMerge, null, 'GPTBot/1.0', '/now', 'utcnow.io');
await flushStatsBuffer(envMerge);
const mergedDay = await loadDayStats(envMerge, day);
ok(mergedDay.category.human?.ask === 5 && mergedDay.category.ai_crawler?.api === 1, 'merge kv+d1 day', JSON.stringify(mergedDay.category));
ok(mergedDay.challenge.passed === 2, 'merge kv challenge', '');

const rows = rowsToDayRecord([
  { grp: 'category', key: 'script:compat', n: 3 },
  { grp: 'bot:ai_crawler', key: 'GPTBot', n: 2 },
  { grp: 'host', key: 'utcnow', n: 10 },
  { grp: 'challenge', key: 'issued', n: 4 },
  { grp: 'board', key: 'posts', n: 7 },
]);
ok(rows.category.script.compat === 3 && rows.challenge.issued === 4 && rows.board.posts === 7, 'rowsToDayRecord', '');

const dbBoard = new MockD1();
recordStat({ DB: dbBoard }, null, 'board', 'posts');
await flushStatsBuffer({ DB: dbBoard });
const boardDay = await loadDayStats({ DB: dbBoard }, day);
ok(boardDay.board.posts === 1, 'recordStat board', '');

const week = await loadWeekStats({ DB: new MockD1(), Q: new MockKV() }, day);
ok(week.keys.length === 7 && week.merged.length === 7, 'loadWeekStats keys', String(week.keys.length));

const dbPrune = new MockD1();
dbPrune.stats.set('2020-01-01\0host\0utcnow', 1);
await pruneStatsRetention(dbPrune, new Date(`${day}T12:00:00Z`));
ok(!dbPrune.stats.has('2020-01-01\0host\0utcnow'), 'pruneStatsRetention deletes old', '');

const summary = formatWeeklySummary(
  ['2025-12-01', '2025-12-07'],
  [
    {
      category: {
        ai_crawler: { api: 12 },
        ai_assistant: { api: 3 },
        search_bot: { api: 5 },
        script: { compat: 4 },
        human: { for_ai: 2 },
      },
      bots: { ai_crawler: { GPTBot: 12, ClaudeBot: 5 }, ai_assistant: { 'ChatGPT-User': 3 } },
    },
  ],
);
ok(summary.includes('utcnow.io + askhuman.org for the week (12/01–12/07)'), 'summary header en', summary);
ok(summary.includes('By site: utcnow.io'), 'summary hosts line en', summary);
ok(summary.includes('AI crawlers: 12 (GPTBot 12, ClaudeBot 5)'), 'summary crawlers en', summary);
ok(summary.includes('API 20'), 'summary api total', summary);
ok(summary.includes('worldtimeapi compat 4'), 'summary compat en', summary);
ok(summary.includes('For AI 2'), 'summary for_ai en', summary);
ok(summary.includes('Reverse CAPTCHA outcomes'), 'summary challenge outcomes', summary);

const summaryCustom = formatWeeklySummary(
  ['2025-12-01', '2025-12-07'],
  [
    {
      category: {
        ai_crawler: { api: 12 },
        ai_assistant: { api: 3 },
        search_bot: { api: 5 },
        script: { compat: 4 },
        human: { for_ai: 2 },
      },
      bots: { ai_crawler: { GPTBot: 12, ClaudeBot: 5 }, ai_assistant: { 'ChatGPT-User': 3 } },
    },
  ],
  { OWNER_MESSAGES: JSON.stringify({ weeklyHeader: 'WEEK {from}-{to}' }) },
);
ok(summaryCustom.startsWith('WEEK 12/01-12/07'), 'summary OWNER_MESSAGES override', summaryCustom);

const totals = sumCategoryTotals([parsed]);
ok(totals.totals.ai_crawler === 1, 'sum totals', '');

console.log(`--- stats: ${pass} passed, ${fail} failed ---`);
process.exit(fail ? 1 : 0);