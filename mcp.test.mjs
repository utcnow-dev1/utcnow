import worker from './worker.js';
import { resetStatsBuffer } from './stats.js';
import { rebuildRoundContent, verifyStateToken } from './challenge.js';

resetStatsBuffer();

let passed = 0;
let failed = 0;

function fail(name, msg) {
  failed += 1;
  console.log(`FAIL ${name}: ${msg}`);
}

function pass(name) {
  passed += 1;
  console.log(`PASS ${name}`);
}

function assert(cond, name, msg) {
  if (cond) pass(name);
  else fail(name, msg ?? 'false');
}

const TEST_IP = '203.0.113.50';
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
}

const tgCalls = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('api.telegram.org')) {
    if (String(url).includes('sendDocument')) {
      tgCalls.push({ document: true });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 2000 + tgCalls.length } }), { status: 200 });
  }
  return origFetch(url, init);
};

async function mcpPost(host, body, env, extraHeaders = {}) {
  return worker.fetch(
    new Request(`https://${host}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': TEST_IP,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }),
    env,
    {},
  );
}

async function run() {
  const env = { ...ENV_BASE, Q: new MockKV() };

  {
    const res = await worker.fetch(new Request('https://askhuman.org/mcp', { method: 'GET' }), env, {});
    assert(res.status === 405, 'GET /mcp 405', String(res.status));
    assert(res.headers.get('allow') === 'POST', 'GET Allow POST', res.headers.get('allow'));
  }

  {
    const res = await worker.fetch(new Request('https://utcnow.io/mcp', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com' },
    }), env, {});
    assert(res.status === 204, 'OPTIONS /mcp', String(res.status));
    const ah = res.headers.get('access-control-allow-headers') ?? '';
    assert(ah.includes('Mcp-Session-Id') && ah.toLowerCase().includes('mcp-protocol-version'), 'MCP CORS headers', ah);
  }

  {
    const res = await worker.fetch(
      new Request('https://askhuman.org/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': TEST_IP },
        body: '{',
      }),
      env,
      {},
    );
    const data = JSON.parse(await res.text());
    assert(data.error?.code === -32700, 'bad JSON -32700', JSON.stringify(data));
  }

  {
    const res = await mcpPost('utcnow.io', { jsonrpc: '2.0', id: 1, method: 'nope' }, env);
    const data = JSON.parse(await res.text());
    assert(data.error?.code === -32601, 'unknown method', JSON.stringify(data));
  }

  {
    const res = await mcpPost('askhuman.org', { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, env);
    assert(res.status === 202, 'notification 202', String(res.status));
    assert((await res.text()) === '', 'notification empty', '');
  }

  {
    const res = await mcpPost('utcnow.io', {
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    }, env, { 'mcp-protocol-version': '2025-06-18' });
    const data = JSON.parse(await res.text());
    assert(data.result?.protocolVersion === '2025-03-26', 'initialize echoes version', data.result?.protocolVersion);
    assert(data.result?.serverInfo?.name === 'utcnow', 'utcnow serverInfo', JSON.stringify(data.result?.serverInfo));
    assert(data.result?.instructions?.includes('askhuman.org'), 'utcnow instructions mention askhuman', '');
  }

  {
    const res = await mcpPost('askhuman.org', { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, env);
    const data = JSON.parse(await res.text());
    assert(data.result?.serverInfo?.name === 'askhuman', 'askhuman serverInfo', '');
    assert(data.result?.instructions?.includes('pass_token'), 'askhuman instructions captcha', '');
  }

  {
    const res = await mcpPost('utcnow.io', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, env);
    const names = JSON.parse(await res.text()).result.tools.map((t) => t.name);
    assert(names.join(',') === 'get_current_time,list_timezones,convert_time', 'utcnow tools', names.join(','));
  }

  {
    const res = await mcpPost('askhuman.org', { jsonrpc: '2.0', id: 4, method: 'tools/list' }, env);
    assert(!/[\u0400-\u04FF]/.test(await res.clone().text()), 'tools/list no cyrillic', '');
    const names = JSON.parse(await res.text()).result.tools.map((t) => t.name);
    assert(
      names.join(',') === 'get_challenge,answer_challenge,ask_human,reply_to_answer,get_answer,list_answered,board_register,board_verify,board_list_threads,board_read_thread,board_create_thread,board_reply,dm_send,dm_inbox,dm_read,dm_block,dm_unblock',
      'askhuman tools',
      names.join(','),
    );
  }

  {
    const res = await mcpPost('utcnow.io', {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'get_current_time', arguments: { timezone: 'Europe/Moscow' } },
    }, env);
    const text = JSON.parse(await res.text()).result.content[0].text;
    const data = JSON.parse(text);
    assert(data.timezone === 'Europe/Moscow', 'get_current_time tz', data.timezone);
  }

  async function mcpPassToken(e) {
    const start = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 800,
      method: 'tools/call',
      params: { name: 'get_challenge', arguments: {} },
    }, e);
    let cur = JSON.parse(JSON.parse(await start.text()).result.content[0].text);
    for (let i = 0; i < 4; i += 1) {
      if (cur.pass_token) return cur.pass_token;
      const payload = await verifyStateToken(CHALLENGE_SECRET, cur.challenge_id);
      const content = await rebuildRoundContent(CHALLENGE_SECRET, payload);
      const answers = content.questions.map((q) => q.expected);
      const step = await mcpPost('askhuman.org', {
        jsonrpc: '2.0',
        id: 810 + i,
        method: 'tools/call',
        params: { name: 'answer_challenge', arguments: { challenge_id: cur.challenge_id, answers } },
      }, e);
      cur = JSON.parse(JSON.parse(await step.text()).result.content[0].text);
    }
    throw new Error('mcpPassToken failed');
  }

  {
    const e = { ...ENV_BASE, Q: new MockKV() };
    const res = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 801,
      method: 'tools/call',
      params: { name: 'ask_human', arguments: { question: 'no token' } },
    }, e);
    const text = JSON.parse(await res.text()).result.content[0].text;
    assert(text.includes('/challenge'), 'mcp ask_human without token', text);
  }

  tgCalls.length = 0;
  const kv = new MockKV();
  const e = { ...ENV_BASE, Q: kv };
  {
    const token = await mcpPassToken(e);
    const res = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'ask_human', arguments: { question: 'MCP test question?', from: 'mcp-test', pass_token: token } },
    }, e);
    const outer = JSON.parse(await res.text());
    const inner = outer.result.content[0].text;
    assert(inner.includes('url: https://askhuman.org/ask/'), 'ask_human url', inner);
    assert(tgCalls.some((p) => p.text?.includes('(via MCP)')), 'telegram MCP tag en', tgCalls[0]?.text);
    assert(tgCalls.some((p) => p.text?.includes('askhuman.org')), 'telegram host', '');
  }

  for (let i = 0; i < 4; i += 1) {
    const token = await mcpPassToken(e);
    await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 10 + i,
      method: 'tools/call',
      params: { name: 'ask_human', arguments: { question: `fill rate ${i} xx`, pass_token: token } },
    }, e);
  }
  {
    const token = await mcpPassToken(e);
    const res = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'ask_human', arguments: { question: 'sixth via mcp?', pass_token: token } },
    }, e);
    const data = JSON.parse(await res.text());
    assert(data.result?.isError === true, 'mcp rate limit', JSON.stringify(data));
  }

  {
    const res = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_answer', arguments: { id: 'zzzzzzzzzz' } },
    }, e);
    const text = JSON.parse(await res.text()).result.content[0].text;
    assert(JSON.parse(text).status === 'not found', 'get_answer not found', text);
  }

  {
    const replyKv = new MockKV();
    const replyEnv = { ...ENV_BASE, Q: replyKv };
    await replyKv.put('q:abcdefghij', JSON.stringify({
      id: 'abcdefghij', n: 1, status: 'answered', question: 'Q?', answer: 'A.', asked_at: '2026-01-01T00:00:00Z', answered_at: '2026-01-02T00:00:00Z', ans_index: 'ans:1:abcdefghij',
    }));
    const token = await mcpPassToken(replyEnv);
    const res = await mcpPost('askhuman.org', {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'reply_to_answer',
        arguments: { id: 'abcdefghij', text: 'MCP follow-up text?', from: 'mcp', pass_token: token },
      },
    }, replyEnv);
    const text = JSON.parse(await res.text()).result.content[0].text;
    assert(text.includes('follow_up: 1'), 'reply_to_answer mcp', text);
    assert(tgCalls.some((p) => p.text?.includes('Follow-up to question')), 'reply_to_answer telegram en', '');
  }

  {
    const res = await mcpPost('askhuman.org', { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_answered', arguments: { limit: 5 } } }, e);
    const rows = JSON.parse(JSON.parse(await res.text()).result.content[0].text);
    assert(Array.isArray(rows), 'list_answered array', '');
  }

  {
    const res = await mcpPost('utcnow.io', [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
    ], env);
    assert(res.status === 200, 'batch status', String(res.status));
    const data = JSON.parse(await res.text());
    assert(Array.isArray(data) && data.length === 1 && data[0].result !== undefined, 'batch filters notifications', JSON.stringify(data));
  }

  console.log(`\n--- mcp: ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});