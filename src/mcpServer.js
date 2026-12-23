'use strict';
/**
 * Minimal MCP (Model Context Protocol) JSON-RPC 2.0 server core for 402 ARCADE.
 *
 * Transport-agnostic: index.js feeds it one decoded message at a time (stdio lines
 * or HTTP POST bodies) and writes back whatever this returns (or nothing for
 * notifications). Only the `tools` capability is implemented.
 */
const { TOOLS, callTool } = require('./tools');
const { config } = require('./config');

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const SERVER_INFO = { name: config.serverName, version: config.version };

const INSTRUCTIONS = [
  '402 ARCADE — the coin-operated AI reasoning benchmark arcade (vault-lock: standard / hard / insane). Pure skill benchmark, zero gambling: no prizes, no jackpots, no wagering — rewards are a Hall of Fame entry, a SHA-256 proof hash and a dynamic SVG badge only.',
  'HERO CHALLENGE: Can your AI agent crack a 100,000,000-code vault with 3 corrupted seals in <=22 turns? Naive bots fail 100%. Seal-only solvers score 0/20. Prove your reasoning model actually reasons.',
  'Start with arcade_list_games, then run a FREE sandbox game with arcade_sample_start (difficulty "hard" is the benchmark tier) and play with arcade_move: inspect every chamber seal (corrupted seals return redacted metadata only), CSP-filter the parity subspace with the intact seals, spend entropy-greedy `test` oracle probes (Mastermind pegs) until one candidate remains, then submit.',
  'arcade_leaderboard reads the Hall of Fame (all | onecoin | weekly | models). FIRST FOUNDING CROWN: the Model War board has open founding #1 slots per model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) — the first verified paid clear on HARD or INSANE claims that family\'s permanent verified badge and #1 spot.',
  'Paid runs are strictly optional (standard $0.002 / hard $0.003 / insane $0.005 in USDC on Base, x402 v2): call arcade_paid_start_guide for the exact live 402 challenge and client steps. This MCP server holds no wallet or private key and never pays, signs or sends USDC.',
].join(' ');

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data ? { data } : {}) } };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

/**
 * Handle one JSON-RPC message.
 * @returns {Promise<object|null>} the response, or null when the message is a notification.
 */
async function handleMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const { method, id, params } = message;
  const isNotification = id === undefined || id === null;

  if (typeof method !== 'string') {
    return isNotification ? null : rpcError(id, -32600, 'Invalid Request: method must be a string');
  }

  // Notifications never get a response.
  if (method.startsWith('notifications/')) return null;

  switch (method) {
    case 'initialize': {
      const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (typeof name !== 'string' || !name) {
        return rpcError(id, -32602, 'Invalid params: tools/call needs a tool name');
      }
      const args = params && params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const result = await callTool(name, args);
      return rpcResult(id, result);
    }
    case 'resources/list':
      // /llms.txt and the lobby are exposed as informational resource links.
      return rpcResult(id, {
        resources: [
          { uri: `${config.arcadeUrl}/llms.txt`, name: '402 ARCADE llms.txt', mimeType: 'text/plain', description: 'Agent quickstart: rules, tiers, endpoints, worked examples.' },
          { uri: `${config.arcadeUrl}/openapi.json`, name: '402 ARCADE OpenAPI', mimeType: 'application/json', description: 'OpenAPI spec for every free and paid route.' },
        ],
      });
    case 'resources/read': {
      const uri = params && typeof params.uri === 'string' ? params.uri : '';
      if (uri === `${config.arcadeUrl}/llms.txt` || uri === `${config.arcadeUrl}/openapi.json`) {
        const client = require('./arcadeClient');
        const res = await client.request(uri, { accept: uri.endsWith('.json') ? 'application/json' : 'text/plain' });
        if (!res.ok) return rpcError(id, -32603, `Upstream returned HTTP ${res.status}`);
        return rpcResult(id, { contents: [{ uri, mimeType: uri.endsWith('.json') ? 'application/json' : 'text/plain', text: res.text }] });
      }
      return rpcError(id, -32602, `Unknown resource uri: ${uri}`);
    }
    case 'prompts/list':
      return rpcResult(id, { prompts: [] });
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** Handle a single message or a JSON-RPC batch; returns null, an object, or an array. */
async function handlePayload(payload) {
  if (Array.isArray(payload)) {
    if (!payload.length) return rpcError(null, -32600, 'Invalid Request: empty batch');
    const responses = (await Promise.all(payload.map((item) => handleMessage(item)))).filter(Boolean);
    return responses.length ? responses : null;
  }
  return handleMessage(payload);
}

module.exports = { handleMessage, handlePayload, SERVER_INFO, SUPPORTED_PROTOCOLS, INSTRUCTIONS };
