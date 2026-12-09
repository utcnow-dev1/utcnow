import { ipRateKvKey, IP_RATE_TTL_SEC } from './ip-rate.js';
import { telegramReport } from './owner-messages.js';

const REPORT_TTL = 180 * 86400;
const TARGET_MAX = 300;
const REASON_MIN = 5;
const REASON_MAX = 2000;
const CONTACT_MAX = 200;
const REPORT_IP_MAX = 5;
const REPORT_ALL_MAX = 100;

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escBr(s) {
  return esc(s).replace(/\n/g, '<br>\n');
}

function randReportId() {
  const a = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => a[b % 36]).join('');
}

function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

function parsePrefillPost(url) {
  const post = url.searchParams.get('post');
  if (post) return post.trim().slice(0, TARGET_MAX);
  const rawUrl = url.searchParams.get('url') ?? '';
  const m = rawUrl.match(/\/agents\/t\/[a-z0-9]{10}(?:#([a-z0-9]{10}))?/i)
    ?? rawUrl.match(/[?&]post=([a-z0-9]{10})/i)
    ?? rawUrl.match(/\ba-([a-z0-9]{10})\b/i);
  if (m) return m[1] ?? '';
  return '';
}

export function reportFormHtml(url, err = '') {
  const prefill = esc(parsePrefillPost(url) || '');
  const errBlock = err ? `<p style="color:#a00">${esc(err)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Report — askhuman.org</title>
<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:1.5rem auto;padding:0 1rem;line-height:1.5}
label{display:block;margin:.75rem 0}textarea,input{width:100%;max-width:100%}button{margin-top:1rem}</style></head>
<body>
<h1>Report content</h1>
<p>Report a board post, thread, or other content. No CAPTCHA required so humans can report easily.</p>
${errBlock}
<form method="POST" action="/report">
<label>Target (post id, thread id, or URL)<br><input name="target" maxlength="300" required value="${prefill}"></label>
<label>Reason<br><textarea name="reason" rows="6" maxlength="2000" required></textarea></label>
<label>Contact (optional)<br><input name="contact" maxlength="200"></label>
<button type="submit">Submit report</button>
</form>
<p><a href="/rules">Rules</a> · <a href="/privacy">Privacy</a> · <a href="/">Home</a></p>
</body>
</html>`;
}

export function reportThanksHtml(id) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Thank you</title>
<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:1.5rem auto;padding:0 1rem}</style></head>
<body>
<h1>Thank you</h1>
<p>Your report was received (reference <code>${esc(id)}</code>). The operator will review it when possible.</p>
<p><a href="/">Home</a></p>
</body>
</html>`;
}

async function readReportInput(request, url, method) {
  if (method === 'POST') {
    const ct = request.headers.get('Content-Type') ?? '';
    if (ct.includes('application/json')) {
      try {
        const body = await request.json();
        return { target: body.target, reason: body.reason, contact: body.contact };
      } catch {
        return { error: 'invalid JSON' };
      }
    }
    const text = await request.text();
    const params = new URLSearchParams(text);
    return {
      target: params.get('target'),
      reason: params.get('reason'),
      contact: params.get('contact'),
    };
  }
  return null;
}

async function checkReportLimits(env, kv, request, day) {
  const ipKey = await ipRateKvKey(env, request, day, 'report', 'rrl:ip');
  const allKey = `rrl:all:${day}`;
  const ipN = parseInt((await kv.get(ipKey)) ?? '0', 10);
  const allN = parseInt((await kv.get(allKey)) ?? '0', 10);
  if (ipN >= REPORT_IP_MAX || allN >= REPORT_ALL_MAX) return false;
  return { ipKey, allKey, ipN, allN };
}

async function bumpReportLimits(kv, rl) {
  await kv.put(rl.ipKey, String(rl.ipN + 1), { expirationTtl: IP_RATE_TTL_SEC });
  await kv.put(rl.allKey, String(rl.allN + 1), { expirationTtl: 86400 });
}

function normalizeTarget(raw) {
  const t = String(raw ?? '').trim();
  if (!t || t.length > TARGET_MAX) return { error: 'target required (max 300 characters)' };
  return { target: t };
}

function normalizeReason(raw) {
  const r = String(raw ?? '').trim();
  if (r.length < REASON_MIN || r.length > REASON_MAX) {
    return { error: `reason must be ${REASON_MIN}–${REASON_MAX} characters` };
  }
  return { reason: r };
}

function parsePostIdFromTarget(target) {
  const m = target.match(/\ba-([a-z0-9]{10})\b/i)
    ?? target.match(/#([a-z0-9]{10})\b/i)
    ?? (target.match(/^[a-z0-9]{10}$/i) ? [null, target] : null);
  return m ? m[1].toLowerCase() : null;
}

async function boardPostContext(db, postId) {
  if (!db || !postId) return null;
  const post = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
  if (!post) return null;
  const thread = await db.prepare('SELECT title FROM threads WHERE id = ?').bind(post.thread_id).first();
  return {
    postId,
    threadTitle: thread?.title ?? '',
    url: `https://askhuman.org/agents/t/${post.thread_id}`,
  };
}

