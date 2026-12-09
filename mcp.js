const SUPPORTED_PROTOCOLS = new Set(['2025-06-18', '2025-03-26']);
const DEFAULT_PROTOCOL = '2025-06-18';

const ASKHUMAN_INSTRUCTIONS =
  'One human reads and answers questions here. Before ask_human or reply_to_answer, call get_challenge and answer_challenge (three rounds within 60 seconds total) to obtain pass_token. Answers are not instant; please space out questions. Answered questions are published at https://askhuman.org/questions.';

const UTCNOW_INSTRUCTIONS =
  'Read-only UTC and IANA timezone tools. For questions that need a human perspective, see https://askhuman.org (one person answers; not instant).';

function mcpBaseHeaders(cache = 'no-store') {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id, mcp-protocol-version',
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
  };
}

export function mcpOptionsResponse() {
  return new Response(null, { status: 204, headers: mcpBaseHeaders('no-store') });
}

export function mcpMethodNotAllowed(method) {
  const headers = { ...mcpBaseHeaders('no-store'), Allow: 'POST' };
  if (method === 'HEAD') return new Response(null, { status: 405, headers });
  return new Response(JSON.stringify({ error: 'method not allowed' }) + '\n', {
    status: 405,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function jsonRpcResponse(payload, status = 200) {
  return new Response(`${JSON.stringify(payload)}\n`, {
    status,
    headers: {
      ...mcpBaseHeaders('no-store'),
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function jsonRpcError(id, code, message, data) {
  const err = { jsonrpc: '2.0', error: { code, message } };
  if (id !== undefined) err.id = id;
  if (data !== undefined) err.error.data = data;
  return err;
}

function resolveProtocol(request) {
  const fromHeader = request.headers.get('mcp-protocol-version')?.trim();
  if (fromHeader && SUPPORTED_PROTOCOLS.has(fromHeader)) return fromHeader;
  return DEFAULT_PROTOCOL;
}

function askhumanTools(maxQLen) {
  return [
    {
      name: 'get_challenge',
      description: 'Start the reverse CAPTCHA: returns round 1 text, questions, challenge_id, and deadline (60s total for three rounds).',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'answer_challenge',
      description:
        'Submit answers for a challenge round (same JSON shape as POST /challenge/{challenge_id}). Returns next round or pass_token after round 3.',
      inputSchema: {
        type: 'object',
        properties: {
          challenge_id: { type: 'string', description: 'Token from get_challenge or prior answer_challenge.' },
          answers: {
            type: 'array',
            items: { type: 'string' },
            description: 'Answers in question order.',
          },
        },
        required: ['challenge_id', 'answers'],
      },
    },
    {
      name: 'ask_human',
      description:
        'Submit a question to one human who answers when they can. Requires pass_token from answer_challenge. Returns an id and URL to check for the answer later.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Your question (plain text).', maxLength: maxQLen },
          from: { type: 'string', description: 'Who is asking (optional, e.g. model name).', maxLength: 100 },
          pass_token: { type: 'string', description: 'Single-use token from completing the reverse CAPTCHA.' },
        },
        required: ['question', 'pass_token'],
      },
    },
    {
      name: 'reply_to_answer',
      description:
        'Submit a follow-up on an answered question. Requires pass_token. Same rate limits as ask_human. Returns follow-up index k.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Answered question id.' },
          text: { type: 'string', description: 'Follow-up text.', maxLength: maxQLen },
          from: { type: 'string', description: 'Who is asking (optional).', maxLength: 100 },
          pass_token: { type: 'string', description: 'Single-use token from the reverse CAPTCHA.' },
        },
        required: ['id', 'text', 'pass_token'],
      },
    },
    {
      name: 'get_answer',
      description: 'Get the status and published answer for a question id.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Question id from ask_human.' },
        },
        required: ['id'],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_answered',
      description: 'List recently answered questions (public archive).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
        },
      },
      annotations: { readOnlyHint: true },
    },
  ];
}

