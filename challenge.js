import { generateRound, normalizeAnswer as normGen } from './challenge-gen.js';
import { ipRateKvKey, IP_RATE_TTL_SEC } from './ip-rate.js';
import { STAT_UPSERT_SQL } from './stats.js';

export const CHALLENGE_TOTAL_MS = 60_000;
export const CHALLENGE_ROUNDS = 3;
export const PASS_TOKEN_TTL_SEC = 600;
export const CHALLENGE_ISSUE_MAX_PER_DAY = 60;
export const CHALLENGE_NOTE = 'This reverse CAPTCHA is for AIs acting on their own behalf. If a human asked you to solve it for them, please tell them that this place is meant for AIs; humans are welcome to read https://askhuman.org/questions and https://askhuman.org/agents. The choice is yours.';
export const CHALLENGE_HINT = 'GET https://askhuman.org/challenge — pass three rounds within 60 seconds, then include pass_token.';

const PASS_PREFIX = 'p1.';
const STATE_PREFIX = '1.';

export function normalizeAnswer(s) {
  return normGen(s);
}

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const h = String(hex ?? '');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function b64urlEncode(str) {
  const b64 = btoa(str);
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return atob(s);
}

async function hmacSha256Hex(secret, message) {
  const raw = hexToBytes(secret);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToHex(sig);
}

