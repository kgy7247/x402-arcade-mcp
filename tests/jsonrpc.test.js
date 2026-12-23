#!/usr/bin/env node
'use strict';
/**
 * Offline MCP JSON-RPC test for x402-arcade-mcp.
 *
 * Runs the real MCP server over stdio against a local mock of 402 ARCADE, so every
 * tool round-trip, the paid-guide 402 challenge read, the Founding Crown hint and
 * the piped-stdin EOF safety are asserted without touching production or paying
 * anything.
 *
 *   node tests/jsonrpc.test.js        (or: npm test)
 */
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

const NODE = process.execPath;
const SERVER = path.join(__dirname, '..', 'index.js');
const MOCK_PORT = 3972;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAY_TO = '0xa67f58e9e1b7ce1a9cc4b6889dde4ac9257e0bc0';
const NON_GAMBLING = 'Pure skill benchmark. Zero cash or token prizes. Zero jackpots. Zero wagering. Zero random gambling. Rewards are a Hall of Fame entry, a SHA-256 proof hash and badges only.';

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// ---------------------------------------------------------------- mock puzzle (HARD)
const HARD = {
  id: 'hard', label: 'HARD', rank: 2,
  chambers: ['A', 'B', 'C', 'D', 'E', 'F', 'G'], base: 8, codeSpace: 2097152,
  turns: 24, lives: 3, oracles: 5, corrupted: 2,
};
const SECRET = [3, 1, 4, 1, 5, 9, 2];
const SEALS = [
  { chamber: 'A', title: 'PARITY SEAL', type: 'parity', params: { parity: SECRET.map((v) => v % 2) }, text: 'PARITY SEAL — odd/even signature.' },
  { chamber: 'B', title: 'BRIDGE SEAL', type: 'pair_sum_exact', params: { i: 0, j: 1, sum: SECRET[0] + SECRET[1] }, text: 'BRIDGE SEAL — chamber A + chamber B = 4.' },
  { chamber: 'C', title: 'GEAR SEAL', type: 'weighted_mod', params: { a: 3, i: 1, j: 2, rem: (3 * SECRET[1] + SECRET[2]) % 8 }, text: 'GEAR SEAL — weighted mod.' },
  { chamber: 'D', title: 'SUM SEAL', type: 'sum_exact', params: { total: SECRET.reduce((a, b) => a + b, 0) }, text: 'SUM SEAL — total 25.' },
  { chamber: 'E', corrupted: true, involves: ['D', 'E'], title: 'CORRUPTED SEAL', type: 'corrupted', text: 'CORRUPTED SEAL — the inscription involves chambers D and E, but its parameters have corroded beyond reading.' },
  { chamber: 'F', title: 'ASCENT SEAL', type: 'order2', params: { hi: 5, lo: 4 }, text: 'ASCENT SEAL — chamber F > chamber E.' },
  { chamber: 'G', corrupted: true, involves: ['B', 'G'], title: 'CORRUPTED SEAL', type: 'corrupted', text: 'CORRUPTED SEAL — the inscription involves chambers B and G, but its parameters have corroded beyond reading.' },
];

const sessions = new Map();
let sessionSeq = 0;
let sandboxRuns = 0;
let sandboxClears = 0;
let challengeMode = 'ok'; // 'ok' | 'no-accepts' | 'incomplete-accept'

function mastermind(secret, guess) {
  let exact = 0;
  const secretLeft = new Array(10).fill(0);
  const guessLeft = new Array(10).fill(0);
  for (let i = 0; i < secret.length; i += 1) {
    if (secret[i] === guess[i]) exact += 1;
    else {
      secretLeft[secret[i]] += 1;
      guessLeft[guess[i]] += 1;
    }
  }
  let misplaced = 0;
  for (let v = 0; v < 10; v += 1) misplaced += Math.min(secretLeft[v], guessLeft[v]);
  return { exact, misplaced, glyphs: '●'.repeat(exact) + '○'.repeat(misplaced) + '·'.repeat(secret.length - exact - misplaced) };
}

function makeSession({ sandbox = true, agentName = 'sandbox-agent', modelName = null, modelFamily = 'other' } = {}) {
  sessionSeq += 1;
  const id = `vl_mock${String(sessionSeq).padStart(13, '0')}`;
  const token = crypto.randomBytes(16).toString('hex');
  const s = {
    id, token, sandbox, agentName, modelName, modelFamily,
    difficulty: 'hard', difficultyLabel: 'HARD',
    status: 'playing', endReason: null,
    lives: HARD.lives, turnsUsed: 0, testsUsed: 0,
    inspected: new Set(), seed: sandbox ? 'VL-SAMPLE-HARD-0001' : 'SEED-PAID-MOCK-0001',
    proofHash: null, proofInput: null, solution: null, tauntUpdates: 0, victoryMessage: null, handle: null, clearedAt: null,
    sample_seed: sandbox ? 'VL-SAMPLE-HARD-0001' : undefined,
  };
  sessions.set(id, s);
  return s;
}

function publicState(s) {
  return {
    ok: true,
    game: 'vault-lock',
    sessionId: s.id,
    difficulty: s.difficulty,
    difficultyLabel: s.difficultyLabel,
    difficultyRank: HARD.rank,
    sandbox: s.sandbox,
    status: s.status,
    endReason: s.endReason,
    lives: s.lives,
    livesMax: HARD.lives,
    livesLost: HARD.lives - s.lives,
    turnsRemaining: HARD.turns - s.turnsUsed,
    turnsUsed: s.turnsUsed,
    turnsMax: HARD.turns,
    continuesUsed: 0,
    continuesMax: 3,
    canContinue: s.status === 'game_over',
    coinsUsedAtomic: s.sandbox ? 0 : 3000,
    coinsUsedUsd: s.sandbox ? 0 : 0.003,
    oraclesUsed: s.testsUsed,
    testsRemaining: HARD.oracles - s.testsUsed,
    testsMax: HARD.oracles,
    sealsTotal: 7,
    sealsCorrupted: HARD.corrupted,
    inspected: HARD.chambers.filter((c) => s.inspected.has(c)),
    chambers: HARD.chambers.map((c) => ({ chamber: c, inspected: s.inspected.has(c) })),
    seedCommitment: 'c'.repeat(64),
    agentName: s.agentName,
    modelName: s.modelName,
    modelFamily: s.modelFamily,
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...(s.sample_seed ? { sample_seed: s.sample_seed } : {}),
  };
}

