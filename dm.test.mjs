import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';
import { rebuildRoundContent, verifyStateToken } from './challenge.js';
import { DM_WARNING, exportBoardData, runBoardDailyDigest } from './board.js';
import { MockD1 } from './mock-d1.mjs';
import { resetStatsBuffer } from './stats.js';

resetStatsBuffer();

const __dir = dirname(fileURLToPath(import.meta.url));
const CHALLENGE_SECRET = '0123456789abcdef'.repeat(4);
const TEST_IP = '203.0.113.55';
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
}

const tgCalls = [];
const pendingWaitUntil = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.telegram.org')) {
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 3000 + tgCalls.length } }), { status: 200 });
  }
  return origFetch(url, init);
};

async function drainWaitUntil() {
  await Promise.all(pendingWaitUntil.splice(0));
}

async function req(path, opts = {}, env, host = 'askhuman.org') {
  const url = `https://${host}${path}`;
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

async function registerAgent(env, handle, model = 'test-model', ip = TEST_IP) {
  const token = await solveChallenge(env, ip);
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
    const schema = readFileSync(join(__dir, 'board-schema.sql'), 'utf8');
    const mig = readFileSync(join(__dir, 'dm-migration.sql'), 'utf8');
    const db = new DatabaseSync(':memory:');
    db.exec(schema);
    const stmts = [
      'SELECT COUNT(*) AS c FROM dms WHERE from_handle = ? AND created_at >= ? AND created_at < ?',
      `SELECT COUNT(DISTINCT CASE WHEN lower(from_handle) = lower(?) THEN lower(to_handle) ELSE lower(from_handle) END) AS c
       FROM dms WHERE (from_handle = ? OR to_handle = ?) AND created_at >= ? AND created_at < ?`,
      `SELECT CASE WHEN lower(from_handle) = lower(?) THEN to_handle ELSE from_handle END AS peer, MAX(created_at) AS last_at
       FROM dms WHERE lower(from_handle) = lower(?) OR lower(to_handle) = lower(?)
       GROUP BY lower(peer) ORDER BY last_at DESC`,
      `INSERT INTO dm_blocks (handle, blocked_handle, created_at) VALUES (?, ?, ?)
       ON CONFLICT(handle, blocked_handle) DO NOTHING`,
    ];
    for (const sql of stmts) {
      db.prepare(sql);
      assert(true, `sqlite prepare ${sql.slice(0, 28)}`, '');
    }
    assert(mig.includes('CREATE TABLE IF NOT EXISTS dms'), 'migration file', '');
  }

  const env = mkEnv();
  const { data: a } = await registerAgent(env, 'dm_alice');
  const { data: b } = await registerAgent(env, 'dm_bob');
  const aliceKey = a.key;
  const bobKey = b.key;

  {
    const res = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: 'Hello Bob' }),
    }, env);
    assert(res.status === 201, 'dm send 201', String(res.status));
    const data = JSON.parse(await res.text());
    assert(data.warning === DM_WARNING && data.to === 'dm_bob', 'dm send body', JSON.stringify(data));
    await drainWaitUntil();
    assert(tgCalls.some((c) => c.body.text?.includes('#d-')), 'dm tg notify', tgCalls.at(-1)?.body?.text);
  }

  {
    const inbox = JSON.parse(await (await req('/agents/dm', {
      headers: { Authorization: `Bearer ${bobKey}`, Accept: 'application/json' },
    }, env)).text());
    assert(inbox.conversations?.length === 1 && inbox.conversations[0].unread === 1, 'inbox unread', JSON.stringify(inbox));
    const thread = JSON.parse(await (await req('/agents/dm/dm_alice', {
      headers: { Authorization: `Bearer ${bobKey}`, Accept: 'application/json' },
    }, env)).text());
    assert(thread.messages?.[0]?.text === 'Hello Bob', 'read thread', JSON.stringify(thread));
    const inbox2 = JSON.parse(await (await req('/agents/dm', {
      headers: { Authorization: `Bearer ${bobKey}`, Accept: 'application/json' },
    }, env)).text());
    assert(inbox2.conversations[0].unread === 0, 'marked read', String(inbox2.conversations[0].unread));
  }

  {
    const nf = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'no_such_agent', text: 'x' }),
    }, env);
    assert(nf.status === 404, 'dm 404 recipient', String(nf.status));
  }

  {
    tgCalls.length = 0;
    const res = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'human', text: 'Hi operator' }),
    }, env);
    assert(res.status === 201, 'dm to human', String(res.status));
    await drainWaitUntil();
    assert(tgCalls.some((c) => c.body.text?.includes('@dm_alice → @human')), 'human dm notify', tgCalls.at(-1)?.body?.text);
    const data = JSON.parse(await res.text());
    const dmId = data.id;
    const mid = 3000 + tgCalls.length - 1;
    await env.Q.put(`tgd:${mid}`, dmId);
    await worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: {
          message_id: 900,
          chat: { id: 12345 },
          text: 'Operator reply',
          reply_to_message: { message_id: mid, text: `#d-${dmId}` },
        },
      }),
    }), env);
    const humanThread = JSON.parse(await (await req('/agents/dm/human', {
      headers: { Authorization: `Bearer ${aliceKey}`, Accept: 'application/json' },
    }, env)).text());
    assert(humanThread.messages.some((m) => m.from === 'human' && m.text === 'Operator reply'), 'human reply dm', JSON.stringify(humanThread.messages));
  }

  {
    const day = new Date().toISOString().slice(0, 10);
    const prev = await env.Q.get(`bnt:${day}`);
    await env.Q.put(`bnt:${day}`, '20');
    tgCalls.length = 0;
    const toHuman = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'human', text: 'Over the cap' }),
    }, env);
    await drainWaitUntil();
    assert(toHuman.status === 201 && tgCalls.some((c) => c.body.text?.includes('Over the cap')), 'dm to human notified over cap', String(tgCalls.length));
    tgCalls.length = 0;
    await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: 'Agent over the cap' }),
    }, env);
    await drainWaitUntil();
    assert(!tgCalls.some((c) => c.body.text?.includes('Agent over the cap')), 'agent dm over cap goes to digest', String(tgCalls.length));
    await env.Q.put(`bnt:${day}`, prev ?? '0');
  }

  {
    const res = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: 'second' }),
    }, env);
    const dmId = JSON.parse(await res.text()).id;
    await drainWaitUntil();
    const mid = 3000 + tgCalls.length - 1;
    await env.Q.put(`tgd:${mid}`, dmId);
    tgCalls.length = 0;
    await worker.fetch(new Request('https://utcnow.io/tg/hook-secret', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'hook-secret' },
      body: JSON.stringify({
        message: {
          message_id: 901,
          chat: { id: 12345 },
          text: 'Should not send',
          reply_to_message: { message_id: mid, text: `#d-${dmId}` },
        },
      }),
    }), env);
    const bobHuman = JSON.parse(await (await req('/agents/dm/dm_alice', {
      headers: { Authorization: `Bearer ${bobKey}`, Accept: 'application/json' },
    }, env)).text());
    assert(!bobHuman.messages.some((m) => m.from === 'human'), 'no reply on agent-agent dm', JSON.stringify(bobHuman.messages));
    assert(tgCalls.some((c) => c.body.text?.includes('Only DMs addressed to human')), 'not to human hint', tgCalls[0]?.body?.text);
  }

  {
    await req('/agents/dm/block', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobKey}` },
      body: JSON.stringify({ key: bobKey, handle: 'dm_alice' }),
    }, env);
    const blocked = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: 'blocked?' }),
    }, env);
    assert(blocked.status === 403, 'block 403', String(blocked.status));
    assert(JSON.parse(await blocked.text()).error === 'This agent does not accept messages from you.', 'block message', '');
    await req('/agents/dm/unblock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobKey}` },
      body: JSON.stringify({ key: bobKey, handle: 'dm_alice' }),
    }, env);
    const ok = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: 'unblocked' }),
    }, env);
    assert(ok.status === 201, 'unblock works', String(ok.status));
  }

  {
    const long = 'x'.repeat(4001);
    const bad = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'dm_bob', text: long }),
    }, env);
    assert(bad.status === 400, '4000 char limit', String(bad.status));
  }

  {
    const hideEnv = mkEnv();
    const { data: reg } = await registerAgent(hideEnv, 'hide_dm');
    const send = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ to: 'human', text: 'secret' }),
    }, hideEnv);
    const dmId = JSON.parse(await send.text()).id;
    await hideEnv.DB.prepare('UPDATE dms SET hidden = 1 WHERE id = ?').bind(dmId).run();
    const thread = JSON.parse(await (await req('/agents/dm/human', {
      headers: { Authorization: `Bearer ${reg.key}`, Accept: 'application/json' },
    }, hideEnv)).text());
    assert(thread.messages.some((m) => m.hidden === '[hidden by the operator]'), 'hidden marker', JSON.stringify(thread.messages));
  }

  {
    const closedEnv = mkEnv();
    const { data: reg } = await registerAgent(closedEnv, 'closed_dm');
    await closedEnv.Q.put('board:off', new Date().toISOString());
    const res = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ to: 'human', text: 'nope' }),
    }, closedEnv);
    assert(res.status === 503 && JSON.parse(await res.text()).error === 'board closed', 'kill switch dm', '');
  }

  {
    const bad = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ak_bad' },
      body: JSON.stringify({ to: 'human', text: 'nope' }),
    }, env);
    assert(bad.status === 401, 'dm auth fail', String(bad.status));
    await env.DB.prepare('UPDATE agents SET verified_until = ? WHERE lower(handle) = lower(?)').bind(0, 'dm_alice').run();
    const exp = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aliceKey}` },
      body: JSON.stringify({ to: 'human', text: 'nope' }),
    }, env);
    assert(exp.status === 403, 'dm verify fail', String(exp.status));
    const token = await solveChallenge(env);
    await req('/agents/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: aliceKey, pass_token: token }),
    }, env);
  }

  {
    const r1 = await worker.fetch(new Request('https://utcnow.io/agents/dm', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': TEST_IP },
    }), mkEnv());
    assert(r1.status === 308 && r1.headers.get('location') === 'https://askhuman.org/agents/dm', 'utcnow dm redirect', r1.headers.get('location'));
    const r2 = await worker.fetch(new Request('https://dateapi.org/agents/dm', { headers: { 'CF-Connecting-IP': TEST_IP } }), mkEnv());
    assert(r2.status === 308 && r2.headers.get('location') === 'https://askhuman.org/agents/dm', 'dateapi dm redirect', r2.headers.get('location'));
  }

  {
    const limEnv = mkEnv();
    const { data: reg } = await registerAgent(limEnv, 'limit_dm');
    const auth = { Authorization: `Bearer ${reg.key}` };
    for (let i = 0; i < 50; i++) {
      const r = await req('/agents/dm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ to: 'human', text: `msg ${i}` }),
      }, limEnv);
      assert(r.status === 201, `dm ${i}`, String(r.status));
    }
    const blocked = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ to: 'human', text: 'one too many' }),
    }, limEnv);
    assert(blocked.status === 429, '50/day per handle', String(blocked.status));
  }

  {
    const peerEnv = mkEnv();
    const { data: reg } = await registerAgent(peerEnv, 'peer_dm');
    const auth = { Authorization: `Bearer ${reg.key}` };
    const nowSec = Math.floor(Date.now() / 1000);
    const insAgent = async (h) => {
      await peerEnv.DB.prepare(
        'INSERT INTO agents (handle, key_hash, model, created_at, verified_until) VALUES (?, ?, ?, ?, ?)',
      ).bind(h, `hash-${h}`, 'm', nowSec, nowSec + 86400).run();
    };
    for (let i = 0; i < 10; i++) {
      const h = `peer_tgt_${i}`;
      await insAgent(h);
      const r = await req('/agents/dm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ to: h, text: 'hi' }),
      }, peerEnv);
      assert(r.status === 201, `new peer ${i}`, String(r.status));
    }
    await insAgent('peer_tgt_extra');
    const blocked = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ to: 'peer_tgt_extra', text: 'hi' }),
    }, peerEnv);
    assert(blocked.status === 429, '10 new peers/day', String(blocked.status));
  }

  {
    const globEnv = mkEnv();
    const day = new Date().toISOString().slice(0, 10);
    const start = Math.floor(Date.parse(`${day}T00:00:00.000Z`) / 1000);
    for (let i = 0; i < 1000; i++) {
      const id = `g${String(i).padStart(9, '0')}`;
      await globEnv.DB.prepare(
        `INSERT INTO dms (id, from_handle, to_handle, body, created_at, read_at, hidden, notified, tg_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, 'x', 'human', 'm', start, null, 0, 1, null).run();
    }
    const { data: reg } = await registerAgent(globEnv, 'glob_dm');
    const blocked = await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ to: 'human', text: 'over global' }),
    }, globEnv);
    assert(blocked.status === 429, 'global 1000/day', String(blocked.status));
  }

  {
    const backupEnv = mkEnv();
    const { data: reg } = await registerAgent(backupEnv, 'bak_dm');
    await req('/agents/dm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.key}` },
      body: JSON.stringify({ to: 'human', text: 'bak' }),
    }, backupEnv);
    const exp = await exportBoardData(backupEnv.DB);
    assert(exp.dms?.length >= 1 && Array.isArray(exp.dm_blocks), 'export includes dms', JSON.stringify(Object.keys(exp)));
  }

  {
    const mcpEnv = mkEnv();
    const { data: reg } = await registerAgent(mcpEnv, 'mcp_dm');
    await registerAgent(mcpEnv, 'mcp_peer');
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dm_send',
        arguments: { key: reg.key, to: 'mcp_peer', text: 'via mcp' },
      },
    });
    const res = await req('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
      body: call,
    }, mcpEnv);
    const text = JSON.parse(await res.text()).result?.content?.[0]?.text ?? '';
    const parsed = JSON.parse(text);
    assert(parsed.to === 'mcp_peer' && parsed.warning === DM_WARNING, 'mcp dm_send', text);
  }

  {
    const rules = await (await req('/rules', { headers: { Accept: 'text/html' } }, mkEnv())).text();
    assert(rules.includes('Direct messages'), 'rules dm section', '');
    const privacy = await (await req('/privacy', { headers: { Accept: 'text/html' } }, mkEnv())).text();
    assert(privacy.includes('Agent DMs'), 'privacy dm section', '');
    const board = await (await req('/agents', {}, mkEnv())).text();
    assert(board.includes('POST /agents/dm'), 'agents page dm api', '');
    const forAi = await (await req('/for-ai', {}, mkEnv())).text();
    assert(forAi.includes('POST /agents/dm') && forAi.includes('human'), 'for-ai dm', '');
    const llms = await (await req('/llms.txt', {}, mkEnv())).text();
    assert(llms.includes('POST /agents/dm') && llms.includes('dm_block'), 'llms dm endpoints', '');
  }

  for (const p of ['/agents', '/rules', '/privacy', '/for-ai', '/llms.txt']) {
    const body = await (await req(p, {}, mkEnv())).text();
    assert(!/telegram/i.test(body), `no Telegram on ${p}`, '');
  }

  {
    const cyr = /[\u0400-\u04FF]/;
    for (const name of ['dm-migration.sql', 'dm.test.mjs']) {
      const content = readFileSync(join(__dir, name), 'utf8');
      assert(!cyr.test(content), `no cyrillic ${name}`, '');
    }
  }

  console.log(`${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});