import {
  backupCaption,
  formatStaleReminder,
  ownerLang,
  telegramNewQuestion,
  telegramPublished,
} from './owner-messages.js';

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

assert(ownerLang({}) === 'en', 'default owner lang en', '');
assert(ownerLang({ OWNER_LANG: 'ru' }) === 'ru', 'owner lang ru', '');

const enStale = formatStaleReminder(stale, 'en');
assert(enStale?.includes('follow-up') && enStale.includes('days'), 'stale en', enStale);
const ruStale = formatStaleReminder(stale, 'ru');
assert(ruStale?.includes('продолжение') && ruStale.includes('дн.'), 'stale ru', ruStale);

assert(backupCaption({}, 3).includes('records'), 'backup caption en', '');
assert(backupCaption({ OWNER_LANG: 'ru' }, 3).includes('шт.'), 'backup caption ru', '');

const enTg = telegramNewQuestion({}, { n: 1, srcHost: 'askhuman.org', fromLine: 'x', question: 'q?' });
assert(/Question №1 from askhuman\.org/.test(enTg), 'telegram new question en', enTg);
const ruTg = telegramNewQuestion({ OWNER_LANG: 'ru' }, { n: 1, srcHost: 'askhuman.org', fromLine: 'x', question: 'q?' });
assert(/Вопрос №1 с askhuman\.org/.test(ruTg), 'telegram new question ru', ruTg);

const pubEn = telegramPublished({}, 'question №5', 'abcdefghij');
assert(pubEn.startsWith('Published'), 'published en', pubEn);
const pubRu = telegramPublished({ OWNER_LANG: 'ru' }, 'вопрос №5', 'abcdefghij');
assert(pubRu.startsWith('Опубликовано'), 'published ru', pubRu);

console.log(`\n--- owner-messages: ${passed} passed, ${failed} failed ---`);
process.exit(failed ? 1 : 0);