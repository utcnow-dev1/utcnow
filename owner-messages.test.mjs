import fs from 'node:fs';
import path from 'node:path';
import {
  backupCaption,
  formatStaleReminder,
  ownerMessage,
  resetOwnerMessageCache,
  telegramNewQuestion,
  telegramPublished,
  OWNER_MESSAGE_DEFAULTS,
} from './owner-messages.js';
import { formatWeeklySummary } from './stats.js';
import { resetStatsBuffer } from './stats.js';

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

const stale = [{ n: 1, days: 9, k: 1 }];
const env = {};

resetOwnerMessageCache();
assert(formatStaleReminder(stale, env)?.includes('follow-up'), 'stale default en', '');
assert(backupCaption(env, 3).includes('records'), 'backup caption en', '');

const enTg = telegramNewQuestion(env, { n: 1, srcHost: 'askhuman.org', fromLine: 'x', question: 'q?' });
assert(/Question №1 from askhuman\.org/.test(enTg), 'telegram new question en', enTg);

const pubEn = telegramPublished(env, 'question №5', 'abcdefghij');
assert(pubEn.startsWith('Published'), 'published en', pubEn);

const overrideEnv = {
  OWNER_MESSAGES: JSON.stringify({ newQuestion: 'X {n} Y', published: 'P {label}' }),
};
resetOwnerMessageCache();
const custom = telegramNewQuestion(overrideEnv, { n: 42, srcHost: 'h', fromLine: 'f', question: 'q' });
assert(custom === 'X 42 Y', 'override newQuestion', custom);
assert(telegramPublished(overrideEnv, 'L', 'id') === 'P L', 'override published', '');

const sampleWeek = formatWeeklySummary(
  ['2025-12-01', '2025-12-07'],
  [{
    category: { ai_crawler: { api: 1 }, ai_assistant: {}, search_bot: {}, script: {}, human: {} },
    bots: { ai_crawler: {}, ai_assistant: {} },
    hosts: { utcnow: 1, askhuman: 0 },
  }],
  env,
);
assert(sampleWeek.includes('for the week'), 'weekly summary en', '');

const privatePath = path.join(process.env.HOME, 'Documents/sites/_private/utcnow-owner-messages.json');
if (fs.existsSync(privatePath)) {
  const raw = fs.readFileSync(privatePath, 'utf8');
  const parsed = JSON.parse(raw);
  resetOwnerMessageCache();
  const secretEnv = { OWNER_MESSAGES: raw };
  const localized = telegramNewQuestion(secretEnv, { n: 1, srcHost: 'askhuman.org', fromLine: 'x', question: 'q' });
  const baseline = telegramNewQuestion(env, { n: 1, srcHost: 'askhuman.org', fromLine: 'x', question: 'q' });
  assert(localized !== baseline, 'private JSON changes newQuestion', '');
  if (typeof parsed.weeklyHeader === 'string') {
    const wk = formatWeeklySummary(
      ['2025-12-01', '2025-12-07'],
      [{
        category: { ai_crawler: { api: 1 }, ai_assistant: {}, search_bot: {}, script: {}, human: {} },
        bots: { ai_crawler: {}, ai_assistant: {} },
        hosts: { utcnow: 1, askhuman: 0 },
      }],
      secretEnv,
    );
    assert(wk.split('\n')[0] !== sampleWeek.split('\n')[0], 'private JSON changes weekly header', '');
  }
  pass('private owner messages file exercised');
} else {
  pass('private owner messages file skipped (not present)');
}

console.log(`\n--- owner-messages: ${passed} passed, ${failed} failed ---`);
process.exit(failed ? 1 : 0);