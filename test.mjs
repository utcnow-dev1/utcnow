import worker from './worker.js';
import { resetStatsBuffer } from './stats.js';
import { rebuildRoundContent, verifyStateToken } from './challenge.js';

resetStatsBuffer();
const pendingWaitUntil = [];

let passed = 0;
let failed = 0;

function fail(name, msg) {
  failed++;
  console.log(`FAIL ${name}: ${msg}`);
}

function pass(name) {
  passed++;
  console.log(`PASS ${name}`);
}

function assert(cond, name, msg) {
  if (cond) pass(name);
  else fail(name, msg ?? 'false');
}

const TEST_IP = '203.0.113.99';
const CHALLENGE_SECRET = '0123456789abcdef'.repeat(4);
const ENV_BASE = {
  TG_TOKEN: 'test-token',
  TG_CHAT: '12345',
  TG_HOOK_SECRET: 'hook-secret',
  CHALLENGE_SECRET,
};

class MockKV {
  constructor() {
    this.store = new Map();
  }

  async get(key) {
    return this.store.get(key) ?? null;
  }

  async put(key, value, _options) {
    this.store.set(key, value);
  }

  async delete(key) {
    this.store.delete(key);
  }

  async list({ prefix, limit }) {
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .slice(0, limit ?? 1000)
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }

  values() {
    return [...this.store.values()];
  }

  keys() {
    return [...this.store.keys()];
  }
}

const tgCalls = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.telegram.org')) {
    if (String(url).includes('sendDocument')) {
      tgCalls.push({ url: String(url), document: true, body: init?.body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9000 + tgCalls.length } }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push({ url: String(url), body });
    if (globalThis.__tgFail) {
      return new Response('err', { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 + tgCalls.length } }), { status: 200 });
  }
  return origFetch(url, init);
};

const REQUIRED_HEADERS = [
  'link',
  'access-control-allow-origin',
  'access-control-allow-methods',
  'cache-control',
  'x-content-type-options',
];

function checkCommonHeaders(res, name, cacheHint) {
  for (const h of REQUIRED_HEADERS) {
    if (!res.headers.get(h)) {
      fail(name, `missing header ${h}`);
      return false;
    }
  }
  if (res.headers.get('access-control-allow-origin') !== '*') {
    fail(name, 'CORS origin');
    return false;
  }
  if (!res.headers.get('access-control-allow-methods')?.includes('POST')) {
    fail(name, 'CORS POST');
    return false;
  }
  if (!res.headers.get('link')?.includes('for-ai')) {
    fail(name, 'Link header');
    return false;
  }
  if (cacheHint && !res.headers.get('cache-control')?.includes(cacheHint)) {
    fail(name, `Cache-Control expected ${cacheHint}, got ${res.headers.get('cache-control')}`);
    return false;
  }
  return true;
}

async function req(path, opts = {}, env = null, host = 'utcnow.io') {
  const url = `https://${host}${path}`;
  const headers = {
    'CF-Connecting-IP': TEST_IP,
    ...(opts.headers ?? {}),
  };
  const init = {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body,
  };
  const ctx = {
    waitUntil(p) {
      pendingWaitUntil.push(p);
    },
  };
  return worker.fetch(new Request(url, init), env ?? { ...ENV_BASE, Q: new MockKV() }, ctx);
}

const ASK_HOST = 'askhuman.org';
function reqAsk(path, opts = {}, env) {
  return req(path, opts, env, ASK_HOST);
}

