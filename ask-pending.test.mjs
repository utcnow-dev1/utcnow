import {
  buildTelegramDocumentForm,
  formatStaleReminder,
  parseTgMapping,
  pendingAdd,
  pendingLoad,
  pendingRebuild,
  pendingRemove,
  runMondayBackup,
  runScheduledJob,
  stalePendingItems,
} from './ask-pending.js';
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

class MockKV {
  constructor() {
    this.store = new Map();
  }

  async get(key) {
    return this.store.get(key) ?? null;
  }

  async put(key, value) {
    this.store.set(key, value);
  }

  async delete(key) {
    this.store.delete(key);
  }

  async list({ prefix }) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    return { keys: keys.map((name) => ({ name })), list_complete: true };
  }
}

async function run() {
  {
    const plain = parseTgMapping('abcdefghij', null);
    assert(plain?.id === 'abcdefghij' && plain.k === null, 'tg plain id', JSON.stringify(plain));
    const threaded = parseTgMapping('abcdefghij#2', null);
    assert(threaded?.k === 2, 'tg id#k', JSON.stringify(threaded));
    const legacy = parseTgMapping(null, 'abcdefghij');
    assert(legacy?.id === 'abcdefghij', 'tg legacy id', '');
  }

  {
    const now = Date.parse('2026-01-10T12:00:00Z');
    const list = [
      { id: 'a', n: 1, at: '2026-01-01T00:00:00Z', k: null },
      { id: 'b', n: 2, at: '2026-01-05T00:00:00Z', k: 1 },
      { id: 'c', n: 3, at: '2026-01-06T00:00:00Z', k: null },
    ];
    const stale = stalePendingItems(list, now);
    assert(stale.length === 3 && stale[0].n === 1, 'stale 3-day filter', JSON.stringify(stale));
    const text = formatStaleReminder(stale, {});
    assert(text?.includes('№1 (9 days') && text.includes('follow-up'), 'stale reminder text', text);
    const custom = formatStaleReminder(stale, { OWNER_MESSAGES: JSON.stringify({ staleDayWord: 'd' }) });
    assert(custom?.includes('9 d'), 'stale OWNER_MESSAGES override', custom);
    assert(formatStaleReminder([], {}) === null, 'no stale no text', '');
  }

  {
    const kv = new MockKV();
    await kv.put('q:x1', JSON.stringify({
      id: 'x1', n: 1, asked_at: '2026-01-01T00:00:00Z', status: 'waiting', question: 'q',
    }));
    await pendingRebuild(kv);
    const loaded = await pendingLoad(kv);
    assert(loaded.length === 1 && loaded[0].k === null, 'pending rebuild waiting', JSON.stringify(loaded));
    await pendingRemove(kv, 'x1', null);
    assert((await pendingLoad(kv)).length === 0, 'pending remove', '');
    await pendingAdd(kv, { id: 'x2', k: 2, n: 5, at: '2026-01-02T00:00:00Z' });
    assert((await pendingLoad(kv)).some((x) => x.k === 2), 'pending add follow-up', '');
  }

  {
    const kv = new MockKV();
    await kv.put('q:a1', JSON.stringify({ id: 'a1', n: 1, question: 'Q', status: 'answered', answer: 'A' }));
    let docCalls = 0;
    const backup = await runMondayBackup(kv, { TG_TOKEN: 't', TG_CHAT: '1' }, async () => {
      docCalls += 1;
    });
    assert(backup.count === 1 && backup.filename?.includes('askhuman-backup-'), 'backup meta', JSON.stringify(backup));
    assert(docCalls === 1, 'backup sendDocument called', String(docCalls));

    const emptyKv = new MockKV();
    const skip = await runMondayBackup(emptyKv, { TG_TOKEN: 't', TG_CHAT: '1' }, async () => {
      docCalls += 1;
    });
    assert(skip.skipped === true, 'backup skip empty', '');

    const form = buildTelegramDocumentForm('123', 'askhuman-backup-2026-01-01.json', '[]', 'cap');
    assert(form instanceof FormData, 'backup form is FormData', '');
  }

  {
    const kv = new MockKV();
    await kv.put('q:a1', JSON.stringify({ id: 'a1', n: 1, question: 'Q', status: 'answered', answer: 'A' }));
    let weeklyCalls = 0;
    let docCalls = 0;
    const monday = new Date('2026-01-05T06:00:00Z');
    await runScheduledJob(kv, { TG_TOKEN: 't', TG_CHAT: '1' }, {
      sendTelegram: async () => {},
      sendTelegramDocument: async () => { docCalls += 1; },
      runWeeklySummary: async () => { weeklyCalls += 1; return 'w'; },
    }, monday);
    assert(weeklyCalls === 1 && docCalls === 1, 'monday weekly and backup', `${weeklyCalls}/${docCalls}`);

    const tuesday = new Date('2026-01-06T06:00:00Z');
    weeklyCalls = 0;
    docCalls = 0;
    await runScheduledJob(kv, { TG_TOKEN: 't', TG_CHAT: '1' }, {
      sendTelegram: async () => {},
      sendTelegramDocument: async () => { docCalls += 1; },
      runWeeklySummary: async () => { weeklyCalls += 1; return 'w'; },
    }, tuesday);
    assert(weeklyCalls === 0 && docCalls === 0, 'tuesday no weekly/backup', `${weeklyCalls}/${docCalls}`);

    await pendingAdd(kv, { id: 'old', k: null, n: 9, at: '2020-01-01T00:00:00Z' });
    let tgTexts = [];
    await runScheduledJob(kv, { TG_TOKEN: 't', TG_CHAT: '1', OWNER_MESSAGES: JSON.stringify({ staleReminder: 'STALE:{parts}' }) }, {
      sendTelegram: async (_e, p) => { tgTexts.push(p.text); },
      sendTelegramDocument: async () => {},
      runWeeklySummary: async () => '',
    }, tuesday);
    assert(tgTexts.some((t) => t?.startsWith('STALE:')), 'stale sends telegram override', tgTexts.join('|'));
  }

  console.log(`\n--- ask-pending: ${passed} passed, ${failed} failed ---`);
  process.exit(failed ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});