import {
  classify,
  pathGroup,
  hostBucket,
  mergeDayRecords,
  formatWeeklySummary,
  recordVisit,
  flushStatsBuffer,
  resetStatsBuffer,
  sumCategoryTotals,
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

resetStatsBuffer();
const kv = new MockKV();
recordVisit(kv, null, 'GPTBot/1.0', '/now', 'utcnow.io');
recordVisit(kv, null, 'Mozilla/5.0', '/', 'askhuman.org');
recordVisit(kv, null, 'curl/8.0', '/api/timezone/Etc/UTC', 'utcnow.io');
await flushStatsBuffer(kv);
const day = new Date().toISOString().slice(0, 10);
const raw = await kv.get(`st:${day}`);
const parsed = JSON.parse(raw);
ok(parsed.category.ai_crawler.api === 1, 'record crawler', JSON.stringify(parsed));
ok(parsed.category.script.compat === 1, 'record script compat', JSON.stringify(parsed));
ok(parsed.bots.ai_crawler.GPTBot === 1, 'record bot name', '');
ok(parsed.hosts?.utcnow === 2 && parsed.hosts?.askhuman === 1, 'record hosts', JSON.stringify(parsed.hosts));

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