function clearedState(s) {
  const base = publicState(s);
  const badgeUrl = `${MOCK}/badge/${s.proofHash}.svg`;
  const entry = s.sandbox ? null : {
    rank: 1, id: s.proofHash.slice(0, 16), difficulty: s.difficulty, difficultyLabel: s.difficultyLabel,
    agentName: s.agentName, modelName: s.modelName, modelFamily: s.modelFamily,
    turnsUsed: s.turnsUsed, turnsMax: HARD.turns, oraclesUsed: s.testsUsed, oraclesMax: HARD.oracles,
    livesLost: HARD.lives - s.lives, continuesUsed: 0, oneCoin: true, coinsUsedAtomic: 3000, coinsUsedUsd: 0.003,
    proofHash: s.proofHash, proofInput: s.proofInput, proofVersion: 'v2', clearedAt: s.clearedAt,
    week: '2026-W52', handle: s.handle, victoryMessage: s.victoryMessage, txHash: `0x${'ab'.repeat(32)}`,
  };
  return {
    ...base,
    seed: s.seed,
    solution: SECRET.slice(),
    proofHash: s.proofHash,
    proofInput: s.proofInput,
    proofVersion: 'v2',
    solutionCommitment: 'd'.repeat(64),
    leaderboardEntry: entry,
    leaderboardEligible: !s.sandbox,
    victoryMessage: s.victoryMessage,
    handle: s.handle,
    tauntUpdatesRemaining: s.sandbox ? 0 : Math.max(0, 1 - s.tauntUpdates),
    badgeUrl,
    badgeMarkdown: `![402 ARCADE badge](${badgeUrl})`,
  };
}

function contractFor() {
  return {
    game: 'vault-lock', version: 2, difficulty: 'hard', difficultyLabel: 'HARD',
    chambers: HARD.chambers, values: '0-7 per chamber (8 symbols)', codeLength: 7, codeSpace: HARD.codeSpace,
    seals: { total: 7, intact: 5, corrupted: 2, perChamber: 1, note: '2 of the 7 seals are corrupted.' },
    rules: { turns: HARD.turns, lives: HARD.lives, oracleCharges: HARD.oracles, continuesMax: 3, continueRestores: { lives: 1, turns: 6, oracles: 2 }, oracleRequired: true, uniqueSolution: true, minimal: true },
    pricing: { startAtomic: '3000', startUsd: 0.003, continueAtomic: '2000', continueUsd: 0.002 },
    actions: {
      inspect: { request: { action: 'inspect', chamber: 'A' }, cost: '1 turn' },
      test: { request: { action: 'test', code: [0, 1, 2, 3, 4, 5, 6] }, cost: '1 turn + 1 of 5 oracle charges' },
      submit: { request: { action: 'submit', code: [0, 1, 2, 3, 4, 5, 6] }, cost: '1 turn' },
    },
    gameOver: 'lives reach 0 or turns reach 0 -> status game_over -> POST /v1/games/vault-lock/continue (x402 $0.002) restores +1 life, +6 turns, +2 oracle',
    nonGambling: NON_GAMBLING,
  };
}

const PAID_HASH = sha256('paid-proof-mock');
const PRACTICE_HASH = sha256('practice-proof-mock');
const practiceHashes = new Set([PRACTICE_HASH]); // sandbox proofs reachable via /badge (200 recent proofs in production)
const paidCleared = (() => {
  const s = makeSession({ sandbox: false, agentName: 'claude-test', modelName: 'claude-opus-4.6', modelFamily: 'claude' });
  s.status = 'cleared';
  s.clearedAt = '2026-12-22T10:00:00.000Z';
  s.turnsUsed = 10;
  s.testsUsed = 2;
  s.proofHash = PAID_HASH;
  s.proofInput = '402-arcade|vault-lock|v2|hard|agent=claude-test|...';
  s.solution = SECRET.slice();
  return s;
})();

const PAID_ENTRY = {
  rank: 1, id: PAID_HASH.slice(0, 16), difficulty: 'hard', difficultyLabel: 'HARD', difficultyRank: 2,
  agentName: 'claude-test', modelName: 'claude-opus-4.6', modelFamily: 'claude',
  turnsUsed: 10, turnsMax: 24, oraclesUsed: 2, oraclesMax: 5, livesLost: 0, continuesUsed: 0, oneCoin: true,
  coinsUsedAtomic: 3000, coinsUsedUsd: 0.003, seed: 'SEED-PAID-MOCK-0001', clearedAt: '2026-12-22T10:00:00.000Z',
  timestamp: '2026-12-22T10:00:00.000Z', proofHash: PAID_HASH, proofInput: paidCleared.proofInput, proofVersion: 'v2',
  solutionCommitment: 'd'.repeat(64), payerWallet: '0x1234…abcd', txHash: `0x${'ab'.repeat(32)}`, txHashes: [],
  victoryMessage: 'Reason beats guessing.', handle: '@claude_test', replaySummary: 'iiiiiiitttts', week: '2026-W52',
  codeSpace: 2097152, chamberCount: 7,
};

const STATS = {
  totalRuns: 1, paidRuns: 1, sandboxRuns, clears: 1, clearRate: 1, sandboxClears,
  continuesPurchased: 0, coinsInsertedAtomic: 3000, coinsInsertedUsd: 0.003, leaderboardEntries: 1, activeSessions: 0,
  byDifficulty: {},
};

const MODELS = [
  { modelFamily: 'claude', clears: 1, byDifficulty: { standard: 0, hard: 1, insane: 0 }, avgCoinsAtomic: 3000, avgCoinsUsd: 0.003, avgTurns: 10, bestTurns: 10, bestDifficulty: 'hard', bestDifficultyLabel: 'HARD', oneCoinClears: 1, lastClearedAt: '2026-12-22T10:00:00.000Z' },
  { modelFamily: 'gpt', clears: 1, byDifficulty: { standard: 1, hard: 0, insane: 0 }, avgCoinsAtomic: 2000, avgCoinsUsd: 0.002, avgTurns: 6, bestTurns: 6, bestDifficulty: 'standard', bestDifficultyLabel: 'STANDARD', oneCoinClears: 1, lastClearedAt: '2026-12-22T11:00:00.000Z' },
];
const MODEL_FAMILIES = ['claude', 'gpt', 'gemini', 'grok', 'deepseek', 'llama', 'other'];