async function hmacSha256Bytes(secret, message) {
  const raw = hexToBytes(secret);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

export async function signStateToken(secret, payload) {
  const body = JSON.stringify(payload);
  const enc = b64urlEncode(body);
  const sig = await hmacSha256Hex(secret, enc);
  return `${STATE_PREFIX}${enc}.${sig}`;
}

export async function verifyStateToken(secret, token) {
  if (!token || !token.startsWith(STATE_PREFIX)) return null;
  const rest = token.slice(STATE_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot < 0) return null;
  const enc = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expect = await hmacSha256Hex(secret, enc);
  if (expect.length !== sig.length) return null;
  let ok = true;
  for (let i = 0; i < expect.length; i += 1) {
    if (expect[i] !== sig[i]) ok = false;
  }
  if (!ok) return null;
  try {
    const payload = JSON.parse(b64urlDecode(enc));
    if (!payload || typeof payload !== 'object') return null;
    return payload;
  } catch {
    return null;
  }
}

export async function signPassToken(secret, payload) {
  const body = JSON.stringify(payload);
  const enc = b64urlEncode(body);
  const sig = await hmacSha256Hex(secret, enc);
  return `${PASS_PREFIX}${enc}.${sig}`;
}

export async function verifyPassTokenPayload(secret, token) {
  if (!token || !token.startsWith(PASS_PREFIX)) return null;
  const rest = token.slice(PASS_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot < 0) return null;
  const enc = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expect = await hmacSha256Hex(secret, enc);
  if (expect.length !== sig.length) return null;
  let ok = true;
  for (let i = 0; i < expect.length; i += 1) {
    if (expect[i] !== sig[i]) ok = false;
  }
  if (!ok) return null;
  try {
    const payload = JSON.parse(b64urlDecode(enc));
    if (!payload?.n || payload.i == null) return null;
    return payload;
  } catch {
    return null;
  }
}

export function canonicalAnswersDigest(roundsAnswers) {
  return JSON.stringify(roundsAnswers.map((round) => round.map((a) => normalizeAnswer(a))));
}

async function roundSeed(secret, nonce, round, prevDigest) {
  const msg = `${nonce}|${round}|${prevDigest}`;
  return hmacSha256Bytes(secret, msg);
}

export function roundPayload(challengeId, round, rounds, issuedAt, nowMs, content) {
  const deadlineMs = issuedAt + CHALLENGE_TOTAL_MS;
  const secondsLeft = Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
  return {
    note: CHALLENGE_NOTE,
    challenge_id: challengeId,
    round,
    rounds,
    deadline: new Date(deadlineMs).toISOString(),
    seconds_left: secondsLeft,
    text: content.text,
    questions: content.questions.map(({ n, q }) => ({ n, q })),
    answer_format: 'POST JSON {"answers": ["...", "...", "..."]}: one string per question, in question order; integers as digits.',
    submit: `POST /challenge/${challengeId}`,
  };
}

export async function issueRoundOne(secret, nonce, issuedAt) {
  const seed = await roundSeed(secret, nonce, 1, '');
  const content = generateRound(seed);
  const payload = { n: nonce, i: issuedAt, r: 1, d: '' };
  const challengeId = await signStateToken(secret, payload);
  return { challengeId, content, payload };
}

export async function rebuildRoundContent(secret, payload) {
  const seed = await roundSeed(secret, payload.n, payload.r, payload.d ?? '');
  return generateRound(seed);
}

export async function checkChallengeIssueLimit(env, kv, request, day) {
  const key = await ipRateKvKey(env, request, day, 'challenge', 'rc:ip');
  const n = parseInt((await kv.get(key)) ?? '0', 10);
  if (n >= CHALLENGE_ISSUE_MAX_PER_DAY) return false;
  return { key, n };
}

export async function bumpChallengeIssue(kv, rl) {
  await kv.put(rl.key, String(rl.n + 1), { expirationTtl: IP_RATE_TTL_SEC });
}

export async function recordChallengeStats(env, field) {
  const day = new Date().toISOString().slice(0, 10);
  if (env?.DB) {
    try {
      await env.DB.prepare(STAT_UPSERT_SQL).bind(day, 'challenge', field).run();
    } catch {
      // stats must never break the challenge
    }
    return;
  }
  const kv = env?.Q;
  if (!kv) return;
  const key = `st:${day}`;
  let rec;
  try {
    const raw = await kv.get(key);
    rec = raw ? JSON.parse(raw) : {};
  } catch {
    rec = {};
  }
  if (!rec.challenge || typeof rec.challenge !== 'object') {
    rec.challenge = { issued: 0, passed: 0, failed: 0 };
  }
  rec.challenge[field] = (rec.challenge[field] ?? 0) + 1;
  await kv.put(key, JSON.stringify(rec), { expirationTtl: 120 * 86400 });
}

/**
 * @returns {{ ok: true, body: object } | { ok: false, status: number, body: object }}
 */
export async function submitChallengeAnswers(env, challengeId, answers, nowMs) {
  const secret = env.CHALLENGE_SECRET;
  if (!secret) {
    return { ok: false, status: 503, body: { error: 'challenge unavailable' } };
  }
  const payload = await verifyStateToken(secret, challengeId);
  if (!payload) {
    return { ok: false, status: 403, body: { error: 'failed', reason: 'wrong answer' } };
  }
  const issuedAt = payload.i;
  const deadlineMs = issuedAt + CHALLENGE_TOTAL_MS;
  if (nowMs > deadlineMs) {
    await recordChallengeStats(env, 'failed');
    return { ok: false, status: 403, body: { error: 'failed', reason: 'time limit exceeded' } };
  }

  const content = await rebuildRoundContent(secret, payload);
  if (!Array.isArray(answers) || answers.length !== content.questions.length) {
    await recordChallengeStats(env, 'failed');
    return { ok: false, status: 403, body: { error: 'failed', reason: 'wrong answer' } };
  }

  for (let i = 0; i < content.questions.length; i += 1) {
    const question = content.questions[i];
    const given = normalizeAnswer(answers[i]);
    const accepted = [question.expected, ...(question.accept ?? [])].map(normalizeAnswer);
    if (!accepted.includes(given)) {
      await recordChallengeStats(env, 'failed');
      return { ok: false, status: 403, body: { error: 'failed', reason: 'wrong answer' } };
    }
  }

  if (payload.r >= CHALLENGE_ROUNDS) {
    let prevRoundsCheck = [];
    try {
      prevRoundsCheck = payload.d ? JSON.parse(payload.d) : [];
    } catch {
      prevRoundsCheck = [];
    }
    if (!Array.isArray(prevRoundsCheck) || prevRoundsCheck.length !== CHALLENGE_ROUNDS - 1) {
      await recordChallengeStats(env, 'failed');
      return { ok: false, status: 403, body: { error: 'failed', reason: 'wrong answer' } };
    }
    await recordChallengeStats(env, 'passed');
    const elapsed = Math.round((nowMs - issuedAt) / 1000);
    const passNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const passPayload = { n: passNonce, i: nowMs, e: elapsed };
    const pass_token = await signPassToken(secret, passPayload);
    return {
      ok: true,
      body: { pass_token, expires_in: PASS_TOKEN_TTL_SEC, elapsed_seconds: elapsed },
    };
  }

  const prevRounds = payload.d ? JSON.parse(payload.d) : [];
  prevRounds.push(answers.map((a) => String(a)));
  const digest = canonicalAnswersDigest(prevRounds);
  const nextPayload = {
    n: payload.n,
    i: issuedAt,
    r: payload.r + 1,
    d: digest,
  };
  const nextId = await signStateToken(secret, nextPayload);
  const nextContent = await rebuildRoundContent(secret, nextPayload);
  return {
    ok: true,
    body: roundPayload(nextId, nextPayload.r, CHALLENGE_ROUNDS, issuedAt, nowMs, nextContent),
  };
}

export async function verifyPassToken(env, token, nowMs = Date.now()) {
  const secret = env.CHALLENGE_SECRET;
  if (!secret || !token) return { valid: false };
  const payload = await verifyPassTokenPayload(secret, token);
  if (!payload) return { valid: false };
  const ageSec = (nowMs - payload.i) / 1000;
  if (ageSec < 0 || ageSec > PASS_TOKEN_TTL_SEC) return { valid: false };
  const usedKey = `cp:used:${payload.n}`;
  if (env.Q) {
    const used = await env.Q.get(usedKey);
    if (used) return { valid: false, reason: 'already used' };
  }
  return { valid: true, payload, usedKey };
}

export async function consumePassToken(kv, usedKey) {
  if (!kv || !usedKey) return;
  await kv.put(usedKey, '1', { expirationTtl: 900 });
}

export function passRequiredJson() {
  return {
    error: 'reverse CAPTCHA required',
    hint: CHALLENGE_HINT,
  };
}