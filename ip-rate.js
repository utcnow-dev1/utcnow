/** KV TTL for IP-derived rate-limit keys (48 hours). */
export const IP_RATE_TTL_SEC = 172800;

function hexToBytes(hex) {
  const h = String(hex ?? '');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret, message) {
  const raw = hexToBytes(secret);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return bytesToHex(sig);
}

/**
 * HMAC-SHA256 of `${ip}|${utcDay}|${purpose}`, truncated hex (32 chars).
 * @param {object} env needs CHALLENGE_SECRET (64 hex chars)
 */
export async function ipRateKeyHash(env, ip, day, purpose) {
  const secret = env?.CHALLENGE_SECRET;
  if (!secret) {
    throw new Error('CHALLENGE_SECRET required for IP rate keys');
  }
  const msg = `${ip}|${day}|${purpose}`;
  const full = await hmacSha256Hex(secret, msg);
  return full.slice(0, 32);
}

/**
 * @param {Request} request
 * @param {string} day UTC YYYY-MM-DD
 * @param {string} purpose e.g. challenge, ask, boardreg, report
 * @param {string} prefix KV prefix without trailing colon, e.g. rc:ip
 */
export async function ipRateKvKey(env, request, day, purpose, prefix) {
  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  const hash = await ipRateKeyHash(env, ip, day, purpose);
  return `${prefix}:${hash}`;
}