import worker from './worker.js';
import { generateRound, normalizeAnswer } from './challenge-gen.js';
import {
  CHALLENGE_TOTAL_MS,
  canonicalAnswersDigest,
  consumePassToken,
  issueRoundOne,
  rebuildRoundContent,
  signPassToken,
  signStateToken,
  submitChallengeAnswers,
  verifyPassToken,
  verifyStateToken,
} from './challenge.js';

let pass = 0;
let fail = 0;
const ok = (c, name, info = '') => {
  if (c) pass += 1;
  else {
    fail += 1;
    console.log('FAIL', name, info);
  }
};

const SECRET = '0123456789abcdef'.repeat(4);
const TEST_IP = '203.0.113.44';

class MockKV {
  constructor() {
    this.store = new Map();
  }

  async get(key) {
    return this.store.get(key) ?? null;
  }

  async put(key, value, _opts) {
    this.store.set(key, value);
  }

  async list({ prefix }) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

async function req(path, opts = {}, env) {
  return worker.fetch(
    new Request(`https://askhuman.org${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'CF-Connecting-IP': TEST_IP, ...(opts.headers ?? {}) },
      body: opts.body,
    }),
    env,
    {},
  );
}

async function fullSolve(env) {
  const r1 = JSON.parse(await (await req('/challenge', { headers: { Accept: 'application/json' } }, env)).text());
  let cur = r1;
  for (let i = 0; i < 4; i += 1) {
    if (cur.pass_token) return cur;
    const payload = await verifyStateToken(SECRET, cur.challenge_id);
    const content = await rebuildRoundContent(SECRET, payload);
    const answers = content.questions.map((q) => q.expected);
    cur = JSON.parse(await (await req(`/challenge/${encodeURIComponent(cur.challenge_id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ answers }),
    }, env)).text());
  }
  throw new Error('solve failed');
}

// Generator determinism
{
  const seed = new Uint8Array(32).fill(7);
  const a = generateRound(seed);
  const b = generateRound(seed);
  ok(a.text === b.text && JSON.stringify(a.questions) === JSON.stringify(b.questions), 'generator determinism', '');
}

// Unambiguity over 200 seeds
{
  let bad = 0;
  for (let i = 0; i < 200; i += 1) {
    const seed = new Uint8Array(32);
    seed[0] = i;
    seed[1] = i >> 8;
    const round = generateRound(seed);
    if (round.questions.length !== 3) bad += 1;
    for (const q of round.questions) {
      if (!q.expected || !q.q) bad += 1;
    }
  }
  ok(bad === 0, '200 seeds shape', String(bad));
}

ok(normalizeAnswer(' 42 ') === '42', 'normalize number', '');
ok(normalizeAnswer('Mira.') === 'mira', 'normalize name', '');

{
  const token = await signStateToken(SECRET, { n: 'abc', i: 1, r: 1, d: '' });
  const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
  ok((await verifyStateToken(SECRET, token))?.r === 1, 'state verify ok', '');
  ok((await verifyStateToken(SECRET, tampered)) === null, 'state tamper', '');
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const issued = await issueRoundOne(SECRET, 'nonce1', Date.now());
  const content = await rebuildRoundContent(SECRET, { n: 'nonce1', i: Date.now(), r: 1, d: '' });
  const answers = content.questions.map((q) => q.expected);
  const wrong = await submitChallengeAnswers(env, issued.challengeId, ['x', 'y', 'z'], Date.now());
  ok(!wrong.ok && wrong.status === 403, 'wrong answers 403', JSON.stringify(wrong.body));
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const issuedAt = 1_000_000;
  const issued = await issueRoundOne(SECRET, 'nonce-deadline', issuedAt);
  const content = await rebuildRoundContent(SECRET, { n: 'nonce-deadline', i: issuedAt, r: 1, d: '' });
  const answers = content.questions.map((q) => q.expected);
  const late = await submitChallengeAnswers(env, issued.challengeId, answers, issuedAt + CHALLENGE_TOTAL_MS + 1);
  ok(!late.ok && late.body.reason === 'time limit exceeded', 'deadline enforced', JSON.stringify(late.body));
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const solved = await fullSolve(env);
  ok(solved.pass_token, 'full solve pass_token', '');
  const v1 = await verifyPassToken(env, solved.pass_token);
  ok(v1.valid, 'pass token valid', '');
  await consumePassToken(env.Q, v1.usedKey);
  const v2 = await verifyPassToken(env, solved.pass_token);
  ok(!v2.valid, 'single-use pass token', '');
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const solved = await fullSolve(env);
  const token = solved.pass_token;
  const res = await req('/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ question: 'no', pass_token: token }),
  }, { ...env, TG_TOKEN: 't', TG_CHAT: '1' });
  ok(res.status === 400, 'token not consumed on validation fail', String(res.status));
  ok(await verifyPassToken(env, token).then((x) => x.valid), 'token still valid after 400', '');
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const ip = '198.51.100.77';
  for (let i = 0; i < 60; i += 1) {
    const r = await worker.fetch(new Request('https://askhuman.org/challenge', {
      headers: { Accept: 'application/json', 'CF-Connecting-IP': ip },
    }), env, {});
    ok(r.status === 200, `issue ${i}`, String(r.status));
  }
  const blocked = await worker.fetch(new Request('https://askhuman.org/challenge', {
    headers: { Accept: 'application/json', 'CF-Connecting-IP': ip },
  }), env, {});
  ok(blocked.status === 429, 'challenge issuance rate limit', String(blocked.status));
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const r1 = JSON.parse(await (await req('/challenge', { headers: { Accept: 'application/json' } }, env)).text());
  const content = await rebuildRoundContent(SECRET, await verifyStateToken(SECRET, r1.challenge_id));
  const answers = content.questions.map((q) => q.expected);
  const r2 = JSON.parse(await (await req(`/challenge/${encodeURIComponent(r1.challenge_id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers }),
  }, env)).text());
  ok(r2.round === 2, 'round chaining to 2', String(r2.round));
  const forged = await signStateToken(SECRET, { n: 'skip-test', i: Date.now(), r: 3, d: '' });
  const skip = await submitChallengeAnswers(env, forged, ['1', '2', '3'], Date.now());
  ok(!skip.ok, 'cannot skip to round 3 with empty digest', JSON.stringify(skip.body));
}

{
  const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
  const res = await worker.fetch(new Request('https://askhuman.org/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': TEST_IP },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_challenge', arguments: {} },
    }),
  }), env, {});
  const text = JSON.parse(await res.text()).result.content[0].text;
  const data = JSON.parse(text);
  ok(data.round === 1 && data.text && data.questions?.length === 3, 'mcp get_challenge', JSON.stringify(data).slice(0, 120));
}

console.log(`--- challenge: ${pass} passed, ${fail} failed ---`);
process.exit(fail ? 1 : 0);