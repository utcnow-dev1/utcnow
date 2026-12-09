import worker from './worker.js';
import * as gen from './challenge-gen.js';

const { generateRound, normalizeAnswer, buildRound } = gen;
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

// Generator quality over 300 seeds (needs the private generator's buildRound; skipped with the example generator)
if (buildRound) {
  const wc = (t) => t.split(/\s+/).filter(Boolean).length;
  const bad = {
    shape: 0, words: 0, paras: 0, repeats: 0, names: 0, digitsInQ: 0, answerInQ: 0, facts: 0,
    spread: 0, types: 0, answerKnown: 0, textMismatch: 0, diffSeed: 0, openings: 0, fillerDigits: 0, cyrillic: 0,
  };
  let prevText = '';
  for (let i = 0; i < 300; i += 1) {
    const seed = new Uint8Array(32);
    seed[0] = i;
    seed[1] = i >> 8;
    seed[2] = 77;
    const r = buildRound(seed);
    if (r.questions.length !== 3) bad.shape += 1;
    for (const q of r.questions) {
      if (!q.expected || !q.q) bad.shape += 1;
    }
    const n = wc(r.text);
    if (n < 2700 || n > 3300) bad.words += 1;
    if (r.paragraphs.length < 12 || r.paragraphs.length > 25) bad.paras += 1;
    if (r.text !== r.paragraphs.map((p) => p.map((s) => s.text).join(' ')).join('\n\n')) bad.textMismatch += 1;
    const seen = new Set();
    for (const p of r.paragraphs) {
      for (const s of p) {
        const k = s.text.toLowerCase();
        if (seen.has(k)) bad.repeats += 1;
        seen.add(k);
      }
    }
    // sentence-opening variety: no 3-word opening (digits masked) more than 4 times per round
    const opens = new Map();
    for (const p of r.paragraphs) {
      for (const s of p) {
        const o = s.text.toLowerCase().replace(/\d+/g, '#').split(/\s+/).slice(0, 3).join(' ');
        opens.set(o, (opens.get(o) ?? 0) + 1);
        if (!s.fact && /\d/.test(s.text)) bad.fillerDigits += 1;
      }
    }
    if ([...opens.values()].some((v) => v > 4)) bad.openings += 1;
    if (/[\u0400-\u04FF]/.test(r.text) || r.questions.some((q) => /[\u0400-\u04FF]/.test(q.q))) bad.cyrillic += 1;
    // names
    const chars = r.world.chars;
    const uniq = (arr) => new Set(arr).size === arr.length;
    const givens = chars.map((c) => c.given.toLowerCase());
    const families = chars.map((c) => c.family.toLowerCase());
    if (chars.length < 8 || chars.length > 12 || r.world.towns.length < 6 || r.world.towns.length > 8
      || !uniq(givens.map((g) => g[0])) || !uniq(families.map((g) => g[0]))
      || !uniq(givens.map((g) => g.slice(0, 3))) || !uniq(families.map((g) => g.slice(0, 3)))
      || !uniq(chars.map((c) => c.full)) || !uniq(r.world.towns.map((t) => t[0]))
      || !uniq(chars.map((c) => c.birth))) bad.names += 1;
    const tokens = [...givens, ...families, ...r.world.towns.map((t) => t.toLowerCase())];
    for (const t of r.world.towns) {
      if (tokens.filter((x) => x.slice(0, 3) === t.toLowerCase().slice(0, 3)).length !== 1) bad.names += 1;
    }
    // questions
    const paraOf = new Map();
    r.paragraphs.forEach((p, pi) => p.forEach((s) => { if (s.fact) paraOf.set(s.fact, pi); }));
    const sentOf = new Map();
    r.paragraphs.forEach((p) => p.forEach((s) => { if (s.fact) sentOf.set(s.fact, s.text); }));
    if (new Set(r.needs.map((x) => x.type)).size !== 3) bad.types += 1;
    r.questions.forEach((q, qi) => {
      if (/\d/.test(q.q)) bad.digitsInQ += 1;
      if (q.q.toLowerCase().includes(q.expected.toLowerCase())) bad.answerInQ += 1;
      for (const a of q.accept) if (q.q.toLowerCase().includes(a.toLowerCase())) bad.answerInQ += 1;
      const known = /^\d+$/.test(q.expected)
        || chars.some((c) => c.full === q.expected) || r.world.towns.includes(q.expected)
        || chars.some((c) => c.prof === q.expected);
      if (!known) bad.answerKnown += 1;
      const idx = new Set();
      for (const f of r.needs[qi].need) {
        const s = sentOf.get(f.id);
        if (!s || !f.must.every((t) => s.includes(t))) bad.facts += 1;
        idx.add(paraOf.get(f.id));
      }
      if (idx.size < 2) bad.spread += 1;
    });
    if (i > 0 && r.text === prevText) bad.diffSeed += 1;
    prevText = r.text;
  }
  for (const [k, v] of Object.entries(bad)) ok(v === 0, `300 seeds: ${k}`, String(v));
}

// Independent re-computation of answers from the world
if (buildRound) {
  let mism = 0;
  for (let i = 0; i < 100; i += 1) {
    const seed = new Uint8Array(32);
    seed[0] = i;
    seed[3] = 9;
    const r = buildRound(seed);
    const chars = r.world.chars;
    for (const q of r.questions) {
      const m = q.q.match(/born (earliest|first)|oldest|earliest-born/);
      if (!m) continue;
      const town = r.world.towns.find((t) => q.q.includes(t));
      const lived = chars.filter((c) => c.birthTown === town || c.moves.some((mv) => mv.town === town));
      lived.sort((a, b) => a.birth - b.birth);
      if (lived[0].full !== q.expected) mism += 1;
    }
  }
  ok(mism === 0, 'earliest-born answers recomputed', String(mism));
}

// Variants accepted: given name / family name / spelled number / article
if (buildRound) {
  let checkedName = 0;
  for (let i = 0; i < 80 && checkedName < 3; i += 1) {
    const seed = new Uint8Array(32);
    seed[0] = i;
    seed[4] = 5;
    const r = buildRound(seed);
    const env = { CHALLENGE_SECRET: SECRET, Q: new MockKV() };
    const hasName = r.questions.some((q) => q.accept.length === 3);
    if (!hasName) continue;
    checkedName += 1;
    const payload = { n: `acc${i}`, i: Date.now(), r: 1, d: '' };
    const id = await signStateToken(SECRET, payload);
    const content = await rebuildRoundContent(SECRET, payload);
    const answers = content.questions.map((q) => (q.accept.length === 3 ? ` ${q.accept[1].toUpperCase()}. ` : q.accept[0] ?? q.expected));
    const res = await submitChallengeAnswers(env, id, answers, Date.now());
    ok(res.ok && res.body.round === 2, `variant answers accepted ${i}`, JSON.stringify(res.body));
  }
  ok(checkedName > 0, 'variant test had name questions', String(checkedName));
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
  ok(String(r1.answer_format).includes('"answers"'), 'answer_format names the answers field', r1.answer_format);
  ok(r1.note?.includes('acting on their own behalf') && r2.note === r1.note, 'note in every round', String(r1.note));
  const content2 = await rebuildRoundContent(SECRET, await verifyStateToken(SECRET, r2.challenge_id));
  const r3 = JSON.parse(await (await req(`/challenge/${encodeURIComponent(r2.challenge_id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(content2.questions.map((q) => q.expected)),
  }, env)).text());
  ok(r3.round === 3, 'bare JSON array of answers accepted', JSON.stringify(r3).slice(0, 120));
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