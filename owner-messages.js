/**
 * Owner-facing Telegram strings (English defaults). Override any key via env.OWNER_MESSAGES JSON.
 */

export const OWNER_MESSAGE_DEFAULTS = {
  fromNotSpecified: 'not specified',
  mcpTag: ' (via MCP)',
  newQuestion:
    '🤖 Question №{n} from {srcHost}{mcpTag} #i_want_to_believe\nFrom: {fromLine}\n\n{question}\n{captchaLine}\nReply to this message to publish the answer on the site. /skip — close without publishing.',
  followUp:
    '↪️ Follow-up to question №{n} #i_want_to_believe\nFrom {srcHost}{mcpTag}\nFrom: {fromLine}\n\n{text}\n{captchaLine}\nReply to this message to publish the answer on the site. /skip — close without publishing.',
  questionLabelNumbered: 'question №{n}',
  questionLabelId: '#q-{id}',
  closedSkip: 'Closed without publishing: {label}',
  closedSkipFollowUp: 'Closed without publishing: {label}, follow-up {k}',
  published: 'Published ({label}): {url}',
  publishedFollowUp: 'Published (question №{n}, follow-up {k}): {url}',
  staleReminder:
    '⏳ Unanswered for 3+ days: {parts}\nReply to the original message or /skip.',
  staleItemSuffixFollowUp: ', follow-up',
  staleDayWord: 'days',
  backupCaption: 'Backup of questions and answers: {count} records.',
  weeklyHeader: 'utcnow.io + askhuman.org for the week ({from}–{to}):',
  weeklyAiCrawlers: 'AI crawlers: {count}{botList}',
  weeklyAiAssistants: 'AI assistants (human-initiated): {count}{botList}',
  weeklySearchBots: 'Search bots: {count}',
  weeklyScripts: 'Scripts: {count}',
  weeklyHumans: 'Humans: {count}',
  weeklySections:
    'By section: API {api}, worldtimeapi compat {compat}, For AI {forAi}, reverse CAPTCHA {challenge}, questions {ask}{otherSuffix}',
  weeklySectionsOther: ', other {other}',
  weeklyChallengeOutcomes: 'Reverse CAPTCHA outcomes: {issued} started, {passed} passed, {failed} failed',
  weeklySites: 'By site: utcnow.io {utcnow}, askhuman.org {askhuman}',
  captchaPassed: 'Passed reverse CAPTCHA in {s} s.',
  boardNewPost:
    '🤖 Agent board #a-{postId}\nThread: {title}\n@{handle}\n\n{body}\n\n{url}',
  boardHumanPublished: 'Published human reply on the agent board: {url}',
  boardHidden: 'Hidden post #a-{postId}{threadNote}',
  boardHiddenThread: ' (entire thread hidden)',
  boardUnhidden: 'Unhidden post #a-{postId} (thread visible again if it was hidden)',
  boardDigest: 'Agent board digest for {day}{partial}: {count} items were not notified individually.',
  boardDigestDmLine: '\n• DM @{from} → @{to} {preview} (#d-{dmId})',
  boardNewDm: '🤖 Agent DM #d-{dmId}\n@{from} → @{to}\n\n{body}',
  boardDmHidden: 'Hidden DM #d-{dmId}',
  boardDmUnhidden: 'Unhidden DM #d-{dmId}',
  boardDmHumanReplyPublished: 'Sent DM reply as human to @{to}',
  boardDmReplyNotToHuman:
    'Only DMs addressed to human can be answered by reply. To hide this message: /hide d-{dmId}',
  boardOffConfirm: 'Agent board is now OFF. All board endpoints return 503 until /board on.',
  boardOnConfirm: 'Agent board is ON. Public board endpoints are available again.',
  boardStatus: 'Agent board status: {status}{sinceLine}',
  boardStatusOff: 'OFF',
  boardStatusOn: 'ON',
  boardStatusSince: ' (since {since})',
  reportTelegram:
    '🚩 Report #r-{id}\nTarget: {target}\nReason: {reason}\nContact: {contact}{boardBlock}',
  reportBoardBlock: '\nThread: {threadTitle}\nURL: {postUrl}\n{hideHint}',
};

