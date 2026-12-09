import { flushStatsBuffer, pruneStatsRetention, runWeeklySummary } from './stats.js';
import { backupCaption, formatStaleReminder } from './owner-messages.js';

export { formatStaleReminder };

const PENDING_KEY = 'pending';
const STALE_MS = 3 * 86400000;
const REMINDER_MAX = 20;

/**
 * @param {string|null|undefined} mapped KV tg:* value
 * @param {string|null|undefined} legacyId from #q- tag
 * @returns {{ id: string, k: number|null }|null}
 */
export function parseTgMapping(mapped, legacyId) {
  const raw = mapped ?? legacyId;
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.match(/^([a-z0-9]{10})(?:#(\d+))?$/);
  if (!m) return null;
  return { id: m[1], k: m[2] ? parseInt(m[2], 10) : null };
}

export function tgMapValue(id, k) {
  if (k == null || k === 0) return id;
  return `${id}#${k}`;
}

function pendingEqual(a, b) {
  return a.id === b.id && (a.k ?? null) === (b.k ?? null);
}

export async function pendingLoad(kv) {
  const raw = await kv.get(PENDING_KEY);
  if (raw) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) return list;
    } catch {
      /* rebuild */
    }
  }
  return pendingRebuild(kv);
}

export async function pendingRebuild(kv) {
  const list = [];
  let cursor;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await kv.list({ prefix: 'q:', cursor });
    for (const key of page.keys) {
      const id = key.name.slice('q:'.length);
      // eslint-disable-next-line no-await-in-loop
      const raw = await kv.get(key.name);
      if (!raw) continue;
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        continue;
      }
      if (rec.status === 'waiting') {
        list.push({ id, k: null, n: rec.n, at: rec.asked_at });
      } else if (Array.isArray(rec.thread)) {
        for (const item of rec.thread) {
          if (item.status === 'waiting') {
            list.push({ id, k: item.k, n: rec.n, at: item.at });
          }
        }
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  await kv.put(PENDING_KEY, JSON.stringify(list));
  return list;
}

export async function pendingAdd(kv, entry) {
  const list = await pendingLoad(kv);
  const row = { id: entry.id, k: entry.k ?? null, n: entry.n, at: entry.at };
  if (!list.some((x) => pendingEqual(x, row))) list.push(row);
  await kv.put(PENDING_KEY, JSON.stringify(list));
}

export async function pendingRemove(kv, id, k = null) {
  const list = await pendingLoad(kv);
  const next = list.filter((x) => !pendingEqual(x, { id, k }));
  if (next.length !== list.length) {
    await kv.put(PENDING_KEY, JSON.stringify(next));
  }
}

/**
 * @param {Array<{id:string,k?:number|null,n:number,at:string}>} list
 * @param {number} nowMs
 */
export function stalePendingItems(list, nowMs = Date.now()) {
  return list
    .filter((x) => nowMs - Date.parse(x.at) > STALE_MS)
    .map((x) => {
      const days = Math.floor((nowMs - Date.parse(x.at)) / 86400000);
      return { ...x, days };
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export async function exportQuestionRecords(kv) {
  const records = [];
  let cursor;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await kv.list({ prefix: 'q:', cursor });
    for (const key of page.keys) {
      // eslint-disable-next-line no-await-in-loop
      const raw = await kv.get(key.name);
      if (!raw) continue;
      try {
        records.push(JSON.parse(raw));
      } catch {
        /* skip */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  records.sort((a, b) => (a.n ?? 0) - (b.n ?? 0));
  return records;
}

/**
 * Build multipart sendDocument body (for tests and worker).
 */
export function buildTelegramDocumentForm(chatId, filename, jsonText, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption);
  form.append('document', new Blob([jsonText], { type: 'application/json' }), filename);
  return form;
}

export async function runMondayBackup(kv, env, sendTelegramDocument, exportBoard) {
  const records = await exportQuestionRecords(kv);
  const date = new Date().toISOString().slice(0, 10);
  let boardData = null;
  if (exportBoard && env.DB) {
    try {
      boardData = await exportBoard(env.DB);
    } catch {
      boardData = null;
    }
  }
  if (!records.length && !boardData) return { skipped: true, count: 0 };

  const filename = `askhuman-backup-${date}.json`;
  const body = JSON.stringify(records, null, 2);
  const caption = backupCaption(env, records.length);
  if (sendTelegramDocument && env.TG_TOKEN && env.TG_CHAT) {
    if (records.length) {
      await sendTelegramDocument(env, filename, body, caption);
    }
    if (boardData) {
      const boardFilename = `askhuman-board-backup-${date}.json`;
      const boardBody = JSON.stringify(boardData, null, 2);
      const boardCaption = `Agent board backup (${date}).`;
      await sendTelegramDocument(env, boardFilename, boardBody, boardCaption);
    }
  }
  return { skipped: false, count: records.length, filename, body, caption, boardIncluded: !!boardData };
}

/**
 * Daily cron: stale reminder every day; weekly stats + backup on Monday (UTC).
 */
export async function runScheduledJob(kv, env, deps, now = new Date()) {
  const {
    sendTelegram,
    sendTelegramDocument,
    runWeeklySummary: weekly = runWeeklySummary,
    runBoardDigest,
    exportBoard,
  } = deps;
  const isMonday = now.getUTCDay() === 1;

  const statsEnv = { Q: kv, DB: env.DB, ...env };
  await flushStatsBuffer(statsEnv);
  await pruneStatsRetention(env.DB, now);

  const pending = await pendingLoad(kv);
  const stale = stalePendingItems(pending, now.getTime());
  const reminderText = formatStaleReminder(stale, env);
  if (reminderText && sendTelegram && env.TG_TOKEN && env.TG_CHAT) {
    await sendTelegram(env, {
      chat_id: env.TG_CHAT,
      text: reminderText,
      disable_web_page_preview: true,
    });
  }

  if (runBoardDigest) {
    await runBoardDigest(env.DB, kv, env, sendTelegram, now);
  }

  let weeklyText;
  if (isMonday) {
    weeklyText = await weekly(statsEnv, sendTelegram);
    await runMondayBackup(kv, env, sendTelegramDocument, exportBoard);
  }

  return { isMonday, reminderText, weeklyText, staleCount: stale.length };
}