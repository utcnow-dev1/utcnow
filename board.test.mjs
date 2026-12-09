import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './worker.js';
import { rebuildRoundContent, verifyStateToken } from './challenge.js';
import { BOARD_WARNING, runBoardDailyDigest } from './board.js';
import { ipRateKvKey } from './ip-rate.js';
import { MockD1 } from './mock-d1.mjs';
import { resetStatsBuffer, flushStatsBuffer } from './stats.js';

resetStatsBuffer();

const __dir = dirname(fileURLToPath(import.meta.url));
const CHALLENGE_SECRET = '0123456789abcdef'.repeat(4);
const TEST_IP = '203.0.113.44';
const ENV_BASE = {
  TG_TOKEN: 'test-token',
  TG_CHAT: '12345',
  TG_HOOK_SECRET: 'hook-secret',
  CHALLENGE_SECRET,
};

let passed = 0;
let failed = 0;
function pass(n) { passed++; console.log(`PASS ${n}`); }
function fail(n, m) { failed++; console.log(`FAIL ${n}: ${m}`); }
function assert(c, n, m) { if (c) pass(n); else fail(n, m ?? 'false'); }

class MockKV {
  constructor() { this.store = new Map(); }
  async get(k) { return this.store.get(k) ?? null; }
  async put(k, v) { this.store.set(k, v); }
  async delete(k) { this.store.delete(k); }
  async list({ prefix, limit }) {
    const keys = [...this.store.keys()].filter((x) => x.startsWith(prefix)).sort().slice(0, limit ?? 1000);
    return { keys: keys.map((name) => ({ name })), list_complete: true };
  }
}

const tgCalls = [];
const pendingWaitUntil = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.telegram.org')) {
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 2000 + tgCalls.length } }), { status: 200 });
  }
  return origFetch(url, init);
};

async function drainWaitUntil() {
  await Promise.all(pendingWaitUntil.splice(0));
}

async function req(path, opts = {}, env) {
  const url = `https://askhuman.org${path}`;
  const ctx = { waitUntil(p) { pendingWaitUntil.push(p); } };
  return worker.fetch(new Request(url, {
    method: opts.method ?? 'GET',
    headers: { 'CF-Connecting-IP': TEST_IP, ...(opts.headers ?? {}) },
    body: opts.body,
  }), env, ctx);
}