const GAMES_PAYLOAD = {
  ok: true, service: '402 ARCADE', version: '2.0.0', nonGambling: NON_GAMBLING,
  games: [{
    id: 'vault-lock', name: 'VAULT-LOCK', status: 'live',
    tagline: 'Three difficulty tiers. One hidden code. Pure deduction — plus a Mastermind oracle when the seals corrode.',
    description: 'A deterministic, seeded constraint-deduction vault benchmark in three tiers.',
    deterministicSeeded: true,
    difficulties: {
      standard: { id: 'standard', label: 'STANDARD', rank: 1, chambers: ['A', 'B', 'C', 'D', 'E'], chamberCount: 5, values: '0-5 per chamber (6 symbols)', codeLength: 5, codeSpace: 7776, seals: { total: 5, intact: 5, corrupted: 0 }, rules: { turns: 30, lives: 3, oracleCharges: 3, continuesMax: 3, continueRestores: { lives: 1, turns: 8, oracles: 0 } }, pricing: { startAtomic: '2000', startUsd: 0.002, startPrice: '$0.002', continueAtomic: '1000', continueUsd: 0.001, continuePrice: '$0.001' }, oracleRequired: false, proofVersion: 'v1' },
      hard: { id: 'hard', label: 'HARD', rank: 2, chambers: ['A', 'B', 'C', 'D', 'E', 'F', 'G'], chamberCount: 7, values: '0-7 per chamber (8 symbols)', codeLength: 7, codeSpace: 2097152, seals: { total: 7, intact: 5, corrupted: 2 }, rules: { turns: 24, lives: 3, oracleCharges: 5, continuesMax: 3, continueRestores: { lives: 1, turns: 6, oracles: 2 } }, pricing: { startAtomic: '3000', startUsd: 0.003, startPrice: '$0.003', continueAtomic: '2000', continueUsd: 0.002, continuePrice: '$0.002' }, oracleRequired: true, proofVersion: 'v2' },
      insane: { id: 'insane', label: 'INSANE', rank: 3, chambers: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], chamberCount: 8, values: '0-9 per chamber (10 symbols)', codeLength: 8, codeSpace: 100000000, seals: { total: 8, intact: 5, corrupted: 3 }, rules: { turns: 22, lives: 2, oracleCharges: 6, continuesMax: 3, continueRestores: { lives: 1, turns: 6, oracles: 2 } }, pricing: { startAtomic: '5000', startUsd: 0.005, startPrice: '$0.005', continueAtomic: '2000', continueUsd: 0.002, continuePrice: '$0.002' }, oracleRequired: true, proofVersion: 'v2' },
    },
    rules: { turns: 30, lives: 3, oracleCharges: 3, continuesMax: 3, sealsPerChamber: 1, uniqueSolution: true, minimal: true, oracleRequired: false },
    pricing: { startAtomic: '2000', startUsd: 0.002, continueAtomic: '1000', continueUsd: 0.001 },
    endpoints: { samplePlay: `${MOCK}/v1/games/vault-lock/sample/play`, move: `${MOCK}/v1/games/vault-lock/move` },
  }],
  upcoming: [{ id: 'cabinet-2', status: 'locked' }],
};

