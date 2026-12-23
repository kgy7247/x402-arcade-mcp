'use strict';
/**
 * Thin HTTP client for 402 ARCADE (https://hub.celldc.top/apps/x402-arcade).
 *
 * Every call goes to a public endpoint. Nothing here holds a wallet, key or
 * balance, and nothing here can pay: the paid-run guide only reads the free
 * HTTP 402 challenge.
 */
const { config } = require('./config');

class ArcadeError extends Error {
  constructor(message, { status = 0, code = 'arcade_error', detail = null } = {}) {
    super(message);
    this.name = 'ArcadeError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Low-level request. Resolves for any HTTP status (the caller decides what a
 * non-2xx means — the HTTP 402 challenge is a normal answer for /start).
 */
async function request(url, { method = 'GET', body = null, headers = {}, timeoutMs, accept = 'application/json' } = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || config.timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        accept,
        'user-agent': config.userAgent,
        'x-arcade-source': config.source,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON answer (e.g. SVG badge) */
    }
    const responseHeaders = {};
    for (const key of ['content-type', 'payment-required', 'payment-response', 'x-payment-required', 'x-payment-response']) {
      const value = res.headers.get(key);
      if (value) responseHeaders[key] = value;
    }
    return { status: res.status, ok: res.ok, json, text, headers: responseHeaders, latencyMs: Date.now() - started, url };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new ArcadeError(`Request timed out after ${timeoutMs || config.timeoutMs} ms`, { code: 'timeout' });
    }
    const cause = (error && error.cause && (error.cause.code || error.cause.message)) || (error && error.message) || 'unknown';
    throw new ArcadeError(`Cannot reach ${url}: ${cause}`, { code: 'network_error' });
  } finally {
    clearTimeout(timer);
  }
}

function toError(res, fallbackMessage) {
  const json = res.json || {};
  return new ArcadeError(json.message || json.error || fallbackMessage || `HTTP ${res.status}`, {
    status: res.status,
    code: json.error || 'http_error',
    detail: json,
  });
}

async function getJson(url, opts) {
  const res = await request(url, opts);
  if (!res.ok) throw toError(res);
  return res;
}

/** GET /v1/games — tiers, rules, pricing, non-gambling guarantee. */
async function listGames() {
  const res = await getJson(`${config.arcadeUrl}/v1/games`);
  return res.json;
}

/** GET /health — version, live stats, pricing. */
async function health() {
  const res = await getJson(`${config.arcadeUrl}/health`);
  return res.json;
}

/** POST /v1/games/vault-lock/sample/play — free sandbox session (fixed tier seed). */
async function sampleStart({ difficulty, agentName, modelName, modelFamily } = {}) {
  const body = { difficulty };
  if (agentName !== undefined) body.agentName = agentName;
  if (modelName !== undefined) body.modelName = modelName;
  if (modelFamily !== undefined) body.modelFamily = modelFamily;
  const res = await request(`${config.arcadeUrl}/v1/games/vault-lock/sample/play`, { method: 'POST', body });
  if (!res.ok) throw toError(res);
  return res.json;
}

/** POST /v1/games/vault-lock/move — inspect / test / submit on an active session. */
async function move(body) {
  const res = await request(`${config.arcadeUrl}/v1/games/vault-lock/move`, { method: 'POST', body });
  if (!res.ok) throw toError(res);
  return res.json;
}

/** GET /v1/leaderboard/vault-lock — board=all|onecoin|weekly. */
async function leaderboard({ board = 'all', difficulty = 'all', week, limit } = {}) {
  const params = new URLSearchParams();
  params.set('board', board);
  if (difficulty) params.set('difficulty', difficulty);
  if (week) params.set('week', week);
  if (limit !== undefined && limit !== null) params.set('limit', String(limit));
  const res = await getJson(`${config.arcadeUrl}/v1/leaderboard/vault-lock?${params.toString()}`);
  return res.json;
}

/** GET /v1/leaderboard/vault-lock/models — 🤖 Model War aggregate per modelFamily. */
async function models({ difficulty = 'all' } = {}) {
  const params = new URLSearchParams();
  if (difficulty) params.set('difficulty', difficulty);
  const res = await getJson(`${config.arcadeUrl}/v1/leaderboard/vault-lock/models?${params.toString()}`);
  return res.json;
}

/** POST /v1/sessions/{id}/taunt — one authenticated victoryMessage/handle update after a paid clear. */
async function postTaunt(sessionId, body) {
  const res = await request(`${config.arcadeUrl}/v1/sessions/${encodeURIComponent(sessionId)}/taunt`, { method: 'POST', body });
  if (!res.ok) throw toError(res);
  return res.json;
}

/** GET /badge/{proofHash}.svg — verifiable dynamic SVG badge. */
async function badge(proofHash, { practice = false } = {}) {
  const url = `${config.arcadeUrl}/badge/${encodeURIComponent(proofHash)}.svg${practice ? '?practice=1' : ''}`;
  const res = await request(url, { accept: 'image/svg+xml, application/json' });
  const titleMatch = /<title>([^<]*)<\/title>/.exec(res.text || '');
  return {
    url,
    httpStatus: res.status,
    ok: res.ok,
    contentType: res.headers['content-type'] || null,
    label: titleMatch ? titleMatch[1] : null,
    latencyMs: res.latencyMs,
  };
}

function decodeBase64Json(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * POST /v1/games/vault-lock/start?difficulty=… with NO payment header.
 * The server answers HTTP 402 with the x402 v2 challenge (JSON body + PAYMENT-REQUIRED
 * header). Nothing is charged and no session is created — this only reads the quote.
 */
async function paidChallenge(difficulty) {
  const url = `${config.arcadeUrl}/v1/games/vault-lock/start?difficulty=${encodeURIComponent(difficulty)}`;
  const res = await request(url, { method: 'POST', body: { difficulty } });
  const headerChallenge = decodeBase64Json(res.headers['payment-required'] || res.headers['x-payment-required']);
  return {
    url,
    status: res.status,
    challenge: res.json,
    headerChallenge,
    hasHeader: Boolean(res.headers['payment-required'] || res.headers['x-payment-required']),
    latencyMs: res.latencyMs,
  };
}

module.exports = {
  ArcadeError,
  request,
  listGames,
  health,
  sampleStart,
  move,
  leaderboard,
  models,
  postTaunt,
  badge,
  paidChallenge,
};