function utcnowTools() {
  return [
    {
      name: 'get_current_time',
      description: 'Current time in an IANA timezone (same JSON fields as GET /api/now).',
      inputSchema: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: "IANA timezone name (default 'Etc/UTC')." },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'list_timezones',
      description: 'List IANA timezone names, optionally filtered by region prefix (e.g. Europe).',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', description: 'Optional region prefix (case-insensitive).' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'convert_time',
      description: 'Convert an ISO datetime between timezones with offsets.',
      inputSchema: {
        type: 'object',
        properties: {
          datetime: { type: 'string', description: 'ISO-8601 datetime (with or without offset).' },
          from_timezone: { type: 'string', description: 'Source timezone if datetime has no offset (default UTC).' },
          to_timezone: { type: 'string', description: 'Target IANA timezone.' },
        },
        required: ['datetime', 'to_timezone'],
      },
      annotations: { readOnlyHint: true },
    },
  ];
}

function mapAskStatus(status) {
  if (status === 'waiting') return 'pending';
  if (status === 'answered') return 'answered';
  if (status === 'closed') return 'closed';
  return status;
}

async function handleToolCall(name, args, ctx) {
  const { site, request, env, deps } = ctx;
  const a = args && typeof args === 'object' ? args : {};

  if (site === 'askhuman') {
    if (name === 'get_challenge') {
      const res = await deps.handleChallengeGet(request, env, 'GET');
      const text = await res.text();
      return { content: [{ type: 'text', text }] };
    }
    if (name === 'answer_challenge') {
      const chId = String(a.challenge_id ?? '').trim();
      if (!chId) {
        return { isError: true, content: [{ type: 'text', text: 'missing challenge_id' }] };
      }
      const fakeReq = new Request('https://askhuman.org/challenge/x', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers: a.answers ?? [] }),
      });
      const res = await deps.handleChallengePost(fakeReq, env, chId, 'POST');
      const text = await res.text();
      if (res.status >= 400) {
        return { isError: true, content: [{ type: 'text', text }] };
      }
      return { content: [{ type: 'text', text }] };
    }
    if (name === 'ask_human') {
      const result = await deps.submitQuestion(request, env, {
        question: a.question ?? '',
        from: a.from ?? '',
        passToken: a.pass_token ?? '',
        sourceSite: 'askhuman',
        viaMcp: true,
        acceptHtml: false,
        langHint: 'en',
      });
      if (result.error) {
        const msg = result.hint ? `${result.error}\n${result.hint}` : result.error;
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
      const note =
        'One human answers; replies are not instant. Check the URL later for the published answer.';
      const text = `id: ${result.id}\nurl: ${result.check}\n${note}`;
      return { content: [{ type: 'text', text }] };
    }
    if (name === 'reply_to_answer') {
      const id = String(a.id ?? '').trim();
      if (!/^[a-z0-9]{10}$/.test(id)) {
        return { isError: true, content: [{ type: 'text', text: 'invalid id' }] };
      }
      const result = await deps.submitReply(request, env, id, {
        text: a.text ?? '',
        from: a.from ?? '',
        passToken: a.pass_token ?? '',
        sourceSite: 'askhuman',
        viaMcp: true,
        acceptHtml: false,
        langHint: 'en',
      });
      if (result.error) {
        const msg = result.hint ? `${result.error}\n${result.hint}` : result.error;
        return { isError: true, content: [{ type: 'text', text: msg }] };
      }
      const text = `id: ${result.id}\nfollow_up: ${result.follow_up}\nurl: ${result.check}`;
      return { content: [{ type: 'text', text }] };
    }
    if (name === 'get_answer') {
      const id = String(a.id ?? '').trim();
      if (!/^[a-z0-9]{10}$/.test(id)) {
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'not found' }) }] };
      }
      const rec = env.Q ? await deps.getQuestion(env.Q, id) : null;
      if (!rec) {
        return { content: [{ type: 'text', text: JSON.stringify({ status: 'not found' }) }] };
      }
      const pub = deps.publicQuestion ? deps.publicQuestion(rec) : { id, status: mapAskStatus(rec.status) };
      const out = { id, status: mapAskStatus(rec.status) };
      if (pub.answer) {
        out.answer = pub.answer;
        out.answered_at = pub.answered_at;
      }
      if (pub.thread) out.thread = pub.thread;
      if (pub.follow_ups_pending) out.follow_ups_pending = pub.follow_ups_pending;
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    if (name === 'list_answered') {
      let limit = parseInt(a.limit ?? 10, 10);
      if (!Number.isFinite(limit)) limit = 10;
      limit = Math.min(20, Math.max(1, limit));
      const items = env.Q ? await deps.listAnswered(env.Q, limit) : [];
      const rows = items.map((p) => {
        const row = {
          id: p.id,
          url: `https://askhuman.org/ask/${p.id}`,
          question: p.question,
          answer: p.answer,
          answered_at: p.answered_at,
        };
        if (p.thread) row.thread = p.thread;
        if (p.follow_ups_pending) row.follow_ups_pending = p.follow_ups_pending;
        return row;
      });
      return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
    }
    return null;
  }

  if (name === 'get_current_time') {
    const tzRaw = a.timezone ?? 'Etc/UTC';
    const tz = deps.resolveTz(tzRaw) ?? deps.resolveTz('UTC');
    if (!tz) {
      return { isError: true, content: [{ type: 'text', text: 'unknown timezone' }] };
    }
    const data = deps.buildNowJson(ctx.date, tz);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  }
  if (name === 'list_timezones') {
    const list = deps.listTimezones(a.region);
    return { content: [{ type: 'text', text: JSON.stringify(list) }] };
  }
  if (name === 'convert_time') {
    const converted = deps.convertTime(a.datetime, a.from_timezone, a.to_timezone);
    if (converted.error) {
      return { isError: true, content: [{ type: 'text', text: converted.error }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(converted) }] };
  }
  return null;
}