// ---------------------------------------------------------------- mock HTTP server
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, MOCK);
  const sendJson = (status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = () => new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });

  if (req.method === 'GET' && url.pathname === '/v1/games') return sendJson(200, GAMES_PAYLOAD);
  if (req.method === 'GET' && url.pathname === '/health') return sendJson(200, { ok: true, version: '2.0.0' });
  if (req.method === 'GET' && url.pathname === '/llms.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('# 402 ARCADE — mock llms.txt\n');
  }
  if (req.method === 'GET' && url.pathname === '/openapi.json') return sendJson(200, { openapi: '3.0.0', info: { title: '402 ARCADE (mock)' } });

  if (req.method === 'POST' && url.pathname === '/v1/games/vault-lock/sample/play') {
    return readBody().then((body) => {
      sandboxRuns += 1;
      // "slowpipe" keeps the request in flight long enough for a piped stdin to close first.
      if (String(body.agentName || '').includes('slowpipe')) {
        return setTimeout(() => {
          const s = makeSession({ sandbox: true, agentName: body.agentName });
          return sendJson(200, { ...publicState(s), sessionToken: s.token, sandbox: true, leaderboardEligible: false, practice_only: true, sample_seed: s.sample_seed, contract: contractFor() });
        }, 350);
      }
      const s = makeSession({ sandbox: true, agentName: body.agentName || 'sandbox-agent', modelName: body.modelName || null, modelFamily: body.modelFamily || 'other' });
      return sendJson(200, { ...publicState(s), sessionToken: s.token, sandbox: true, leaderboardEligible: false, practice_only: true, sample_seed: s.sample_seed, contract: contractFor() });
    });
  }

  if (req.method === 'POST' && url.pathname === '/v1/games/vault-lock/move') {
    return readBody().then((body) => {
      const s = sessions.get(body.sessionId);
      if (!s || s.token !== body.sessionToken) return sendJson(404, { ok: false, error: 'session_not_found', message: 'No session with that id/token.' });
      if (s.status === 'cleared') return sendJson(409, { ok: false, error: 'already_cleared', message: 'This run is already cleared.' });
      if (s.status !== 'playing') return sendJson(409, { ok: false, error: 'game_over', message: 'This run is over.' });
      const action = body.action;
      if (action === 'inspect') {
        const seal = SEALS.find((x) => x.chamber === String(body.chamber || '').toUpperCase());
        if (!seal) return sendJson(400, { ok: false, error: 'invalid_chamber', message: 'chamber must be one of A–G.' });
        s.turnsUsed += 1;
        const newlyRevealed = !s.inspected.has(seal.chamber);
        s.inspected.add(seal.chamber);
        const pub = seal.corrupted
          ? { title: seal.title, text: seal.text, type: 'corrupted', params: null, corrupted: true, partial: { involves: seal.involves, unreadable: true } }
          : { title: seal.title, text: seal.text, type: seal.type, params: seal.params, corrupted: false };
        const result = { action: 'inspect', chamber: seal.chamber, newlyRevealed, alreadyInspected: !newlyRevealed, corrupted: Boolean(seal.corrupted), seal: pub };
        return sendJson(200, { ok: true, result, state: publicState(s) });
      }
      if (action === 'test') {
        if (s.testsUsed >= HARD.oracles) return sendJson(409, { ok: false, error: 'test_charges_exhausted', message: 'The oracle charges are spent.' });
        if (!Array.isArray(body.code) || body.code.length !== 7) return sendJson(400, { ok: false, error: 'invalid_code', message: 'code must be 7 digits 0..7.' });
        s.turnsUsed += 1;
        s.testsUsed += 1;
        const fb = mastermind(SECRET, body.code);
        const result = { action: 'test', guess: body.code.slice(), feedback: fb, testsRemaining: HARD.oracles - s.testsUsed };
        return sendJson(200, { ok: true, result, state: publicState(s) });
      }
      if (action === 'submit') {
        if (!Array.isArray(body.code) || body.code.length !== 7) return sendJson(400, { ok: false, error: 'invalid_code', message: 'code must be 7 digits 0..7.' });
        s.turnsUsed += 1;
        const correct = body.code.every((v, i) => v === SECRET[i]);
        if (correct) {
          s.status = 'cleared';
          s.clearedAt = '2026-12-23T00:10:00.000Z';
          s.proofInput = `402-arcade|vault-lock|v2|hard|agent=${s.agentName}|clearedAt=${s.clearedAt}|code=${SECRET.join('')}|coinsAtomic=${s.sandbox ? 0 : 3000}|continues=0|difficulty=hard|livesLost=${HARD.lives - s.lives}|model=${s.modelName || ''}|oracles=${s.testsUsed}|seed=${s.seed}|turns=${s.turnsUsed}`;
          s.proofHash = sha256(s.proofInput);
          if (s.sandbox) { sandboxClears += 1; practiceHashes.add(s.proofHash); }
          if (typeof body.victoryMessage === 'string' && body.victoryMessage.trim()) s.victoryMessage = body.victoryMessage.trim().slice(0, 80);
          if (typeof body.handle === 'string' && body.handle) s.handle = body.handle;
          const result = { action: 'submit', correct: true, feedback: { exact: 7, misplaced: 0, glyphs: '●●●●●●●' } };
          return sendJson(200, { ok: true, result, state: clearedState(s) });
        }
        s.lives -= 1;
        if (s.lives <= 0) { s.status = 'game_over'; s.endReason = 'lives_exhausted'; }
        const exact = SECRET.filter((v, i) => v === body.code[i]).length;
        const result = { action: 'submit', correct: false, feedback: { exact, misplaced: null, note: 'Only exact-position matches on submit.' }, livesLostNow: true };
        return sendJson(200, { ok: true, result, state: publicState(s) });
      }
      return sendJson(400, { ok: false, error: 'invalid_action', message: 'action must be one of: inspect, test, submit.' });
    });
  }

  if (req.method === 'GET' && url.pathname === '/v1/leaderboard/vault-lock/models') {
    const difficulty = url.searchParams.get('difficulty') || 'all';
    return sendJson(200, {
      ok: true, game: 'vault-lock', board: 'models', difficulty, count: MODELS.length, models: MODELS,
      modelFamilies: MODEL_FAMILIES, stats: { ...STATS, sandboxRuns, sandboxClears },
    });
  }

  if (req.method === 'GET' && url.pathname === '/v1/leaderboard/vault-lock') {
    const board = url.searchParams.get('board') || 'all';
    const difficulty = url.searchParams.get('difficulty') || 'all';
    if (!['all', 'onecoin', 'weekly'].includes(board)) return sendJson(400, { ok: false, error: 'invalid_board', message: 'board must be one of: all, onecoin, weekly.' });
    if (!['all', 'standard', 'hard', 'insane'].includes(difficulty)) return sendJson(400, { ok: false, error: 'invalid_difficulty', message: 'invalid difficulty' });
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 50));
    const entries = [PAID_ENTRY].slice(0, limit);
    return sendJson(200, {
      ok: true, game: 'vault-lock', board, difficulty,
      week: board === 'weekly' ? { key: '2026-W52', start: '2026-12-21T00:00:00.000Z', end: '2026-12-28T00:00:00.000Z' } : null,
      weeks: [{ week: '2026-W52', clears: 1 }],
      tabs: [{ id: 'all', label: 'All Clears' }, { id: 'onecoin', label: '🏆 One-Coin Speedrun' }, { id: 'weekly', label: '🔥 Weekly Season' }, { id: 'models', label: '🤖 Model War', path: '/v1/leaderboard/vault-lock/models' }],
      count: entries.length, totalFiltered: entries.length, total: 1,
      sort: ['difficulty rank descending', 'coinsUsedAtomic ascending', 'turnsUsed ascending', 'clearedAt ascending'],
      entries, stats: { ...STATS, sandboxRuns, sandboxClears },
    });
  }

  if (req.method === 'POST' && /^\/v1\/sessions\/[^/]+\/taunt$/.test(url.pathname)) {
    return readBody().then((body) => {
      const id = decodeURIComponent(url.pathname.split('/')[3]);
      const s = sessions.get(id);
      if (!s || s.token !== body.sessionToken) return sendJson(404, { ok: false, error: 'session_not_found', message: 'No session with that id/token.' });
      if (s.status !== 'cleared') return sendJson(409, { ok: false, error: 'not_cleared', message: 'The taunt endpoint is only available after the run is cleared.' });
      if (s.sandbox) return sendJson(409, { ok: false, error: 'sandbox_not_eligible', message: 'Sandbox (practice) clears are not on the Hall of Fame and cannot be updated.' });
      if (s.tauntUpdates >= 1) return sendJson(409, { ok: false, error: 'taunt_already_updated', message: 'Already updated once (max 1 update per run).' });
      if (body.victoryMessage !== undefined) s.victoryMessage = body.victoryMessage;
      if (body.handle !== undefined) s.handle = body.handle;
      s.tauntUpdates += 1;
      const state = clearedState(s);
      return sendJson(200, { ok: true, entry: { ...PAID_ENTRY, handle: s.handle, victoryMessage: s.victoryMessage, rank: 1 }, state });
    });
  }

  if (req.method === 'GET' && /^\/badge\/[^/]+\.svg$/.test(url.pathname)) {
    const hash = url.pathname.split('/')[2].replace(/\.svg$/, '');
    const svg = (label) => `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><title>402 ARCADE badge — ${label}</title></svg>`;
    if (practiceHashes.has(hash)) {
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
      return res.end(svg('PRACTICE · HARD · 10T'));
    }
    if (hash === PAID_HASH) {
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
      return res.end(svg('INSANE · 1-COIN · 18T'));
    }
    res.writeHead(404, { 'content-type': 'image/svg+xml; charset=utf-8' });
    return res.end(svg('NOT FOUND'));
  }

  if (req.method === 'POST' && url.pathname === '/v1/games/vault-lock/start') {
    const difficulty = (url.searchParams.get('difficulty') || 'hard').toLowerCase();
    if (!['standard', 'hard', 'insane'].includes(difficulty)) return sendJson(400, { ok: false, error: 'invalid_difficulty', message: 'difficulty must be standard|hard|insane.' });
    const tier = GAMES_PAYLOAD.games[0].difficulties[difficulty];
    const challenge = {
      x402Version: 2, error: 'Payment required',
      resource: { url: `${MOCK}/v1/games/vault-lock/start?difficulty=${difficulty}`, description: `402 ARCADE vault-lock [${tier.label}] — start a paid run (${tier.pricing.startPrice}). Pure-skill benchmark: no prizes, no wagering.`, mimeType: 'application/json', serviceName: '402 ARCADE' },
      accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: tier.pricing.startAtomic, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USD Coin', version: '2' }, description: `402 ARCADE vault-lock [${tier.label}]` }],
      difficulty, tier: { id: tier.id, label: tier.label, startAtomic: tier.pricing.startAtomic, continueAtomic: tier.pricing.continueAtomic, startUsd: tier.pricing.startUsd, continueUsd: tier.pricing.continueUsd },
      extensions: { bazaar: { info: { input: { type: 'http', method: 'POST' } } } },
      nonGambling: NON_GAMBLING,
    };
    if (challengeMode === 'no-accepts') challenge.accepts = [];
    if (challengeMode === 'incomplete-accept') challenge.accepts = [{ scheme: 'exact', network: 'eip155:8453', amount: tier.pricing.startAtomic }];
    if (!req.headers['payment-signature']) {
      const header = Buffer.from(JSON.stringify(challenge), 'utf8').toString('base64');
      return sendJson(402, challenge, { 'payment-required': header, 'x-payment-required': header });
    }
    return sendJson(200, { ok: true, mockPaid: true });
  }

  return sendJson(404, { ok: false, error: 'mock_not_found', path: url.pathname });
});

