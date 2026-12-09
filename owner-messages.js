/** @returns {'en'|'ru'} */
export function ownerLang(env) {
  const l = env?.OWNER_LANG ?? 'en';
  return l === 'ru' ? 'ru' : 'en';
}

function pick(lang, en, ru) {
  return lang === 'ru' ? ru : en;
}

export function fromNotSpecified(env) {
  return pick(ownerLang(env), 'not specified', 'не указано');
}

export function mcpSourceTag(env, viaMcp) {
  if (!viaMcp) return '';
  return pick(ownerLang(env), ' (via MCP)', ' (через MCP)');
}

/**
 * @param {object} env
 * @param {{ n: number, srcHost: string, viaMcp?: boolean, fromLine: string, question: string }} p
 */
export function telegramNewQuestion(env, p) {
  const lang = ownerLang(env);
  const mcpTag = mcpSourceTag(env, p.viaMcp);
  if (lang === 'ru') {
    return `🤖 Вопрос №${p.n} с ${p.srcHost}${mcpTag} #i_want_to_believe\nОт: ${p.fromLine}\n\n${p.question}\n\nОтветь реплаем на это сообщение — ответ опубликуется на сайте. /skip — закрыть без публикации.`;
  }
  return `🤖 Question №${p.n} from ${p.srcHost}${mcpTag} #i_want_to_believe\nFrom: ${p.fromLine}\n\n${p.question}\n\nReply to this message to publish the answer on the site. /skip — close without publishing.`;
}

/**
 * @param {object} env
 * @param {{ n: number|string, srcHost: string, viaMcp?: boolean, fromLine: string, text: string }} p
 */
export function telegramFollowUp(env, p) {
  const lang = ownerLang(env);
  const mcpTag = mcpSourceTag(env, p.viaMcp);
  if (lang === 'ru') {
    return `↪️ Продолжение к вопросу №${p.n} #i_want_to_believe\nС ${p.srcHost}${mcpTag}\nОт: ${p.fromLine}\n\n${p.text}\n\nОтветь реплаем на это сообщение — ответ опубликуется на сайте. /skip — закрыть без публикации.`;
  }
  return `↪️ Follow-up to question №${p.n} #i_want_to_believe\nFrom ${p.srcHost}${mcpTag}\nFrom: ${p.fromLine}\n\n${p.text}\n\nReply to this message to publish the answer on the site. /skip — close without publishing.`;
}

/**
 * @param {object} env
 * @param {{ n?: number, id: string }} rec
 * @param {string} id
 */
export function questionLabel(env, rec, id) {
  const lang = ownerLang(env);
  if (rec.n) {
    return lang === 'ru' ? `вопрос №${rec.n}` : `question №${rec.n}`;
  }
  return `#q-${id}`;
}

export function telegramClosedSkip(env, label, followUpK = null) {
  const lang = ownerLang(env);
  if (followUpK != null) {
    return lang === 'ru'
      ? `Закрыто без публикации: ${label}, продолжение ${followUpK}`
      : `Closed without publishing: ${label}, follow-up ${followUpK}`;
  }
  return lang === 'ru'
    ? `Закрыто без публикации: ${label}`
    : `Closed without publishing: ${label}`;
}

/** @param {object} env @param {number} recN @param {number} followUpK @param {string} id */
export function telegramPublishedFollowUp(env, recN, followUpK, id) {
  const url = `https://askhuman.org/ask/${id}`;
  const lang = ownerLang(env);
  if (lang === 'ru') {
    return `Опубликовано (вопрос №${recN}, продолжение ${followUpK}): ${url}`;
  }
  return `Published (question №${recN}, follow-up ${followUpK}): ${url}`;
}

export function telegramPublished(env, label, id) {
  const url = `https://askhuman.org/ask/${id}`;
  const lang = ownerLang(env);
  return lang === 'ru'
    ? `Опубликовано (${label}): ${url}`
    : `Published (${label}): ${url}`;
}

/**
 * @param {Array<{n:number,days:number,k?:number|null}>} items
 * @param {'en'|'ru'} [lang]
 */
export function formatStaleReminder(items, lang = 'en') {
  if (!items.length) return null;
  const REMINDER_MAX = 20;
  const parts = items.slice(0, REMINDER_MAX).map((x) => {
    const suffix = x.k != null
      ? (lang === 'ru' ? ', продолжение' : ', follow-up')
      : '';
    const dayWord = lang === 'ru' ? 'дн.' : 'days';
    return `№${x.n} (${x.days} ${dayWord}${suffix})`;
  });
  if (lang === 'ru') {
    return `⏳ Без ответа больше 3 дней: ${parts.join(', ')}\nОтветь реплаем на исходное сообщение или /skip.`;
  }
  return `⏳ Unanswered for 3+ days: ${parts.join(', ')}\nReply to the original message or /skip.`;
}

export function backupCaption(env, count) {
  const lang = ownerLang(env);
  if (lang === 'ru') {
    return `Резервная копия вопросов и ответов: ${count} шт.`;
  }
  return `Backup of questions and answers: ${count} records.`;
}