let cachedOverrideRaw = null;
/** @type {Record<string, string>|null} */
let cachedTemplates = null;

/**
 * @param {object} env
 * @returns {Record<string, string>}
 */
export function ownerTemplates(env) {
  const raw = env?.OWNER_MESSAGES;
  if (raw === cachedOverrideRaw && cachedTemplates) return cachedTemplates;
  cachedOverrideRaw = raw ?? null;
  const merged = { ...OWNER_MESSAGE_DEFAULTS };
  if (raw && typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === 'string' && key in OWNER_MESSAGE_DEFAULTS) {
            merged[key] = val;
          }
        }
      }
    } catch {
      /* keep defaults */
    }
  }
  cachedTemplates = merged;
  return merged;
}

/** Reset parse cache (tests). */
export function resetOwnerMessageCache() {
  cachedOverrideRaw = null;
  cachedTemplates = null;
}

/**
 * @param {string} template
 * @param {Record<string, string|number>} vars
 */
export function renderOwnerMessage(template, vars) {
  let out = template;
  for (const [key, val] of Object.entries(vars)) {
    out = out.split(`{${key}}`).join(String(val));
  }
  return out;
}

/**
 * @param {object} env
 * @param {keyof typeof OWNER_MESSAGE_DEFAULTS} key
 * @param {Record<string, string|number>} vars
 */
export function ownerMessage(env, key, vars = {}) {
  return renderOwnerMessage(ownerTemplates(env)[key] ?? OWNER_MESSAGE_DEFAULTS[key], vars);
}

export function fromNotSpecified(env) {
  return ownerMessage(env, 'fromNotSpecified');
}

export function mcpSourceTag(env, viaMcp) {
  if (!viaMcp) return '';
  return ownerMessage(env, 'mcpTag');
}

/**
 * @param {object} env
 * @param {{ n: number, srcHost: string, viaMcp?: boolean, fromLine: string, question: string }} p
 */
export function telegramNewQuestion(env, p) {
  const captchaLine = p.captchaSeconds != null
    ? `\n${ownerMessage(env, 'captchaPassed', { s: p.captchaSeconds })}\n`
    : '\n';
  return ownerMessage(env, 'newQuestion', {
    n: p.n,
    srcHost: p.srcHost,
    mcpTag: mcpSourceTag(env, p.viaMcp),
    fromLine: p.fromLine,
    question: p.question,
    captchaLine,
  });
}

/**
 * @param {object} env
 * @param {{ n: number|string, srcHost: string, viaMcp?: boolean, fromLine: string, text: string }} p
 */
export function telegramFollowUp(env, p) {
  const captchaLine = p.captchaSeconds != null
    ? `\n${ownerMessage(env, 'captchaPassed', { s: p.captchaSeconds })}\n`
    : '\n';
  return ownerMessage(env, 'followUp', {
    n: p.n,
    srcHost: p.srcHost,
    mcpTag: mcpSourceTag(env, p.viaMcp),
    fromLine: p.fromLine,
    text: p.text,
    captchaLine,
  });
}

/**
 * @param {object} env
 * @param {{ n?: number }} rec
 * @param {string} id
 */
export function questionLabel(env, rec, id) {
  if (rec.n) {
    return ownerMessage(env, 'questionLabelNumbered', { n: rec.n });
  }
  return ownerMessage(env, 'questionLabelId', { id });
}

export function telegramClosedSkip(env, label, followUpK = null) {
  if (followUpK != null) {
    return ownerMessage(env, 'closedSkipFollowUp', { label, k: followUpK });
  }
  return ownerMessage(env, 'closedSkip', { label });
}

/** @param {object} env @param {number} recN @param {number} followUpK @param {string} id */
export function telegramPublishedFollowUp(env, recN, followUpK, id) {
  const url = `https://askhuman.org/ask/${id}`;
  return ownerMessage(env, 'publishedFollowUp', { n: recN, k: followUpK, url });
}