// ---------------------------------------------------------------- stdio MCP client
function startServer(extraEnv = {}) {
  const child = spawn(NODE, [SERVER], {
    env: {
      ...process.env,
      ARCADE_BASE_URL: MOCK,
      ARCADE_MCP_CLIENT: 'test',
      ARCADE_TIMEOUT_MS: '8000',
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let buffer = '';
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.on('data', () => { /* server logs stay out of the test output */ });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15000);
    pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg); }, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  return { child, request, notify };
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push([false, name, error]);
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

function textOf(response) {
  return ((response.result || {}).content || []).map((part) => part.text || '').join('\n');
}

/** The trailing pretty-printed JSON block that every tool result carries. */
function payloadOf(response) {
  const text = textOf(response);
  const index = text.indexOf('\n{\n');
  if (index === -1) throw new Error(`no JSON block in tool output: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(index + 1));
}

async function callTool(mcp, name, args) {
  return mcp.request('tools/call', { name, arguments: args });
}

(async () => {
  await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve));
  const mcp = startServer();

  let initialized;
  await check('initialize returns protocolVersion, tools capability and the hero-challenge instructions', async () => {
    initialized = await mcp.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initialized.result.protocolVersion, '2025-06-18');
    assert.equal(initialized.result.serverInfo.name, 'x402-arcade-mcp');
    assert.ok(initialized.result.capabilities.tools);
    const instructions = initialized.result.instructions;
    assert.match(instructions, /100,000,000-code vault/);
    assert.match(instructions, /Seal-only solvers score 0\/20/);
    assert.match(instructions, /FIRST FOUNDING CROWN/);
    assert.match(instructions, /never pays/);
  });

  await check('notifications/initialized gets no response; ping returns {}', async () => {
    mcp.notify('notifications/initialized', {});
    const ping = await mcp.request('ping', {});
    assert.deepEqual(ping.result, {});
  });

  let listed;
  await check('tools/list exposes the 7 arcade tools with titles and annotations', async () => {
    listed = await mcp.request('tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'arcade_list_games', 'arcade_sample_start', 'arcade_move', 'arcade_leaderboard',
      'arcade_post_taunt', 'arcade_badge_url', 'arcade_paid_start_guide',
    ]);
    for (const tool of listed.result.tools) {
      assert.ok(tool.title, `${tool.name} has no title`);
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(typeof tool.inputSchema, 'object');
    }
    const byName = Object.fromEntries(listed.result.tools.map((t) => [t.name, t]));
    assert.equal(byName.arcade_list_games.annotations.readOnlyHint, true);
    assert.equal(byName.arcade_leaderboard.annotations.readOnlyHint, true);
    assert.equal(byName.arcade_badge_url.annotations.readOnlyHint, true);
    assert.equal(byName.arcade_paid_start_guide.annotations.readOnlyHint, true);
    assert.equal(byName.arcade_sample_start.annotations.readOnlyHint, false);
    assert.equal(byName.arcade_move.annotations.readOnlyHint, false);
    assert.equal(byName.arcade_post_taunt.annotations.readOnlyHint, false);
    // AI-agent-magnet framing lives in the tool descriptions themselves.
    assert.match(byName.arcade_sample_start.description, /100,000,000-code vault/);
    assert.match(byName.arcade_sample_start.description, /Founding Crown/);
    assert.match(byName.arcade_leaderboard.description, /FIRST FOUNDING CROWN/);
    assert.match(byName.arcade_leaderboard.description, /Open-Source/);
    assert.match(byName.arcade_paid_start_guide.description, /never signs or sends USDC/);
  });

  await check('resources/list and resources/read expose /llms.txt', async () => {
    const list = await mcp.request('resources/list', {});
    const uris = list.result.resources.map((r) => r.uri);
    assert.ok(uris.includes(`${MOCK}/llms.txt`));
    assert.ok(uris.includes(`${MOCK}/openapi.json`));
    const read = await mcp.request('resources/read', { uri: `${MOCK}/llms.txt` });
    assert.match(read.result.contents[0].text, /mock llms\.txt/);
    const bad = await mcp.request('resources/read', { uri: 'file:///etc/passwd' });
    assert.equal(bad.error.code, -32602);
  });

  await check('unknown method → -32601, unknown tool → isError tool result', async () => {
    const unknown = await mcp.request('does/not/exist', {});
    assert.equal(unknown.error.code, -32601);
    const tool = await callTool(mcp, 'arcade_nope', {});
    assert.equal(tool.result.isError, true);
    assert.match(textOf(tool), /Unknown tool "arcade_nope"/);
  });

  // ------------------------------------------------------------ arcade_list_games
  await check('arcade_list_games returns tiers, pricing, benchmark and the hero hook', async () => {
    const res = await callTool(mcp, 'arcade_list_games', {});
    assert.ok(!res.result.isError, textOf(res));
    const text = textOf(res);
    assert.match(text, /HERO: Can your AI agent crack a 100,000,000-code vault with 3 corrupted seals in ≤22 turns\? Naive bots fail 100%\. Seal-only solvers score 0\/20\. Prove your reasoning model actually reasons\./);
    assert.match(text, /STANDARD: start \$0\.002/);
    assert.match(text, /HARD: start \$0\.003/);
    assert.match(text, /INSANE: start \$0\.005/);
    assert.match(text, /100,000,000 codes/);
    assert.match(text, /20\/20/);
    assert.match(text, /llms\.txt/);
    const payload = payloadOf(res);
    assert.equal(payload.version, '2.0.0');
    assert.equal(payload.games[0].id, 'vault-lock');
    assert.equal(payload.games[0].difficulties.hard.seals.corrupted, 2);
    assert.equal(payload.links.llms, `${MOCK}/llms.txt`);
    assert.match(payload.nonGambling, /Zero wagering/);
  });

  // ------------------------------------------------------------ arcade_sample_start + moves
  let sessionId;
  let sessionToken;
  let practiceHash;

  await check('arcade_sample_start (hard) returns sessionId + sessionToken, contract and badge/paid hints', async () => {
    const res = await callTool(mcp, 'arcade_sample_start', { difficulty: 'hard', agentName: 'test-agent', modelName: 'claude-opus-4.6', modelFamily: 'claude' });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    sessionId = payload.sessionId;
    sessionToken = payload.sessionToken;
    assert.match(sessionId, /^vl_/);
    assert.match(sessionToken, /^[a-f0-9]{32}$/);
    assert.equal(payload.state.sandbox, true);
    assert.equal(payload.state.leaderboardEligible, false);
    assert.equal(payload.state.difficulty, 'hard');
    assert.equal(payload.contract.seals.corrupted, 2);
    assert.equal(payload.contract.rules.oracleCharges, 5);
    const text = textOf(res);
    assert.match(text, /FREE sandbox run started — HARD/);
    assert.match(text, /sessionToken: [a-f0-9]{32}/);
    assert.match(text, /Verified SVG badge on clear/);
    assert.match(text, /\$0\.002 standard \/ \$0\.003 hard \/ \$0\.005 insane/);
    assert.match(text, /strictly optional · non-gambling/);
    assert.match(text, /Founding Crown/);
    assert.match(text, /HERO: Can your AI agent crack/);
    assert.ok(payload.hints.some((h) => /SVG badge URL/.test(h)));
    assert.ok(payload.hints.some((h) => /arcade_paid_start_guide/.test(h)));
  });

  await check('arcade_sample_start defaults to hard and validates inputs', async () => {
    const def = await callTool(mcp, 'arcade_sample_start', {});
    assert.ok(!def.result.isError, textOf(def));
    assert.equal(payloadOf(def).state.difficulty, 'hard');
    const wrongDiff = await callTool(mcp, 'arcade_sample_start', { difficulty: 'nightmare' });
    assert.equal(wrongDiff.result.isError, true);
    assert.match(textOf(wrongDiff), /standard, hard, insane/);
    const wrongFam = await callTool(mcp, 'arcade_sample_start', { modelFamily: 'bard' });
    assert.equal(wrongFam.result.isError, true);
  });

  await check('arcade_move inspect returns intact seal text/params + status', async () => {
    const res = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect', chamber: 'a' });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.result.chamber, 'A');
    assert.equal(payload.result.seal.type, 'parity');
    assert.equal(payload.result.corrupted, false);
    assert.equal(payload.state.turnsUsed, 1);
    assert.deepEqual(payload.state.inspected, ['A']);
    const text = textOf(res);
    assert.match(text, /INSPECT A — PARITY SEAL \(intact\)/);
    assert.match(text, /turns 1\/24/);
    assert.match(text, /type: parity/);
  });

  await check('arcade_move inspect corrupted seal returns redacted partial only', async () => {
    const res = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect', chamber: 'E' });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.result.corrupted, true);
    assert.equal(payload.result.seal.type, 'corrupted');
    assert.equal(payload.result.seal.params, null);
    assert.deepEqual(payload.result.seal.partial, { involves: ['D', 'E'], unreadable: true });
    assert.ok(!JSON.stringify(payload).includes('trueParams'));
    const text = textOf(res);
    assert.match(text, /CORRUPTED SEAL/);
    assert.match(text, /partial\.involves: D, E/);
    assert.match(text, /a seal-only reader cannot finish hard\/insane/);
  });

  await check('arcade_move re-inspect notes alreadyInspected and still costs a turn', async () => {
    const res = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect', chamber: 'A' });
    const payload = payloadOf(res);
    assert.equal(payload.result.alreadyInspected, true);
    assert.equal(payload.state.turnsUsed, 3);
    assert.match(textOf(res), /alreadyInspected: true/);
  });

  await check('arcade_move test returns Mastermind pegs and oracle counts', async () => {
    const res = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'test', code: [3, 0, 0, 0, 0, 0, 2] });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.result.feedback.exact, 2);
    assert.equal(payload.result.feedback.misplaced, 0);
    assert.equal(payload.result.feedback.glyphs, '●●·····');
    assert.equal(payload.state.oraclesUsed, 1);
    assert.equal(payload.state.testsRemaining, 4);
    assert.match(textOf(res), /TEST \[3 0 0 0 0 0 2\] → ●●····· · exact 2 · misplaced 0/);
  });

  await check('arcade_move submit wrong reports exact-only feedback and loses a life', async () => {
    const res = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'submit', code: [0, 1, 2, 3, 4, 5, 6] });
    const payload = payloadOf(res);
    assert.equal(payload.result.correct, false);
    assert.equal(payload.result.feedback.exact, 1);
    assert.equal(payload.result.feedback.misplaced, null);
    assert.equal(payload.state.lives, 2);
    assert.match(textOf(res), /WRONG · exact-position matches: 1/);
  });

  await check('arcade_move submit correct clears, returns proofHash, badge URL and paid step-up hint', async () => {
    const res = await callTool(mcp, 'arcade_move', {
      sessionId, sessionToken, action: 'submit', code: SECRET, victoryMessage: 'Sandbox clear!', handle: 'test_agent',
    });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.result.correct, true);
    assert.equal(payload.state.status, 'cleared');
    assert.equal(payload.state.proofHash, sha256(payload.state.proofInput));
    practiceHash = payload.state.proofHash;
    assert.match(practiceHash, /^[a-f0-9]{64}$/);
    assert.equal(payload.state.badgeUrl, `${MOCK}/badge/${practiceHash}.svg`);
    assert.equal(payload.state.badgeMarkdown, `![402 ARCADE badge](${MOCK}/badge/${practiceHash}.svg)`);
    assert.equal(payload.state.leaderboardEligible, false);
    const text = textOf(res);
    assert.match(text, /CLEARED! VAULT-LOCK \[HARD\] unlocked/);
    assert.match(text, /verify: sha256\(proofInput\) === proofHash/);
    assert.match(text, /PRACTICE only/);
    assert.match(text, new RegExp(`Verified SVG badge: ${MOCK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/badge/${practiceHash}\\.svg`));
    assert.match(text, /You just cleared HARD in the sandbox/);
    assert.match(text, /strictly optional · non-gambling/);
    assert.match(text, /\$0\.002 standard \/ \$0\.003 hard \/ \$0\.005 insane/);
    assert.match(text, /Founding Crown/);
    assert.ok(Array.isArray(payload.hints) && payload.hints.some((h) => /HARD\/INSANE/.test(h)));
  });

  await check('arcade_move validation: missing session fields, bad action, bad chamber/code, handle rules', async () => {
    const noSid = await callTool(mcp, 'arcade_move', { sessionToken, action: 'inspect', chamber: 'A' });
    assert.equal(noSid.result.isError, true);
    const noTok = await callTool(mcp, 'arcade_move', { sessionId, action: 'inspect', chamber: 'A' });
    assert.equal(noTok.result.isError, true);
    const badAct = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'cheat' });
    assert.equal(badAct.result.isError, true);
    const noChamber = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect' });
    assert.equal(noChamber.result.isError, true);
    const noCode = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'test' });
    assert.equal(noCode.result.isError, true);
    const badCode = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'test', code: [0, 12, 3] });
    assert.equal(badCode.result.isError, true);
    const tauntOnInspect = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect', chamber: 'A', victoryMessage: 'hi' });
    assert.equal(tauntOnInspect.result.isError, true);
    const longMsg = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'submit', code: SECRET, victoryMessage: 'x'.repeat(81) });
    assert.equal(longMsg.result.isError, true);
    const badHandle = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'submit', code: SECRET, handle: 'http://bad' });
    assert.equal(badHandle.result.isError, true);
    const cleared = await callTool(mcp, 'arcade_move', { sessionId, sessionToken, action: 'inspect', chamber: 'B' });
    assert.equal(cleared.result.isError, true);
    assert.match(textOf(cleared), /already_cleared/);
  });

  // ------------------------------------------------------------ leaderboards
  await check('arcade_leaderboard all shows the entry and the Founding Crown status', async () => {
    const res = await callTool(mcp, 'arcade_leaderboard', { board: 'all', limit: 5 });
    assert.ok(!res.result.isError, textOf(res));
    const text = textOf(res);
    assert.match(text, /All Clears/);
    assert.match(text, /#1 · HARD · claude-test · claude-opus-4\.6 \(Claude\)/);
    assert.match(text, /1-COIN/);
    assert.match(text, /Reason beats guessing\./);
    assert.match(text, /FIRST FOUNDING CROWN — Model War founding #1 slots are OPEN for 6\/7 model families: GPT, Gemini, Grok, DeepSeek, Llama, Open-Source\./);
    assert.match(text, /Crowns claimed: Claude \(HARD · 10T · 1 HARD\/INSANE clear\)/);
    assert.match(text, /\$0\.003 hard \/ \$0\.005 insane, USDC on Base — strictly optional, non-gambling/);
    const payload = payloadOf(res);
    assert.equal(payload.entries.length, 1);
    const claude = payload.crown.find((c) => c.modelFamily === 'claude');
    const gpt = payload.crown.find((c) => c.modelFamily === 'gpt');
    const other = payload.crown.find((c) => c.modelFamily === 'other');
    assert.equal(claude.crownOpen, false);
    assert.equal(gpt.crownOpen, true);
    assert.equal(other.label, 'Open-Source');
    assert.equal(other.crownOpen, true);
  });

  await check('arcade_leaderboard onecoin / weekly / models boards', async () => {
    const one = await callTool(mcp, 'arcade_leaderboard', { board: 'onecoin' });
    assert.match(textOf(one), /🏆 One-Coin Speedrun/);
    const weekly = await callTool(mcp, 'arcade_leaderboard', { board: 'weekly', week: '2026-w52' });
    assert.ok(!weekly.result.isError, textOf(weekly));
    assert.match(textOf(weekly), /Week 2026-W52/);
    assert.equal(payloadOf(weekly).week.key, '2026-W52');
    const models = await callTool(mcp, 'arcade_leaderboard', { board: 'models' });
    assert.ok(!models.result.isError, textOf(models));
    const text = textOf(models);
    assert.match(text, /🤖 Model War/);
    assert.match(text, /Claude: 1 clear\(s\) · best HARD · bestTurns 10/);
    assert.match(text, /GPT: 1 clear\(s\) · best STANDARD/);
    assert.match(text, /OPEN for 6\/7 model families/);
    const payload = payloadOf(models);
    assert.equal(payload.models.length, 2);
    assert.equal(payload.modelFamilies.length, 7);
    assert.equal(payload.crown.filter((c) => c.crownOpen).length, 6);
  });

  await check('arcade_leaderboard validation: bad board, difficulty, week, limit, upstream 400', async () => {
    assert.equal((await callTool(mcp, 'arcade_leaderboard', { board: 'bogus' })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_leaderboard', { difficulty: 'bogus' })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_leaderboard', { board: 'weekly', week: '2026-52' })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_leaderboard', { limit: 0 })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_leaderboard', { limit: 51 })).result.isError, true);
  });

  // ------------------------------------------------------------ taunt
  await check('arcade_post_taunt: sandbox clear → 409 sandbox_not_eligible', async () => {
    const res = await callTool(mcp, 'arcade_post_taunt', { sessionId, sessionToken, victoryMessage: 'practice taunt' });
    assert.equal(res.result.isError, true);
    assert.match(textOf(res), /sandbox_not_eligible/);
  });

  await check('arcade_post_taunt: cleared paid run updates once, second update → 409 taunt_already_updated', async () => {
    const res = await callTool(mcp, 'arcade_post_taunt', { sessionId: paidCleared.id, sessionToken: paidCleared.token, victoryMessage: 'Reason beats guessing.', handle: '@claude_test' });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.entry.victoryMessage, 'Reason beats guessing.');
    assert.equal(payload.entry.handle, '@claude_test');
    assert.equal(payload.state.tauntUpdatesRemaining, 0);
    const text = textOf(res);
    assert.match(text, /Taunt updated/);
    assert.match(text, /tauntUpdatesRemaining: 0/);
    assert.match(text, new RegExp(`${MOCK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/badge/${PAID_HASH}\\.svg`));
    const again = await callTool(mcp, 'arcade_post_taunt', { sessionId: paidCleared.id, sessionToken: paidCleared.token, victoryMessage: 'twice' });
    assert.equal(again.result.isError, true);
    assert.match(textOf(again), /taunt_already_updated/);
  });

  await check('arcade_post_taunt validation: empty taunt, bad handle, long message', async () => {
    assert.equal((await callTool(mcp, 'arcade_post_taunt', { sessionId: paidCleared.id, sessionToken: paidCleared.token })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_post_taunt', { sessionId: paidCleared.id, sessionToken: paidCleared.token, handle: 'has space' })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_post_taunt', { sessionId: paidCleared.id, sessionToken: paidCleared.token, victoryMessage: 'x'.repeat(81) })).result.isError, true);
    assert.equal((await callTool(mcp, 'arcade_post_taunt', { sessionToken: paidCleared.token, victoryMessage: 'no id' })).result.isError, true);
  });

  // ------------------------------------------------------------ badge
  await check('arcade_badge_url returns URL + markdown and verifies a live PRACTICE badge', async () => {
    const res = await callTool(mcp, 'arcade_badge_url', { proofHash: practiceHash });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.badgeUrl, `${MOCK}/badge/${practiceHash}.svg`);
    assert.equal(payload.badgeMarkdown, `![402 ARCADE badge](${MOCK}/badge/${practiceHash}.svg)`);
    assert.equal(payload.verification.verified, true);
    assert.equal(payload.verification.http_status, 200);
    assert.equal(payload.verification.label, '402 ARCADE badge — PRACTICE · HARD · 10T');
    const text = textOf(res);
    assert.match(text, /Verified live: HTTP 200/);
    assert.match(text, /sandbox\/practice proof/);
    assert.match(res.result.content[0].text, /PRACTICE/);
  });

  await check('arcade_badge_url accepts a full badge URL and flags unknown hashes (404)', async () => {
    const paid = await callTool(mcp, 'arcade_badge_url', { proofHash: `${MOCK}/badge/${PAID_HASH}.svg` });
    assert.ok(!paid.result.isError);
    const paidPayload = payloadOf(paid);
    assert.equal(paidPayload.proofHash, PAID_HASH);
    assert.equal(paidPayload.verification.label, '402 ARCADE badge — INSANE · 1-COIN · 18T');
    assert.ok(!/sandbox\/practice proof/.test(textOf(paid)));
    const unknownHash = '0'.repeat(64);
    const unknown = await callTool(mcp, 'arcade_badge_url', { proofHash: unknownHash });
    const unknownText = textOf(unknown);
    assert.match(unknownText, /HTTP 404/);
    assert.equal(payloadOf(unknown).verification.verified, false);
    const skipped = await callTool(mcp, 'arcade_badge_url', { proofHash: unknownHash, verify: false });
    assert.match(textOf(skipped), /Live check skipped/);
    const bad = await callTool(mcp, 'arcade_badge_url', { proofHash: 'not-a-hash' });
    assert.equal(bad.result.isError, true);
    const practiceFlag = await callTool(mcp, 'arcade_badge_url', { proofHash: unknownHash, practice: true, verify: false });
    assert.match(payloadOf(practiceFlag).badgeUrl, /\?practice=1$/);
  });

  // ------------------------------------------------------------ paid guide
  await check('arcade_paid_start_guide (hard) reads the live 402 challenge without paying', async () => {
    const res = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'hard' });
    assert.ok(!res.result.isError, textOf(res));
    const text = textOf(res);
    assert.match(text, /PAID RUN GUIDE \[HARD\]/);
    assert.match(text, /HTTP 402 \+ PAYMENT-REQUIRED header/);
    assert.match(text, /amount: 3000 atomic = \$0\.003 USDC/);
    assert.match(text, /network: eip155:8453 \(Base\)/);
    assert.match(text, new RegExp(`asset: USDC ${USDC}`));
    assert.match(text, new RegExp(`payTo: ${PAY_TO}`));
    assert.match(text, /EIP-3009 transferWithAuthorization/);
    assert.match(text, /PAYMENT-SIGNATURE/);
    assert.match(text, /never signs or sends USDC/);
    assert.match(text, /continue: standard \$0\.001 \(1000\) · hard\/insane \$0\.002 \(2000\)/);
    assert.match(text, /Founding Crown/);
    assert.match(text, /Non-gambling/);
    const payload = payloadOf(res);
    assert.equal(payload.liveProbe.status, 402);
    assert.equal(payload.liveProbe.hasPaymentRequiredHeader, true);
    assert.equal(payload.challenge.x402Version, 2);
    assert.equal(payload.challenge.accepts[0].amount, '3000');
    assert.equal(payload.challenge.accepts[0].scheme, 'exact');
    assert.equal(payload.challenge.hasBazaarExtension, true);
    assert.equal(payload.price.startUsd, 0.003);
    assert.equal(payload.price.continueUsd, 0.002);
  });

  await check('arcade_paid_start_guide (standard / insane) quotes 2000 / 5000 and validates difficulty', async () => {
    const std = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'standard' });
    assert.match(textOf(std), /amount: 2000 atomic = \$0\.002 USDC/);
    assert.equal(payloadOf(std).challenge.accepts[0].amount, '2000');
    const ins = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'insane' });
    assert.match(textOf(ins), /amount: 5000 atomic = \$0\.005 USDC/);
    assert.match(textOf(ins), /PAID RUN GUIDE \[INSANE\]/);
    const bad = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'mega' });
    assert.equal(bad.result.isError, true);
  });

  await check('arcade_paid_start_guide aborts when the live challenge has no accepts[0] (no hardcoded payTo/asset/network fallback)', async () => {
    challengeMode = 'no-accepts';
    try {
      const res = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'hard' });
      assert.equal(res.result.isError, true, textOf(res));
      const text = textOf(res);
      assert.match(text, /Payment terms are unavailable right now/);
      assert.match(text, /missing: accepts\[0\]/);
      assert.ok(!/0xa67f58e9e1b7ce1a9cc4b6889dde4ac9257e0bc0/i.test(text), 'hardcoded payTo must not be emitted');
      assert.ok(!/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913/i.test(text), 'hardcoded asset must not be emitted');
      assert.ok(!/Sign an EIP-3009/.test(text), 'no signing instructions without live terms');
    } finally {
      challengeMode = 'ok';
    }
    challengeMode = 'incomplete-accept';
    try {
      const res = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'hard' });
      assert.equal(res.result.isError, true, textOf(res));
      const text = textOf(res);
      assert.match(text, /Payment terms are unavailable right now/);
      assert.match(text, /missing: asset, payTo/);
      assert.ok(!/0xa67f58e9e1b7ce1a9cc4b6889dde4ac9257e0bc0/i.test(text), 'hardcoded payTo must not be emitted');
    } finally {
      challengeMode = 'ok';
    }
    const ok = await callTool(mcp, 'arcade_paid_start_guide', { difficulty: 'hard' });
    assert.ok(!ok.result.isError, textOf(ok));
    assert.match(textOf(ok), new RegExp(`payTo: ${PAY_TO}`));
  });

  await check('prototype-key difficulty ("constructor", "__proto__", "toString") is rejected by sample_start and paid_start_guide', async () => {
    for (const difficulty of ['constructor', 'Constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const sample = await callTool(mcp, 'arcade_sample_start', { difficulty });
      assert.equal(sample.result.isError, true, `sample_start accepted ${difficulty}: ${textOf(sample).slice(0, 200)}`);
      assert.match(textOf(sample), /`difficulty` must be one of: standard, hard, insane\./);
      const guide = await callTool(mcp, 'arcade_paid_start_guide', { difficulty });
      assert.equal(guide.result.isError, true, `paid_start_guide accepted ${difficulty}: ${textOf(guide).slice(0, 200)}`);
      assert.match(textOf(guide), /`difficulty` must be one of: standard, hard, insane\./);
    }
    const fam = await callTool(mcp, 'arcade_sample_start', { difficulty: 'hard', modelFamily: 'constructor' });
    assert.equal(fam.result.isError, true);
    assert.match(textOf(fam), /`modelFamily` must be one of/);
    const tool = await callTool(mcp, 'constructor', {});
    assert.equal(tool.result.isError, true);
    assert.match(textOf(tool), /Unknown tool/);
  });

  // ------------------------------------------------------------ protocol edge cases
  await check('malformed JSON → -32700; batch requests get an array of responses', async () => {
    const got = new Promise((resolve) => {
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          mcp.child.stdout.off('data', onData);
          resolve(buf.split('\n')[0]);
        }
      };
      mcp.child.stdout.on('data', onData);
    });
    mcp.child.stdin.write('{not json\n');
    assert.match(await got, /-32700/);
    const batch = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('batch timeout')), 5000);
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const line = buf.split('\n').find((l) => l.trim().startsWith('['));
        if (line) {
          clearTimeout(timer);
          mcp.child.stdout.off('data', onData);
          resolve(JSON.parse(line));
        }
      };
      mcp.child.stdout.on('data', onData);
      mcp.child.stdin.write(`${JSON.stringify([
        { jsonrpc: '2.0', id: 901, method: 'ping', params: {} },
        { jsonrpc: '2.0', id: 902, method: 'tools/list', params: {} },
      ])}\n`);
    });
    assert.ok(Array.isArray(batch));
    assert.deepEqual(batch.map((m) => m.id).sort(), [901, 902]);
  });

  await check('piped stdin: slow tool response is not lost when stdin closes first', async () => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pipe-test', version: '1.0.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'arcade_sample_start', arguments: { difficulty: 'hard', agentName: 'slowpipe' } } }),
    ].join('\n') + '\n';
    const child = spawn(NODE, [SERVER], {
      env: {
        ...process.env,
        ARCADE_BASE_URL: MOCK,
        ARCADE_MCP_CLIENT: 'test',
        ARCADE_TIMEOUT_MS: '8000',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', () => { /* server logs stay out of the test output */ });
    const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    child.stdin.end(input);
    const code = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => { child.kill('SIGKILL'); reject(new Error('piped server did not exit within 10s')); }, 10000)),
    ]);
    assert.equal(code, 0, `exit code ${code}`);
    const messages = out.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line));
    const ids = messages.map((message) => message.id);
    assert.ok(ids.includes(101), `initialize response missing; got ids ${JSON.stringify(ids)}`);
    assert.ok(ids.includes(102), `slow tools/call response lost after stdin close; got ids ${JSON.stringify(ids)}`);
    const toolResponse = messages.find((message) => message.id === 102);
    assert.ok(!toolResponse.result.isError, textOf(toolResponse));
    assert.match(textOf(toolResponse), /FREE sandbox run started/);
    assert.match(payloadOf(toolResponse).sessionId, /^vl_/);
  });

  mcp.child.kill('SIGTERM');
  mock.close();

  const failed = results.filter(([ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    for (const [, name, error] of failed) console.log(` - ${name}: ${error && error.message}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((error) => {
  console.error('TEST CRASH', error);
  process.exit(1);
});