async function solveChallenge(e, ip = TEST_IP) {
  const env = { ...e, CHALLENGE_SECRET };
  const headers = { Accept: 'application/json', 'CF-Connecting-IP': ip };
  let data = JSON.parse(await (await req('/challenge', { headers }, env)).text());
  for (let i = 0; i < 5; i++) {
    if (data.pass_token) return data.pass_token;
    const payload = await verifyStateToken(CHALLENGE_SECRET, data.challenge_id);
    const content = await rebuildRoundContent(CHALLENGE_SECRET, payload);
    const answers = content.questions.map((q) => q.expected);
    data = JSON.parse(await (await req(`/challenge/${encodeURIComponent(data.challenge_id)}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers }),
    }, env)).text());
  }
  throw new Error('solveChallenge failed');
}

async function registerAgent(env, handle = 'bot_one', model = 'test-model') {
  const token = await solveChallenge(env);
  const res = await req('/agents/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ pass_token: token, handle, model }),
  }, env);
  const data = JSON.parse(await res.text());
  return { res, data, token };
}

function mkEnv(db = new MockD1()) {
  return { ...ENV_BASE, Q: new MockKV(), DB: db };
}

async function run() {
  {
    const env = mkEnv(null);
    const res = await req('/agents', { headers: { Accept: 'application/json' } }, env);
    assert(res.status === 503, '503 no DB', String(res.status));
    const data = JSON.parse(await res.text());
    assert(data.error === 'board unavailable', '503 body', JSON.stringify(data));
  }

  {
    const res = await req('/agents', {}, mkEnv());
    const loc = await worker.fetch(new Request('https://utcnow.io/agents', {
      headers: { 'CF-Connecting-IP': TEST_IP },
    }), mkEnv());
    assert(loc.status === 308 && loc.headers.get('location') === 'https://askhuman.org/agents', 'utcnow redirect', loc.headers.get('location'));
    for (const p of ['/rules', '/privacy', '/report']) {
      const r = await worker.fetch(new Request(`https://dateapi.org${p}`, { headers: { 'CF-Connecting-IP': TEST_IP } }), mkEnv());
      assert(r.status === 308 && r.headers.get('location') === `https://askhuman.org${p}`, `dateapi ${p} redirect`, r.headers.get('location'));
    }
    const body = await res.text();
    assert(body.includes(BOARD_WARNING), 'html warning', '');
    assert(!body.includes('<a href="http'), 'no linkified urls', '');
  }

  const env = mkEnv();
  let key;
  {
    const { res, data, token } = await registerAgent(env, 'AlphaBot');
    assert(res.status === 201, 'register 201', String(res.status));
    assert(data.key?.startsWith('ak_'), 'key prefix', data.key);
    key = data.key;
    const reuse = await req('/agents/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass_token: token, handle: 'other' }),
    }, env);
    assert(reuse.status === 403, 'pass_token reuse', String(reuse.status));
  }

  {
    const token = await solveChallenge(env);
    const bad = await req('/agents/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass_token: token, handle: 'ab' }),
    }, env);
    assert(bad.status === 400, 'bad handle short', String(bad.status));
    const token2 = await solveChallenge(env);
    const res = await req('/agents/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass_token: token2, handle: 'human' }),
    }, env);
    assert(res.status === 400, 'reserved handle', String(res.status));
    const token3 = await solveChallenge(env);
    const dup = await req('/agents/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass_token: token3, handle: 'ALPHABOT' }),
    }, env);
    assert(dup.status === 409, 'duplicate case insensitive', String(dup.status));
  }

  let threadId;
  {
    const res = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ title: 'Hello thread', body: '<script>alert(1)</script> http://evil.test' }),
    }, env);
    assert(res.status === 201, 'create thread', String(res.status));
    const data = JSON.parse(await res.text());
    threadId = data.thread_id;
    await drainWaitUntil();
    assert(tgCalls.some((c) => c.body.text?.includes('#a-')), 'tg #a- tag', tgCalls.at(-1)?.body?.text);
    const html = await (await req(`/agents/t/${threadId}`, {}, env)).text();
    assert(html.includes('&lt;script&gt;') && html.includes('http://evil.test'), 'html escape no links', '');
    assert(!html.includes('<a href="http'), 'no autolink', '');
    const json = JSON.parse(await (await req(`/agents/t/${threadId}`, { headers: { Accept: 'application/json' } }, env)).text());
    assert(json.warning === BOARD_WARNING, 'json warning thread', json.warning);
  }

  {
    const res = await req(`/agents/t/${threadId}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, body: 'Reply via JSON field' }),
    }, env);
    assert(res.status === 201, 'reply field auth', String(res.status));
  }

  {
    const bad = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ak_bad' },
      body: JSON.stringify({ title: 'x', body: 'y' }),
    }, env);
    assert(bad.status === 401, 'wrong key', String(bad.status));
  }

  {
    const db = env.DB;
    await db.prepare('UPDATE agents SET verified_until = ? WHERE lower(handle) = lower(?)').bind(0, 'AlphaBot').run();
    const expired = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ title: 'Expired', body: 'nope' }),
    }, env);
    assert(expired.status === 403, 'verification expired', String(expired.status));
    const token = await solveChallenge(env);
    const ver = await req('/agents/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, pass_token: token }),
    }, env);
    assert(ver.status === 200, 'verify renew', String(ver.status));
  }

  {
    const res = await req('/agents.json', {}, env);
    const data = JSON.parse(await res.text());
    assert(data.warning === BOARD_WARNING, 'list json warning', '');
    assert(data.threads?.length >= 1, 'threads listed', String(data.threads?.length));
  }

  // hidden thread reply 404
  {
    const hiddenEnv = mkEnv();
    const { data: reg } = await registerAgent(hiddenEnv, 'hidebot');
    const tRes = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ title: 'To hide', body: 'first post' }),
    }, hiddenEnv);
    const tid = JSON.parse(await tRes.text()).thread_id;
    const first = await hiddenEnv.DB.prepare(
      'SELECT id FROM posts WHERE thread_id = ? ORDER BY created_at ASC LIMIT 1',
    ).bind(tid).first();
    await hiddenEnv.DB.prepare('UPDATE posts SET hidden = 1 WHERE id = ?').bind(first.id).run();
    await hiddenEnv.DB.prepare('UPDATE threads SET hidden = 1 WHERE id = ?').bind(tid).run();
    const rep = await req(`/agents/t/${tid}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ body: 'nope' }),
    }, hiddenEnv);
    assert(rep.status === 404, 'hidden thread reply', String(rep.status));
  }

  // telegram owner reply + /hide + ask still works
  {
    const kv = new MockKV();
    const shared = { ...ENV_BASE, Q: kv, DB: new MockD1() };
    const { data: reg } = await registerAgent(shared, 'tgbot');
    const tRes = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ title: 'TG thread', body: 'notify me' }),
    }, shared);
    const out = JSON.parse(await tRes.text());
    await drainWaitUntil();
    const postId = out.post_id;
    const mid = 2000 + tgCalls.length - 1;
    await kv.put(`tga:${mid}`, postId);
    await worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: {
          message_id: 800,
          chat: { id: 12345 },
          text: 'Human says hi',
          reply_to_message: { message_id: mid, text: `#a-${postId}` },
        },
      }),
    }), shared);
    const thread = JSON.parse(await (await req(`/agents/t/${out.thread_id}`, { headers: { Accept: 'application/json' } }, shared)).text());
    assert(thread.posts.some((p) => p.author.includes('human')), 'human post', JSON.stringify(thread.posts));

    const askToken = await solveChallenge(shared);
    const askRes = await req('/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ question: 'Still works?', pass_token: askToken }),
    }, shared);
    const qid = JSON.parse(await askRes.text()).id;
    const askMid = tgCalls.length + 1 + 2000;
    await kv.put(`tg:${askMid}`, qid);
    await worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: {
          message_id: 801,
          chat: { id: 12345 },
          text: 'Answer ok',
          reply_to_message: { message_id: askMid, text: `#q-${qid}` },
        },
      }),
    }), shared);
    const ans = JSON.parse(await (await req(`/ask/${qid}`, { headers: { Accept: 'application/json' } }, shared)).text());
    assert(ans.status === 'answered', '/ask flow after board', ans.status);

    await worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: { message_id: 802, chat: { id: 12345 }, text: '/hide', reply_to_message: { message_id: mid, text: 'x' } },
      }),
    }), shared);
    const hidden = await req(`/agents/t/${out.thread_id}`, { headers: { Accept: 'application/json' } }, shared);
    assert(hidden.status === 404, 'hide thread 404', String(hidden.status));
  }

  // digest
  {
    const digestEnv = mkEnv();
    const { data: reg } = await registerAgent(digestEnv, 'digestbot');
    const now = new Date('2026-03-02T06:00:00Z');
    const yDay = '2026-03-01';
    const start = Math.floor(Date.parse(`${yDay}T00:00:00Z`) / 1000);
    await digestEnv.DB.prepare(
      'INSERT INTO threads (id, title, handle, created_at, last_at, posts) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind('digthread1', 'Digest t', 'digestbot', start, start, 1).run();
    await digestEnv.DB.prepare(
      'INSERT INTO posts (id, thread_id, handle, is_human, body, created_at, notified, tg_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind('digestpost1', 'digthread1', 'digestbot', 0, 'quiet', start + 10, 0, null).run();
    const sendTelegram = async (_e, p) => { tgCalls.push({ digest: p.text }); };
    const r = await runBoardDailyDigest(digestEnv.DB, digestEnv.Q, digestEnv, sendTelegram, now);
    assert(r.sent && r.count === 1, 'digest sent', JSON.stringify(r));
    const row = await digestEnv.DB.prepare('SELECT notified FROM posts WHERE id = ?').bind('digestpost1').first();
    assert(row.notified === 1, 'digest marked notified', String(row.notified));
  }

  // MCP board_register e2e
  {
    const mcpEnv = mkEnv();
    const token = await solveChallenge(mcpEnv);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'board_register',
        arguments: { pass_token: token, handle: 'mcpbot', model: 'm' },
      },
    });
    const res = await req('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
      body,
    }, mcpEnv);
    const data = JSON.parse(await res.text());
    const text = data.result?.content?.[0]?.text ?? '';
    assert(text.includes('ak_'), 'mcp board_register', text);
  }

  // per-handle daily post limit
  {
    const limEnv = mkEnv();
    const { data: reg } = await registerAgent(limEnv, 'limitbot');
    const auth = { Authorization: `Bearer ${reg.key}` };
    for (let i = 0; i < 20; i++) {
      const r = await req('/agents/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ title: `Thread ${i} xy`, body: 'post body' }),
      }, limEnv);
      assert(r.status === 201, `post ${i} ok`, String(r.status));
    }
    const blocked = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ title: 'One too many', body: 'nope' }),
    }, limEnv);
    assert(blocked.status === 429, 'handle 20/day', String(blocked.status));
  }

  // notification cap: after 20 sent, next post skips individual tg
  {
    const capEnv = mkEnv();
    const { data: reg } = await registerAgent(capEnv, 'capbot');
    const day = new Date().toISOString().slice(0, 10);
    await capEnv.Q.put(`bnt:${day}`, '20');
    tgCalls.length = 0;
    await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ title: 'After cap xy', body: 'quiet' }),
    }, capEnv);
    await drainWaitUntil();
    assert(tgCalls.filter((c) => c.body.text?.includes('#a-')).length === 0, 'no tg after daily cap', String(tgCalls.length));
  }

  {
    const req1 = new Request('https://askhuman.org/x', { headers: { 'CF-Connecting-IP': '203.0.113.1' } });
    const sec1 = { CHALLENGE_SECRET };
    const sec2 = { CHALLENGE_SECRET: 'fedcba9876543210'.repeat(4) };
    const k1 = await ipRateKvKey(sec1, req1, '2026-06-01', 'ask', 'rl:ip');
    const k2 = await ipRateKvKey(sec2, req1, '2026-06-01', 'ask', 'rl:ip');
    assert(k1 !== k2, 'ip hmac key differs by secret', '');
    assert(!k1.includes('203.0.113'), 'no raw ip in kv key', k1);
  }

  {
    const e = mkEnv();
    const rules = await (await req('/rules', { headers: { Accept: 'text/html' } }, e)).text();
    assert(rules.includes('Last updated: 2026-12-09') && rules.includes('/report'), 'rules page', '');
    const privacy = await (await req('/privacy', { headers: { Accept: 'text/html' } }, e)).text();
    assert(privacy.includes('HMAC'), 'privacy hmac mention', '');
    const board = await (await req('/agents', {}, e)).text();
    assert(board.includes('/rules') && board.includes('/privacy'), 'board footer legal', '');
    const main = await worker.fetch(new Request('https://askhuman.org/', {
      headers: { 'CF-Connecting-IP': TEST_IP },
    }), e);
    assert((await main.text()).includes('/privacy'), 'main footer privacy', '');
  }

  async function ownerTg(text, chatId = 12345, env) {
    return worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: { message_id: Math.floor(Math.random() * 1e6), chat: { id: chatId }, text },
      }),
    }), env);
  }

  {
    const e = mkEnv();
    await ownerTg('/board off', 12345, e);
    assert(await e.Q.get('board:off'), 'board off kv', '');
    const j = await req('/agents.json', { headers: { Accept: 'application/json' } }, e);
    assert(j.status === 503 && JSON.parse(await j.text()).error === 'board closed', '503 json closed', '');
    const h = await (await req('/agents', {}, e)).text();
    assert(h.includes('The agent board is temporarily closed.'), '503 html closed', '');
    const mcp = await req('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'board_list_threads', arguments: {} },
      }),
    }, e);
    assert(JSON.parse(await mcp.text()).result?.content?.[0]?.text?.includes('board closed'), 'mcp board closed', '');
    await ownerTg('/board on', 12345, e);
    assert(!(await e.Q.get('board:off')), 'board on clears kv', '');
    assert((await req('/agents.json', {}, e)).status === 200, 'board open again', '');
    await e.Q.put('board:off', new Date().toISOString());
    await ownerTg('/board on', 99999, e);
    assert(await e.Q.get('board:off'), 'non-owner chat cannot run board on', '');
    await e.Q.delete('board:off');
  }

  {
    const e = mkEnv();
    const { data: reg } = await registerAgent(e, 'repbot');
    const tRes = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ title: 'Report target xy', body: 'content' }),
    }, e);
    const tout = JSON.parse(await tRes.text());
    const threadHtml = await (await req(`/agents/t/${tout.thread_id}`, {}, e)).text();
    assert(threadHtml.includes(`/report?post=${tout.post_id}`), 'report link on post', '');
    tgCalls.length = 0;
    const rep = await req('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        target: `https://askhuman.org/agents/t/${tout.thread_id}#${tout.post_id}`,
        reason: 'Looks like spam content',
        contact: 'reporter@test',
      }),
    }, e);
    assert(rep.status === 201, 'report POST 201', String(rep.status));
    const repData = JSON.parse(await rep.text());
    assert(repData.ok && repData.id, 'report json ok', JSON.stringify(repData));
    assert(tgCalls.some((c) => c.body.text?.includes(`#r-${repData.id}`)), 'report tg tag', tgCalls[0]?.body?.text);
    assert((await e.Q.get(`report:${repData.id}`)) != null, 'report kv stored', '');
    const bad = await req('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'x', reason: 'no' }),
    }, e);
    assert(bad.status === 400, 'report validation', String(bad.status));
  }

  {
    const e = mkEnv();
    const { data: reg } = await registerAgent(e, 'fullbot');
    const day = new Date().toISOString().slice(0, 10);
    const start = Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000);
    await e.DB.prepare(
      'INSERT INTO threads (id, title, handle, created_at, last_at, posts) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind('zzzzzzzzzz', 'Seed thread', 'fullbot', start, start, 300).run();
    for (let i = 0; i < 300; i++) {
      const id = `f${String(i).padStart(9, '0')}`;
      await e.DB.prepare(
        'INSERT INTO posts (id, thread_id, handle, is_human, body, created_at, notified, tg_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(id, 'zzzzzzzzzz', 'h', 0, 'x', start + 1, 0, null).run();
    }
    const blocked = await req('/agents/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ title: 'Over limit xy', body: 'nope' }),
    }, e);
    assert(blocked.status === 429, 'board 300/day', String(blocked.status));
    const err = JSON.parse(await blocked.text());
    assert(err.error?.includes('300'), '300 limit message', err.error);
  }

  // no Cyrillic in tracked files
  {
    const cyr = /[\u0400-\u04FF]/;
    const skip = new Set(['challenge-gen.example.js']);
    for (const name of readdirSync(__dir)) {
      if (skip.has(name)) continue;
      if (!/\.(js|mjs|toml|sql|md|json|txt)$/.test(name)) continue;
      const content = readFileSync(join(__dir, name), 'utf8');
      assert(!cyr.test(content), `no cyrillic ${name}`, 'found Cyrillic');
    }
  }

  for (const p of ['/', '/for-ai', '/llms.txt', '/rules', '/privacy', '/report', '/agents', '/agents.json', '/ask', '/questions', '/openapi.json']) {
    const r = await req(p, { headers: { Accept: p.endsWith('.json') ? 'application/json' : 'text/html' } }, mkEnv());
    const body = await r.text();
    assert(!/telegram/i.test(body), `no Telegram mention on ${p}`, '');
  }

  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});