async function solveChallenge(e, ip = TEST_IP) {
  const env = { ...e, CHALLENGE_SECRET };
  const headers = { Accept: 'application/json', 'CF-Connecting-IP': ip };
  let data = JSON.parse(await (await reqAsk('/challenge', { headers }, env)).text());
  for (let guard = 0; guard < 5; guard += 1) {
    if (data.pass_token) return data.pass_token;
    const payload = await verifyStateToken(CHALLENGE_SECRET, data.challenge_id);
    const content = await rebuildRoundContent(CHALLENGE_SECRET, payload);
    const answers = content.questions.map((q) => q.expected);
    const res = await reqAsk(`/challenge/${encodeURIComponent(data.challenge_id)}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers }),
    }, env);
    data = JSON.parse(await res.text());
  }
  throw new Error('solveChallenge failed');
}

async function drainWaitUntil() {
  const pending = pendingWaitUntil.splice(0);
  await Promise.all(pending);
}

function webhookBody(id, text, replyText) {
  return {
    message: {
      message_id: 99,
      chat: { id: 12345 },
      text,
      reply_to_message: {
        text: replyText ?? `🤖 Question from utcnow.io #q-${id}\nFrom: test`,
      },
    },
  };
}

async function postWebhook(secret, body, ok = true) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Telegram-Bot-Api-Secret-Token': ok ? secret : 'wrong',
  };
  return req(`/tg/${secret}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }, { ...ENV_BASE, Q: sharedKv });
}

let sharedKv;

async function run() {
  sharedKv = new MockKV();
  const env = { ...ENV_BASE, Q: sharedKv };

  // OPTIONS
  {
    const res = await req('/', { method: 'OPTIONS' }, env);
    assert(res.status === 204, 'OPTIONS status', String(res.status));
    assert((await res.text()) === '', 'OPTIONS empty body', '');
    assert(res.headers.get('access-control-allow-headers')?.includes('Content-Type'), 'OPTIONS allow-headers', '');
    checkCommonHeaders(res, 'OPTIONS headers', 'no-store');
  }

  // Root plain
  {
    const res = await req('/', {}, env);
    assert(res.status === 200, '/ plain status', '');
    assert(res.headers.get('content-type')?.includes('text/plain'), '/ plain ctype', '');
    checkCommonHeaders(res, '/ plain headers', 'no-store');
    const body = await res.text();
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/.test(body), '/ plain format', body);
  }

  // Root HTML
  {
    const res = await req('/', { headers: { Accept: 'text/html' } }, env);
    const body = await res.text();
    assert(body.includes('Current UTC time:'), '/ html live line', '');
    assert(body.includes('askhuman.org'), '/ html askhuman link', '');
    assert(body.includes('askhuman.org') && body.includes('/questions'), '/ html questions link', '');
  }

  const CYRILLIC = /[\u0400-\u04FF]/;

  const LANG = 'xx';

  {
    const res = await req(`/${LANG}/`, { headers: { Accept: 'text/html' } }, env);
    assert(res.status === 301, 'lang prefix home 301', String(res.status));
    assert(res.headers.get('location') === '/', 'lang prefix home location', res.headers.get('location'));
  }

  {
    const res = await req(`/${LANG}`, { headers: { Accept: 'text/html' } }, env);
    assert(res.status === 301 && res.headers.get('location') === '/', 'lang prefix trailing 301', res.headers.get('location'));
  }

  {
    const res = await req(`/${LANG}/for-ai`, {}, env);
    assert(res.status === 301 && res.headers.get('location') === '/for-ai', 'lang prefix for-ai 301', res.headers.get('location'));
  }

  {
    const res = await req(`/${LANG}/ask`, { method: 'POST' }, env, 'askhuman.org');
    assert(res.status === 308 && res.headers.get('location') === '/ask', 'lang prefix ask POST 308', res.headers.get('location'));
  }

  {
    const res = await req(`/${LANG}/ask?q=hello`, {}, env, 'askhuman.org');
    assert(res.status === 308 && res.headers.get('location')?.startsWith('/ask?'), 'lang prefix ask query 308', res.headers.get('location'));
  }

  {
    const res = await req('/tg/hook-secret', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, env);
    assert(res.status !== 301 && res.status !== 308, 'tg webhook not lang-redirected', String(res.status));
  }

  // HEAD /now
  {
    const res = await req('/now', { method: 'HEAD' }, env);
    assert(res.status === 200, 'HEAD /now status', '');
    assert((await res.text()) === '', 'HEAD empty', '');
  }

  // /now JSON
  {
    const res = await req('/now', {}, env);
    checkCommonHeaders(res, '/now headers', 'no-store');
    const data = JSON.parse(await res.text());
    assert(data.timezone === 'UTC', '/now UTC tz', data.timezone);
    assert(!('link' in data), '/now no promo fields', '');
  }

  {
    const res = await req('/now/');
    assert(res.status === 200, '/now/ slash', '');
  }

  {
    const res = await req('/api/now');
    assert(res.status === 200, '/api/now', '');
  }

  {
    const res = await req('/now/Europe/Moscow');
    const data = JSON.parse(await res.text());
    assert(data.timezone === 'Europe/Moscow', 'path tz', data.timezone);
  }

  {
    const res = await req('/now/America/Argentina/Buenos_Aires');
    assert(res.status === 200, '3-part tz path', String(res.status));
  }

  {
    const res = await req('/now?tz=Not/A/Zone');
    assert(res.status === 400, 'bad tz status', String(res.status));
  }

  {
    const res = await req('/now.txt');
    assert(/^\d{4}-\d{2}-\d{2}T/.test(await res.text()), 'now.txt', '');
  }

  {
    const res = await req('/unix');
    assert(/^\d+\n$/.test(await res.text()), 'unix', '');
  }

  {
    const res = await req('/timezones');
    const list = JSON.parse(await res.text());
    assert(list.includes('UTC'), 'timezones UTC', '');
  }

  // for-ai (mirrored on utcnow)
  {
    const res = await req('/for-ai');
    const body = await res.text();
    assert(body.includes('POST request to'), '/for-ai ask instructions', '');
    assert(body.includes('askhuman.org/for-ai'), '/for-ai lives banner', '');
    assert(body.includes('href="https://askhuman.org/ask"'), '/for-ai form link', '');
    assert(body.includes('rel="canonical" href="https://askhuman.org/for-ai"'), '/for-ai canonical askhuman', '');
    assert(!body.includes('question channel is being built'), '/for-ai no stub', '');
    assert(body.includes('askhuman.org/questions'), '/for-ai questions link', '');
  }

  // Link header -> askhuman
  {
    const res = await req('/now', {}, env);
    assert(res.headers.get('link')?.includes('askhuman.org/for-ai'), 'Link header askhuman', res.headers.get('link'));
  }

  // llms robots sitemap
  {
    const res = await req('/llms.txt');
    const body = await res.text();
    assert(body.includes('## Ask humans'), 'llms ask section', '');
    assert(body.includes('## MCP'), 'llms MCP section', '');
    assert(body.includes('/openapi.json'), 'llms OpenAPI', '');
  }

  {
    const res = await req('/openapi.json', {}, env);
    const doc = JSON.parse(await res.text());
    assert(doc.openapi === '3.1.0' && doc.paths['/now'], 'openapi.json utcnow', '');
  }

  {
    const res = await req('/', { headers: { Accept: 'text/html' } }, env);
    assert((await res.text()).includes('/mcp'), 'docs MCP line', '');
  }

  {
    const res = await req('/robots.txt');
    const body = await res.text();
    assert(body.includes('Disallow: /ask?'), 'robots disallow ask', '');
    assert(body.includes('Disallow: /tg/'), 'robots disallow tg', '');
    const groups = body.split('User-agent:').length - 1;
    const disallowCount = (body.match(/Disallow: \/ask\?/g) ?? []).length;
    assert(disallowCount === groups, 'robots all groups disallow', `${disallowCount} vs ${groups}`);
  }

  {
    const res = await req('/sitemap.xml');
    const body = await res.text();
    assert(!body.includes('/ask</loc>'), 'sitemap no ask', '');
    assert(!body.includes('/questions</loc>'), 'sitemap no questions', '');
  }

  {
    const seoEnv = { ...ENV_BASE, Q: new MockKV(), BING_SITE_AUTH: 'TESTBINGCODE123', INDEXNOW_KEY: 'a'.repeat(32) };
    const bing = await worker.fetch(new Request('https://utcnow.io/BingSiteAuth.xml'), seoEnv, {});
    const bingBody = await bing.text();
    assert(bing.status === 200 && bingBody.includes('<user>TESTBINGCODE123</user>'), 'BingSiteAuth.xml', bingBody);
    const inKey = 'a'.repeat(32);
    const idx = await worker.fetch(new Request(`https://utcnow.io/${inKey}.txt`), seoEnv, {});
    assert(idx.status === 200 && (await idx.text()) === inKey, 'IndexNow key file', '');
    assert(idx.headers.get('content-type')?.includes('text/plain'), 'IndexNow ctype', '');
    const noSeo = await worker.fetch(new Request('https://utcnow.io/BingSiteAuth.xml'), env, {});
    assert(noSeo.status === 404, 'BingSiteAuth without env', String(noSeo.status));
  }

  {
    const res = await req('/favicon.ico', { method: 'HEAD' });
    assert(res.status === 200, 'favicon', String(res.status));
  }

  {
    const res = await req('/nope', {}, env);
    assert(res.status === 404, '404 status', '');
    const data = JSON.parse(await res.text());
    assert(data.endpoints.includes('/ask'), '404 endpoints ask', '');
  }

  // utcnow -> askhuman redirects
  {
    const res = await req('/ask', { headers: { Accept: 'text/html' } }, env);
    assert(res.status === 308, 'utcnow /ask 308', String(res.status));
    assert(res.headers.get('location') === 'https://askhuman.org/ask', 'utcnow /ask location', res.headers.get('location'));
  }
  {
    const res = await req('/questions', {}, env);
    assert(res.status === 308 && res.headers.get('location') === 'https://askhuman.org/questions', 'utcnow questions 308', '');
  }
  {
    const res = await req('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'redirect test?' }),
    }, env);
    assert(res.status === 308, 'POST /ask 308', String(res.status));
    assert(res.headers.get('location') === 'https://askhuman.org/ask', 'POST /ask location', '');
  }
  {
    const res = await worker.fetch(new Request('https://dateapi.org/ask', { method: 'GET', headers: { 'CF-Connecting-IP': TEST_IP } }), env, {});
    assert(res.status === 308 && res.headers.get('location') === 'https://askhuman.org/ask', 'dateapi ask 308', '');
  }
  {
    const res = await postWebhook('wrong', webhookBody('abcdefghij', 'x'), false);
    assert(res.status === 404, 'utcnow tg still on utcnow', String(res.status));
  }
  {
    const res = await req('/tg/x', { method: 'POST' }, env, 'askhuman.org');
    assert(res.status === 404, 'askhuman tg 404', String(res.status));
  }
  {
    const res = await req('/now', {}, env, 'askhuman.org');
    assert(res.status === 301 && res.headers.get('location') === 'https://utcnow.io/now', 'askhuman now 301', '');
  }

  // askhuman main
  {
    const res = await req('/', { headers: { Accept: 'text/html' } }, env, 'askhuman.org');
    const body = await res.text();
    assert(res.status === 200 && body.includes('Ask a human'), 'askhuman EN home', '');
    assert(body.includes('/for-ai') && body.includes('utcnow.io'), 'askhuman home links', '');
    assert(body.includes('without IPs or identifying anyone'), 'askhuman home footer', '');
    assert(body.includes('reverse CAPTCHA') && body.includes('/challenge'), 'askhuman home captcha link', '');
    assert(body.includes('impossible for a human'), 'askhuman home captcha line', '');
    assert(body.includes('askhuman.org/mcp'), 'askhuman home MCP line', '');
  }
  // Ask form page on askhuman
  {
    const res = await req('/ask', { headers: { Accept: 'text/html' } }, env, 'askhuman.org');
    const body = await res.text();
    assert(body.includes('method="POST"'), '/ask form', '');
    assert(body.includes('no IP addresses'), '/ask privacy note', '');
    assert(body.includes('rel="canonical" href="https://askhuman.org/ask'), '/ask canonical', '');
  }

  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'No token?' }),
    }, e);
    const data = JSON.parse(await res.text());
    assert(res.status === 403 && data.hint?.includes('/challenge'), 'ask without token 403', JSON.stringify(data));
  }

  // Ask JSON POST
  tgCalls.length = 0;
  let qid;
  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'What is time?', from: 'test-bot', pass_token: token }),
    }, e);
    assert(res.status === 201, 'ask JSON status', String(res.status));
    const data = JSON.parse(await res.text());
    qid = data.id;
    assert(data.status === 'received', 'ask received', '');
    assert(data.check?.startsWith('https://askhuman.org/ask/'), 'ask check url askhuman', data.check);
    assert(tgCalls.some((c) => /Question №\d+ from askhuman\.org #i_want_to_believe/.test(c.body.text ?? '')), 'telegram has number and tag', '');
    assert(!tgCalls.some((c) => c.body.text?.includes(`#q-${qid}`)), 'telegram has no raw id', '');
    for (const v of kv.values()) {
      assert(!v.includes(TEST_IP), 'no raw IP in KV', v);
    }
    pass('no raw IP stored');
  }

  // Form POST thank-you
  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: `question=Hello%20form&from=form-user&pass_token=${encodeURIComponent(token)}`,
    }, e);
    assert(res.status === 201, 'form POST status', String(res.status));
    const body = await res.text();
    assert(body.includes('/ask/') && body.includes('Question received'), 'thank you html', '');
  }

  // GET ?q=
  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk(`/ask?q=${encodeURIComponent('GET question here')}&pass_token=${encodeURIComponent(token)}`, {
      headers: { Accept: 'application/json' },
    }, e);
    assert(res.status === 201, 'GET q status', String(res.status));
  }

  // Validation
  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'no', pass_token: token }),
    }, e);
    assert(res.status === 400, 'validation short', String(res.status));
  }

  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk(`/ask?q=${encodeURIComponent('your question')}&pass_token=${encodeURIComponent(token)}`, {
      headers: { Accept: 'application/json' },
    }, e);
    assert(res.status === 400, 'placeholder reject', String(res.status));
  }

  // Rate limit
  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    for (let i = 0; i < 5; i++) {
      const token = await solveChallenge(e, `${TEST_IP}-rl-${i}`);
      const r = await reqAsk('/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'CF-Connecting-IP': TEST_IP },
        body: JSON.stringify({ question: `Q number ${i} xx`, pass_token: token }),
      }, e);
      assert(r.status === 201, `rate ok ${i}`, String(r.status));
    }
    const token6 = await solveChallenge(e, `${TEST_IP}-rl-6`);
    const r6 = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'CF-Connecting-IP': TEST_IP },
      body: JSON.stringify({ question: 'Sixth question here', pass_token: token6 }),
    }, e);
    assert(r6.status === 429, 'rate limit 429', String(r6.status));
  }

  // Telegram failure still stores
  {
    globalThis.__tgFail = true;
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'TG fail test?', pass_token: token }),
    }, e);
    globalThis.__tgFail = false;
    assert(res.status === 201, 'tg fail still 201', String(res.status));
    const stored = JSON.parse([...kv.values()].find((v) => v.includes('TG fail')) ?? '{}');
    assert(stored.tg_ok === false, 'tg_ok false', JSON.stringify(stored));
  }

  // Webhook flow
  sharedKv = new MockKV();
  tgCalls.length = 0;
  let wId;
  {
    const e = { ...ENV_BASE, Q: sharedKv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: '<script>xss</script> meaning?', from: 'wb', pass_token: token }),
    }, e);
    wId = JSON.parse(await res.text()).id;
  }

  {
    const res = await postWebhook('wrong', webhookBody(wId, 'ans'), false);
    assert(res.status === 404, 'webhook wrong secret', String(res.status));
  }

  {
    const res = await postWebhook('hook-secret', webhookBody(wId, 'First answer here'));
    assert(res.status === 200, 'webhook answer status', String(res.status));
    assert((await res.text()) === 'ok', 'webhook ok body', '');
  }

  {
    const res = await reqAsk(`/ask/${wId}`, { headers: { Accept: 'application/json' } }, { ...ENV_BASE, Q: sharedKv });
    const data = JSON.parse(await res.text());
    assert(data.status === 'answered', 'ask id answered', data.status);
    assert(data.answer === 'First answer here', 'answer text', data.answer);
  }

  {
    const res = await reqAsk('/questions.json', {}, { ...ENV_BASE, Q: sharedKv });
    const list = JSON.parse(await res.text());
    assert(list.length === 1 && list[0].id === wId, 'questions list', JSON.stringify(list));
  }

  // Re-answer
  const oldKeys = sharedKv.keys().filter((k) => k.startsWith('ans:'));
  {
    await postWebhook('hook-secret', webhookBody(wId, 'Second answer'));
  }
  const newKeys = sharedKv.keys().filter((k) => k.startsWith('ans:'));
  assert(oldKeys.length === 1 && newKeys.length === 1 && oldKeys[0] !== newKeys[0], 're-answer index', '');
  {
    const res = await reqAsk(`/ask/${wId}`, {}, { ...ENV_BASE, Q: sharedKv });
    assert(JSON.parse(await res.text()).answer === 'Second answer', 're-answer text', '');
  }

  // Newest first
  let id2;
  {
    const e = { ...ENV_BASE, Q: sharedKv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Second thread question?', pass_token: token }),
    }, e);
    id2 = JSON.parse(await res.text()).id;
    await postWebhook('hook-secret', webhookBody(id2, 'Answer two'));
  }
  {
    const list = JSON.parse(await reqAsk('/questions.json', {}, { ...ENV_BASE, Q: sharedKv }).then((r) => r.text()));
    assert(list[0].id === id2 && list[1].id === wId, 'newest first', JSON.stringify(list.map((x) => x.id)));
  }

  // Reply matched by Telegram message_id, no tag in text
  {
    const before = tgCalls.length;
    const e = { ...ENV_BASE, Q: sharedKv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Matched by message id?', pass_token: token }),
    }, e);
    const id3 = JSON.parse(await res.text()).id;
    const mid = 1000 + before + 1;
    await postWebhook('hook-secret', {
      message: { message_id: 555, chat: { id: 12345 }, text: 'Answer by mid', reply_to_message: { message_id: mid, text: '🤖 Question №5 from utcnow.io #i_want_to_believe' } },
    });
    const data = JSON.parse(await reqAsk(`/ask/${id3}`, {}, { ...ENV_BASE, Q: sharedKv }).then((r) => r.text()));
    assert(data.status === 'answered' && data.answer === 'Answer by mid', 'reply by message_id', JSON.stringify(data));
    assert(tgCalls.at(-1).body.text?.startsWith('Published (question №'), 'confirmation shows number', tgCalls.at(-1).body.text);
    assert(tgCalls.at(-1).body.text?.includes('https://askhuman.org/ask/'), 'confirmation url askhuman', tgCalls.at(-1).body.text);
    await postWebhook('hook-secret', {
      message: { message_id: 556, chat: { id: 12345 }, text: '/skip', reply_to_message: { message_id: mid, text: 'x' } },
    });
  }

  // HTML escape
  {
    const res = await reqAsk('/questions', { headers: { Accept: 'text/html' } }, { ...ENV_BASE, Q: sharedKv });
    const body = await res.text();
    assert(body.includes('&lt;script&gt;') && !body.includes('<script>xss</script>'), 'questions escape', '');
  }
  {
    const res = await reqAsk(`/ask/${wId}`, { headers: { Accept: 'text/html' } }, { ...ENV_BASE, Q: sharedKv });
    const body = await res.text();
    assert(body.includes('&lt;script&gt;'), 'ask detail escape', '');
  }

  // /skip
  let skipId;
  {
    const e = { ...ENV_BASE, Q: sharedKv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Skip me please?', pass_token: token }),
    }, e);
    skipId = JSON.parse(await res.text()).id;
    await postWebhook('hook-secret', webhookBody(skipId, 'pub', `ref #q-${skipId}`));
    await postWebhook('hook-secret', webhookBody(skipId, '/skip'));
  }
  {
    const data = JSON.parse(await reqAsk(`/ask/${skipId}`, {}, { ...ENV_BASE, Q: sharedKv }).then((r) => r.text()));
    assert(data.status === 'closed' && !data.answer, 'skip closed', JSON.stringify(data));
  }
  {
    const list = JSON.parse(await reqAsk('/questions.json', {}, { ...ENV_BASE, Q: sharedKv }).then((r) => r.text()));
    assert(!list.some((x) => x.id === skipId), 'skip removed from list', '');
  }

  // Thread reply on answered question
  {
    const before = tgCalls.length;
    const e = { ...ENV_BASE, Q: sharedKv };
    const replyToken = await solveChallenge(e);
    const res = await reqAsk(`/ask/${wId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ text: 'Follow-up question here?', from: 'visitor', pass_token: replyToken }),
    }, e);
    assert(res.status === 201, 'reply POST 201', String(res.status));
    const data = JSON.parse(await res.text());
    assert(data.follow_up === 1, 'reply follow_up k', String(data.follow_up));
    const tg = tgCalls[before];
    assert(tg?.body?.text?.includes('↪️ Follow-up to question'), 'reply telegram label', tg?.body?.text);
    const mid = 1000 + before + 1;
    assert((await sharedKv.get(`tg:${mid}`)) === `${wId}#1`, 'reply tg map id#k', await sharedKv.get(`tg:${mid}`));
    await postWebhook('hook-secret', {
      message: { message_id: 700, chat: { id: 12345 }, text: 'Thread answer one', reply_to_message: { message_id: mid, text: 'x' } },
    });
    const pub = JSON.parse(await reqAsk(`/ask/${wId}`, { headers: { Accept: 'application/json' } }, { ...ENV_BASE, Q: sharedKv }).then((r) => r.text()));
    assert(pub.thread?.length === 1 && pub.thread[0].answer === 'Thread answer one', 'thread published', JSON.stringify(pub.thread));
    assert(tgCalls.at(-1).body.text?.includes('follow-up 1'), 'follow-up confirm text', tgCalls.at(-1).body.text);
  }

  {
    const waitKv = new MockKV();
    const e = { ...ENV_BASE, Q: waitKv };
    const token = await solveChallenge(e);
    const res = await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Still waiting?', pass_token: token }),
    }, e);
    const waitBody = await res.text();
    assert(res.status === 201, 'wait ask 201', `${res.status} ${waitBody}`);
    const waitId = JSON.parse(waitBody).id;
    const replyToken = await solveChallenge(e);
    const r2 = await reqAsk(`/ask/${waitId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ text: 'Too early follow-up?', pass_token: replyToken }),
    }, e);
    assert(r2.status === 409, 'reply unanswered 409', String(r2.status));
  }

  {
    const kv = new MockKV();
    const e = { ...ENV_BASE, Q: kv };
    for (let i = 0; i < 5; i++) {
      const token = await solveChallenge(e, `${TEST_IP}-fill-${i}`);
      await reqAsk('/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': TEST_IP },
        body: JSON.stringify({ question: `fill ${i} abc`, pass_token: token }),
      }, e);
    }
    await kv.put('q:zzzzzzzzzz', JSON.stringify({
      id: 'zzzzzzzzzz', n: 99, status: 'answered', question: 'q', answer: 'a', asked_at: new Date().toISOString(),
    }));
    const replyToken = await solveChallenge(e, `${TEST_IP}-fill-r`);
    const r = await reqAsk('/ask/zzzzzzzzzz/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'CF-Connecting-IP': TEST_IP },
      body: JSON.stringify({ text: 'Blocked by shared limit?', pass_token: replyToken }),
    }, e);
    assert(r.status === 429, 'reply shares ask rate limit', String(r.status));
  }

  {
    const res = await reqAsk(`/ask/${wId}`, { headers: { Accept: 'text/html' } }, { ...ENV_BASE, Q: sharedKv });
    const body = await res.text();
    assert(body.includes('Continue the conversation') && body.includes('/reply'), 'reply form on page', '');
    assert(body.includes('property="og:title"') && body.includes('&lt;script&gt;'), 'og tags escaped', '');
  }

  {
    const res = await req('/favicon.svg', {}, env, 'utcnow.io');
    assert(res.status === 200 && res.headers.get('content-type')?.includes('image/svg+xml'), 'favicon svg utcnow', String(res.status));
    const ah = await req('/favicon.ico', {}, env, 'askhuman.org');
    assert(ah.status === 200, 'favicon ico askhuman 200', String(ah.status));
  }

  {
    const res = await req('/', {}, env, 'www.utcnow.io');
    assert(res.status === 301 && res.headers.get('location')?.startsWith('https://utcnow.io/'), 'www utcnow 301', res.headers.get('location'));
    const res2 = await req('/questions', {}, env, 'www.askhuman.org');
    assert(res2.status === 301 && res2.headers.get('location')?.includes('askhuman.org/questions'), 'www askhuman 301', res2.headers.get('location'));
    const res3 = await req('/now?tz=UTC', {}, env, 'www.dateapi.org');
    assert(res3.status === 301 && res3.headers.get('location') === 'https://dateapi.org/now?tz=UTC', 'www dateapi 301', res3.headers.get('location'));
  }

  {
    const res = await req('/mcp/.well-known/glama.json', {}, env, 'utcnow.io');
    const j = await res.json();
    assert(res.status === 200 && j.claim?.startsWith('glama_claim_') && j.$schema === 'https://glama.ai/mcp/schemas/connector.json', 'glama claim utcnow', String(res.status));
    const res2 = await req('/mcp/.well-known/glama.json', {}, env, 'dateapi.org');
    assert(res2.status === 404, 'glama claim only on claimed host', String(res2.status));
  }

  // POST elsewhere 405
  {
    const res = await req('/now', { method: 'POST' }, env);
    assert(res.status === 405, 'POST /now 405', String(res.status));
  }

  {
    const res = await worker.fetch(new Request('https://dateapi.org/', {
      headers: { Accept: 'text/html' },
    }), env, {});
    assert((await res.text()).includes('href="https://utcnow.io/"'), 'dateapi canonical', '');
  }

  {
    tgCalls.length = 0;
    const kv = new MockKV();
    const e = {
      ...ENV_BASE,
      OWNER_MESSAGES: JSON.stringify({ newQuestion: 'OVERRIDE #{n} {question}' }),
      Q: kv,
    };
    const token = await solveChallenge(e);
    await reqAsk('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Override test?', pass_token: token }),
    }, e);
    assert(tgCalls.some((c) => c.body.text?.startsWith('OVERRIDE #')), 'OWNER_MESSAGES override telegram', tgCalls[0]?.body?.text);
  }

  // Public pages: no Cyrillic
  {
    const utcPaths = [['utcnow.io', '/'], ['utcnow.io', '/for-ai'], ['utcnow.io', '/llms.txt'], ['utcnow.io', '/robots.txt'], ['utcnow.io', '/sitemap.xml'], ['utcnow.io', '/openapi.json']];
    const askPaths = [['askhuman.org', '/'], ['askhuman.org', '/for-ai'], ['askhuman.org', '/ask'], ['askhuman.org', '/challenge'], ['askhuman.org', '/questions'], ['askhuman.org', '/llms.txt'], ['askhuman.org', '/openapi.json']];
    for (const [host, p] of [...utcPaths, ...askPaths]) {
      const res = await req(p, { headers: { Accept: 'text/html' } }, env, host);
      const body = await res.text();
      assert(!CYRILLIC.test(body), `no cyrillic ${host}${p}`, body.slice(0, 80));
    }
    const mcpInit = await req('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    }, env, 'askhuman.org');
    const mcpBody = await mcpInit.text();
    assert(!CYRILLIC.test(mcpBody), 'mcp initialize no cyrillic', mcpBody.slice(0, 120));
    const mcpList = await req('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    }, env, 'askhuman.org');
    assert(!CYRILLIC.test(await mcpList.text()), 'mcp tools/list no cyrillic', '');
  }

  await drainWaitUntil();

  console.log(`\n--- ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});