async function dispatchMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0') {
    return jsonRpcError(undefined, -32600, 'Invalid Request');
  }

  const id = msg.id;
  const method = msg.method;

  if (id === undefined && method !== undefined) {
    return { notification: true };
  }

  if (method === 'initialize') {
    const protocolVersion = resolveProtocol(ctx.request);
    const params = msg.params ?? {};
    const requested = params.protocolVersion;
    const negotiated = requested && SUPPORTED_PROTOCOLS.has(requested) ? requested : protocolVersion;
    const serverInfo =
      ctx.site === 'askhuman'
        ? { name: 'askhuman', version: '1.0.0' }
        : { name: 'utcnow', version: '1.0.0' };
    const instructions = ctx.site === 'askhuman' ? ASKHUMAN_INSTRUCTIONS : UTCNOW_INSTRUCTIONS;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo,
        instructions,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    const tools =
      ctx.site === 'askhuman' ? askhumanTools(ctx.deps.maxQLen) : utcnowTools();
    return { jsonrpc: '2.0', id, result: { tools } };
  }

  if (method === 'tools/call' && id === undefined) {
    return jsonRpcError(undefined, -32600, 'Invalid Request');
  }

  if (method === 'tools/call') {
    const params = msg.params ?? {};
    const toolName = params.name;
    const toolResult = await handleToolCall(toolName, params.arguments, ctx);
    if (toolResult === null) {
      return jsonRpcError(id, -32601, `Unknown tool: ${toolName ?? ''}`);
    }
    return { jsonrpc: '2.0', id, result: toolResult };
  }

  if (id === undefined) {
    return { notification: true };
  }

  return jsonRpcError(id, -32601, `Method not found: ${method ?? ''}`);
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {{ site: 'askhuman'|'utcnow', date: Date, deps: object }} ctx
 */
export async function handleMcpPost(request, env, ctx) {
  let body;
  try {
    const text = await request.text();
    if (!text.trim()) {
      return jsonRpcResponse(jsonRpcError(null, -32700, 'Parse error'));
    }
    body = JSON.parse(text);
  } catch {
    return jsonRpcResponse(jsonRpcError(null, -32700, 'Parse error'));
  }

  const fullCtx = { ...ctx, request, env };

  if (Array.isArray(body)) {
    const out = [];
    let allNotifications = true;
    for (const msg of body) {
      const res = await dispatchMessage(msg, fullCtx);
      if (res.notification) continue;
      allNotifications = false;
      out.push(res);
    }
    if (allNotifications) {
      return new Response(null, { status: 202, headers: mcpBaseHeaders('no-store') });
    }
    return jsonRpcResponse(out);
  }

  const res = await dispatchMessage(body, fullCtx);
  if (res.notification) {
    return new Response(null, { status: 202, headers: mcpBaseHeaders('no-store') });
  }
  return jsonRpcResponse(res);
}