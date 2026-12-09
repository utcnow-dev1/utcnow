/**
 * EXAMPLE challenge generator — copy to challenge-gen.js for local dev/tests.
 * Production generator is private to prevent trivial solvers.
 */

function bytesToUint32s(bytes) {
  const u = new Uint8Array(bytes.length >= 16 ? bytes : [...bytes, ...new Array(16 - bytes.length).fill(0)]);
  return [
    u[0] | (u[1] << 8) | (u[2] << 16) | (u[3] << 24),
    u[4] | (u[5] << 8) | (u[6] << 16) | (u[7] << 24),
    u[8] | (u[9] << 8) | (u[10] << 16) | (u[11] << 24),
    u[12] | (u[13] << 8) | (u[14] << 16) | (u[15] << 24),
  ];
}

function sfc32(a, b, c, d) {
  return () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = ((c << 21) | (c >>> 11));
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

function rngFromSeed(seedBytes) {
  const [a, b, c, d] = bytesToUint32s(seedBytes);
  return sfc32(a, b, c, d);
}

export function normalizeAnswer(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  s = s.replace(/[.,;:!?'"]/g, '');
  if (/^\d+$/.test(s.replace(/\s/g, ''))) {
    s = s.replace(/\s/g, '');
  }
  return s;
}

/**
 * @param {Uint8Array|ArrayBuffer} seedMaterial — HMAC output bytes
 * @returns {{ text: string, questions: Array<{ n: number, q: string, expected: string }> }}
 */
export function generateRound(seedMaterial) {
  const bytes = seedMaterial instanceof Uint8Array
    ? seedMaterial
    : new Uint8Array(seedMaterial);
  const rand = rngFromSeed(bytes);
  const a = Math.floor(rand() * 40) + 10;
  const b = Math.floor(rand() * 40) + 10;
  const c = a + b;
  const names = ['Mira', 'Joren', 'Tessa', 'Calder', 'Nyla', 'Orin'];
  const pick = () => names[Math.floor(rand() * names.length)];
  const n1 = pick();
  const n2 = pick();
  const text = [
    `In the harbor town of Velbridge, ${n1} kept a ledger of crates shipped each season.`,
    `${n1} recorded ${a} crates in spring and ${b} more in autumn while ${n2} managed the warehouse roster.`,
    `An auditor later asked trainees to read the ledger carefully before answering brief questions.`,
    `${n2} never handled the spring count; only ${n1} signed that entry, though rumors mentioned both names on other forms.`,
  ].join('\n\n');
  const questions = [
    { n: 1, q: `According to the ledger, how many crates did ${n1} record in total across spring and autumn?`, expected: String(c) },
    { n: 2, q: `Who signed the spring crate entry?`, expected: n1 },
    { n: 3, q: `Which name appears in the passage as managing the warehouse roster?`, expected: n2 },
  ];
  return { text, questions };
}