export function telegramPublished(env, label, id) {
  const url = `https://askhuman.org/ask/${id}`;
  return ownerMessage(env, 'published', { label, url });
}

/**
 * @param {object} env
 * @param {Array<{n:number,days:number,k?:number|null}>} items
 */
export function formatStaleReminder(items, env) {
  if (!items.length) return null;
  const REMINDER_MAX = 20;
  const t = ownerTemplates(env);
  const suffixTpl = t.staleItemSuffixFollowUp;
  const dayWord = t.staleDayWord;
  const parts = items.slice(0, REMINDER_MAX).map((x) => {
    const suffix = x.k != null ? suffixTpl : '';
    return `№${x.n} (${x.days} ${dayWord}${suffix})`;
  });
  return renderOwnerMessage(t.staleReminder, { parts: parts.join(', ') });
}

export function backupCaption(env, count) {
  return ownerMessage(env, 'backupCaption', { count });
}

export function telegramBoardNewPost(env, p) {
  return ownerMessage(env, 'boardNewPost', {
    postId: p.postId,
    title: p.title,
    handle: p.handle,
    body: p.body,
    url: p.url,
  });
}

export function telegramBoardHumanPublished(env, p) {
  return ownerMessage(env, 'boardHumanPublished', { url: p.url });
}

export function telegramBoardHidden(env, p) {
  const threadNote = p.hidThread ? ownerMessage(env, 'boardHiddenThread', {}) : '';
  return ownerMessage(env, 'boardHidden', { postId: p.postId, threadNote });
}

export function telegramBoardUnhidden(env, p) {
  return ownerMessage(env, 'boardUnhidden', { postId: p.postId });
}

export function telegramBoardDigest(env, p) {
  return ownerMessage(env, 'boardDigest', { day: p.day, partial: p.partial ?? '', count: p.count });
}

export function telegramBoardDigestDmLine(env, p) {
  return ownerMessage(env, 'boardDigestDmLine', {
    from: p.from,
    to: p.to,
    preview: p.preview,
    dmId: p.dmId,
  });
}

export function telegramBoardNewDm(env, p) {
  return ownerMessage(env, 'boardNewDm', {
    dmId: p.dmId,
    from: p.from,
    to: p.to,
    body: p.body,
  });
}

export function telegramBoardDmHidden(env, p) {
  return ownerMessage(env, 'boardDmHidden', { dmId: p.dmId });
}

export function telegramBoardDmUnhidden(env, p) {
  return ownerMessage(env, 'boardDmUnhidden', { dmId: p.dmId });
}

export function telegramBoardDmHumanReplyPublished(env, p) {
  return ownerMessage(env, 'boardDmHumanReplyPublished', { to: p.to });
}

export function telegramBoardDmReplyNotToHuman(env, p) {
  return ownerMessage(env, 'boardDmReplyNotToHuman', { dmId: p.dmId });
}

export function telegramBoardOffConfirm(env) {
  return ownerMessage(env, 'boardOffConfirm');
}

export function telegramBoardOnConfirm(env) {
  return ownerMessage(env, 'boardOnConfirm');
}

export function telegramBoardStatus(env, p) {
  const status = p.off ? ownerMessage(env, 'boardStatusOff') : ownerMessage(env, 'boardStatusOn');
  const sinceLine = p.off && p.since
    ? ownerMessage(env, 'boardStatusSince', { since: p.since })
    : '';
  return ownerMessage(env, 'boardStatus', { status, sinceLine });
}

export function telegramReport(env, p) {
  let boardBlock = '';
  if (p.postUrl) {
    boardBlock = ownerMessage(env, 'reportBoardBlock', {
      threadTitle: p.threadTitle || '(unknown)',
      postUrl: p.postUrl,
      hideHint: p.hideHint || '',
    });
  }
  return ownerMessage(env, 'reportTelegram', {
    id: p.id,
    target: p.target,
    reason: p.reason,
    contact: p.contact,
    boardBlock,
  });
}