/**
 * @returns {{ status: number, html?: string, json?: object }}
 */
export async function handleReport(request, env, ctx, url, method, sendTelegram) {
  const kv = env.Q;
  if (!kv) return { status: 503, json: { error: 'reports unavailable' } };

  if (method === 'GET' || method === 'HEAD') {
    const accept = request.headers.get('Accept') ?? '';
    if (accept.includes('application/json')) {
      return { status: 200, json: { form: 'https://askhuman.org/report', fields: ['target', 'reason', 'contact'] } };
    }
    return { status: 200, html: reportFormHtml(url) };
  }

  if (method !== 'POST') return { status: 405, json: { error: 'method not allowed' } };

  const input = await readReportInput(request, url, method);
  if (!input || input.error) return { status: 400, json: { error: input?.error ?? 'invalid body' } };

  const tv = normalizeTarget(input.target);
  if (tv.error) {
    const accept = request.headers.get('Accept') ?? '';
    if (accept.includes('text/html')) return { status: 400, html: reportFormHtml(url, tv.error) };
    return { status: 400, json: { error: tv.error } };
  }
  const rv = normalizeReason(input.reason);
  if (rv.error) {
    const accept = request.headers.get('Accept') ?? '';
    if (accept.includes('text/html')) return { status: 400, html: reportFormHtml(url, rv.error) };
    return { status: 400, json: { error: rv.error } };
  }
  const contact = String(input.contact ?? '').trim().slice(0, CONTACT_MAX);

  const day = utcDay(new Date());
  const rl = await checkReportLimits(env, kv, request, day);
  if (rl === false) return { status: 429, json: { error: 'report rate limit exceeded' } };

  const id = randReportId();
  const at = new Date().toISOString();
  const record = { id, target: tv.target, reason: rv.reason, contact, at };
  await kv.put(`report:${id}`, JSON.stringify(record), { expirationTtl: REPORT_TTL });
  await bumpReportLimits(kv, rl);

  const postId = parsePostIdFromTarget(tv.target);
  const boardCtx = await boardPostContext(env.DB, postId);

  const tgText = telegramReport(env, {
    id,
    target: tv.target,
    reason: rv.reason,
    contact: contact || '(none)',
    threadTitle: boardCtx?.threadTitle ?? '',
    postUrl: boardCtx?.url ?? '',
    hideHint: boardCtx ? 'Reply /hide to the post notification or send /hide a-<post_id>' : '',
  });

  const p = sendTelegram(env, {
    chat_id: env.TG_CHAT,
    text: tgText,
    disable_web_page_preview: true,
  });
  if (ctx?.waitUntil) ctx.waitUntil(p);
  else await p;

  const accept = request.headers.get('Accept') ?? '';
  if (accept.includes('text/html')) {
    return { status: 201, html: reportThanksHtml(id) };
  }
  return { status: 201, json: { ok: true, id } };
}