#!/usr/bin/env node
'use strict';
/**
 * Live smoke test for x402-arcade-mcp.
 *
 * Spawns the real MCP server over stdio (default ARCADE_BASE_URL =
 * https://hub.celldc.top/apps/x402-arcade) and plays the FREE sandbox puzzles
 * end-to-end through the MCP tools only:
 *
 *   initialize · tools/list · arcade_list_games · arcade_leaderboard (all + models)
 *   arcade_sample_start (standard, hard, insane) · arcade_move (inspect · test · submit)
 *   arcade_badge_url (200 PRACTICE + 404 unknown) · arcade_paid_start_guide (402 probe)
 *   arcade_post_taunt on a sandbox clear (expected 409 sandbox_not_eligible)
 *
 * The solver is the same CSP + entropy-greedy oracle strategy the benchmark used:
 * inspect every seal, filter the parity subspace by the intact seals, spend `test`
 * probes that split the remaining candidates most evenly, then submit the survivor.
 *
 *   node tests/live.test.js            (or: npm run test:live)
 *   ARCADE_LIVE_TIERS=hard node tests/live.test.js
 *
 * No USDC is spent: sandbox runs are free and never touch the paid Hall of Fame.
 */
const path = require('node:path');
const { spawn } = require('node:child_process');
const assert = require('node:assert');

const NODE = process.execPath;
const SERVER = path.join(__dirname, '..', 'index.js');
const BASE = (process.env.ARCADE_BASE_URL || 'https://hub.celldc.top/apps/x402-arcade').replace(/\/+$/, '');
const TIERS = (process.env.ARCADE_LIVE_TIERS || 'standard,hard,insane').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);

// ---------------------------------------------------------------- stdio MCP client
function startServer() {
  const child = spawn(NODE, [SERVER], {
    env: { ...process.env, ARCADE_BASE_URL: BASE, ARCADE_MCP_CLIENT: 'live-test', ARCADE_TIMEOUT_MS: '30000' },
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
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 45000);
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

function payloadOf(response) {
  const text = textOf(response);
  const index = text.indexOf('\n{\n');
  if (index === -1) throw new Error(`no JSON block in tool output: ${text.slice(0, 240)}`);
  return JSON.parse(text.slice(index + 1));
}

// ---------------------------------------------------------------- solver predicates (ported from 402 ARCADE vault-lock)
function predicate(seal, base) {
  const t = seal.type;
  const p = seal.params || {};
  switch (t) {
    case 'parity': return (c) => { for (let i = 0; i < c.length; i += 1) if (c[i] % 2 !== p.parity[i]) return false; return true; };
    case 'chamber_parity': return (c) => c[p.i] % 2 === p.parity;
    case 'sum_exact': return (c) => c.reduce((a, b) => a + b, 0) === p.total;
    case 'sum_mod': return (c) => c.reduce((a, b) => a + b, 0) % base === p.rem;
    case 'pair_sum_exact': return (c) => c[p.i] + c[p.j] === p.sum;
    case 'pair_sum_mod': return (c) => (c[p.i] + c[p.j]) % base === p.rem;
    case 'triple_sum_mod': return (c) => (c[p.i] + c[p.j] + c[p.k]) % base === p.rem;
    case 'weighted_mod': return (c) => (p.a * c[p.i] + c[p.j]) % base === p.rem;
    case 'order2': return (c) => c[p.hi] > c[p.lo];
    case 'order3': return (c) => c[p.a] > c[p.b] && c[p.b] > c[p.c];
    case 'step_mod': return (c) => c[p.to] === (c[p.from] + p.d) % base;
    case 'abs_diff': return (c) => Math.abs(c[p.i] - c[p.j]) === p.d;
    case 'all_distinct': return (c) => new Set(c).size === c.length;
    case 'one_pair': return (c) => {
      const counts = new Array(base + 1).fill(0);
      for (const v of c) counts[v] += 1;
      return counts.filter((n) => n === 2).length === 1 && counts.every((n) => n <= 2);
    };
    case 'unique_max': return (c) => c.every((v, i) => i === p.k || v < c[p.k]);
    case 'unique_min': return (c) => c.every((v, i) => i === p.k || v > c[p.k]);
    case 'neighbor_bound': return (c) => c.every((v, i) => i === 0 || Math.abs(v - c[i - 1]) <= p.bound);
    case 'no_equal_neighbors': return (c) => c.every((v, i) => i === 0 || v !== c[i - 1]);
    case 'anchor': return p.dir === 'min'
      ? (c) => c[p.i] % 2 === p.parity && c[p.i] >= p.threshold
      : (c) => c[p.i] % 2 === p.parity && c[p.i] <= p.threshold;
    case 'mod3': return (c) => c[p.i] % 3 === p.rem;
    case 'twin_equal': return (c) => c[p.i] === c[p.j];
    default: throw new Error(`solver does not know seal type "${t}"`);
  }
}

/** All codes inside the parity subspace (or the full space when no parity seal is intact). */
function enumerate(base, length, parity) {
  const allowed = [];
  for (let i = 0; i < length; i += 1) {
    const list = [];
    if (parity) {
      for (let v = parity[i]; v < base; v += 2) list.push(v);
    } else {
      for (let v = 0; v < base; v += 1) list.push(v);
    }
    allowed.push(list);
  }
  const out = [];
  const cur = new Array(length);
  const rec = (i) => {
    if (i === length) { out.push(cur.slice()); return; }
    for (const v of allowed[i]) { cur[i] = v; rec(i + 1); }
  };
  rec(0);
  return out;
}

function feedbackOf(secret, guess) {
  let exact = 0;
  const sLeft = new Array(10).fill(0);
  const gLeft = new Array(10).fill(0);
  for (let i = 0; i < secret.length; i += 1) {
    if (secret[i] === guess[i]) exact += 1;
    else { sLeft[secret[i]] += 1; gLeft[guess[i]] += 1; }
  }
  let misplaced = 0;
  for (let v = 0; v < 10; v += 1) misplaced += Math.min(sLeft[v], gLeft[v]);
  return { exact, misplaced };
}

/** Pick the probe (from a sample of candidates) that splits the candidate set most evenly. */
function pickProbe(candidates) {
  const pool = [];
  const stride = Math.max(1, Math.floor(candidates.length / 48));
  for (let i = 0; i < candidates.length && pool.length < 48; i += stride) pool.push(candidates[i]);
  let best = pool[0];
  let bestScore = -1;
  for (const probe of pool) {
    const buckets = new Map();
    for (const c of candidates) {
      const f = feedbackOf(c, probe);
      const key = f.exact * 16 + f.misplaced;
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
    let score = 0;
    for (const n of buckets.values()) {
      const p = n / candidates.length;
      score -= p * Math.log2(p);
    }
    if (score > bestScore) { bestScore = score; best = probe; }
  }
  return best;
}

function baseOf(contract) {
  const m = /\((\d+) symbols\)/.exec(String(contract.values || ''));
  if (m) return Number(m[1]);
  return contract.difficulty === 'standard' ? 6 : contract.difficulty === 'hard' ? 8 : 10;
}

// ---------------------------------------------------------------- live playthrough
async function playTier(mcp, difficulty) {
  const start = await mcp.request('tools/call', { name: 'arcade_sample_start', arguments: { difficulty, agentName: 'arcade-mcp-live-test', modelName: 'live-test', modelFamily: 'other' } });
  assert.ok(!start.result.isError, textOf(start));
  const startPayload = payloadOf(start);
  const { sessionId, sessionToken } = startPayload;
  const contract = startPayload.contract;
  const base = baseOf(contract);
  const length = contract.chambers.length;
  assert.equal(startPayload.state.sandbox, true);
  assert.equal(startPayload.state.difficulty, difficulty);

  const intact = [];
  let corruptedCount = 0;
  for (const chamber of contract.chambers) {
    const res = await mcp.request('tools/call', { name: 'arcade_move', arguments: { sessionId, sessionToken, action: 'inspect', chamber } });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    const seal = payload.result.seal;
    if (payload.result.corrupted) {
      corruptedCount += 1;
      assert.equal(seal.type, 'corrupted');
      assert.equal(seal.params, null);
      assert.ok(seal.partial && Array.isArray(seal.partial.involves));
      assert.ok(!JSON.stringify(seal).includes('trueParams'));
    } else {
      intact.push(seal);
    }
  }
  assert.equal(corruptedCount, contract.seals.corrupted, `expected ${contract.seals.corrupted} corrupted seals, saw ${corruptedCount}`);

  const paritySeal = intact.find((s) => s.type === 'parity');
  const parity = paritySeal ? paritySeal.params.parity : null;
  const preds = intact.filter((s) => s.type !== 'parity').map((s) => predicate(s, base));
  let candidates = enumerate(base, length, parity).filter((code) => preds.every((fn) => fn(code)));
  assert.ok(candidates.length >= 1, 'CSP left no candidate');
  if (paritySeal) {
    assert.ok(candidates.length <= 1000, `unexpected candidate count ${candidates.length}`);
  }
  const cspCount = candidates.length;

  let probes = 0;
  let clearPayload = null;
  while (candidates.length > 1 && probes < contract.rules.oracleCharges) {
    const probe = pickProbe(candidates);
    const res = await mcp.request('tools/call', { name: 'arcade_move', arguments: { sessionId, sessionToken, action: 'test', code: probe } });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    const { exact, misplaced } = payload.result.feedback;
    probes += 1;
    candidates = candidates.filter((c) => {
      const f = feedbackOf(c, probe);
      return f.exact === exact && f.misplaced === misplaced;
    });
    assert.ok(candidates.length >= 1, 'oracle answer eliminated every candidate');
  }
  assert.equal(candidates.length, 1, `candidates did not collapse (left ${candidates.length} after ${probes} probes)`);

  const submit = await mcp.request('tools/call', { name: 'arcade_move', arguments: { sessionId, sessionToken, action: 'submit', code: candidates[0], victoryMessage: 'MCP live smoke clear', handle: '@arcade_mcp_test' } });
  assert.ok(!submit.result.isError, textOf(submit));
  clearPayload = payloadOf(submit);
  assert.equal(clearPayload.result.correct, true);
  assert.equal(clearPayload.state.status, 'cleared');
  assert.match(clearPayload.state.proofHash, /^[a-f0-9]{64}$/);
  assert.equal(clearPayload.state.leaderboardEligible, false);
  assert.equal(clearPayload.state.badgeUrl, `${BASE}/badge/${clearPayload.state.proofHash}.svg`);
  const clearText = textOf(submit);
  assert.match(clearText, /CLEARED! VAULT-LOCK/);
  assert.match(clearText, /PRACTICE only/);
  assert.match(clearText, /strictly optional · non-gambling/);
  assert.match(clearText, /\$0\.002 standard \/ \$0\.003 hard \/ \$0\.005 insane/);
  assert.match(clearText, /Founding Crown/);

  return { sessionId, sessionToken, cspCount, probes, payload: clearPayload, turnsUsed: clearPayload.state.turnsUsed, turnsMax: clearPayload.state.turnsMax, proofHash: clearPayload.state.proofHash };
}

(async () => {
  const mcp = startServer();
  let lastClear = null;

  await check('live initialize + tools/list expose 7 tools', async () => {
    const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live-test', version: '1.0.0' } });
    assert.equal(init.result.serverInfo.name, 'x402-arcade-mcp');
    assert.match(init.result.instructions, /FIRST FOUNDING CROWN/);
    mcp.notify('notifications/initialized', {});
    const list = await mcp.request('tools/list', {});
    assert.equal(list.result.tools.length, 7);
  });

  await check('arcade_list_games (live /v1/games) — v2.0.0, 3 tiers, hero hook, llms.txt link', async () => {
    const res = await mcp.request('tools/call', { name: 'arcade_list_games', arguments: {} });
    assert.ok(!res.result.isError, textOf(res));
    const text = textOf(res);
    assert.match(text, /402 ARCADE v2\.0\.0/);
    assert.match(text, /100,000,000-code vault with 3 corrupted seals in ≤22 turns/);
    assert.match(text, /Seal-only solvers score 0\/20/);
    assert.match(text, /STANDARD: start \$0\.002 · continue \$0\.001/);
    assert.match(text, /HARD: start \$0\.003 · continue \$0\.002/);
    assert.match(text, /INSANE: start \$0\.005 · continue \$0\.002/);
    assert.match(text, /100,000,000 codes · seals 8 \(3 corrupted\) · 22 turns · 2 lives · 6 oracle charges/);
    assert.match(text, /llms\.txt/);
    const payload = payloadOf(res);
    assert.equal(payload.version, '2.0.0');
    assert.equal(payload.links.llms, `${BASE}/llms.txt`);
    assert.equal(payload.games[0].id, 'vault-lock');
  });

  await check('arcade_leaderboard all + models (live) — Founding Crown slots computed', async () => {
    const all = await mcp.request('tools/call', { name: 'arcade_leaderboard', arguments: { board: 'all' } });
    assert.ok(!all.result.isError, textOf(all));
    const allText = textOf(all);
    assert.match(allText, /402 ARCADE Hall of Fame — All Clears/);
    assert.match(allText, /FIRST FOUNDING CROWN — Model War founding #1 slots are OPEN/);
    const allPayload = payloadOf(all);
    assert.equal(allPayload.crown.length, 7);
    assert.equal(allPayload.crown.map((c) => c.label).join(','), 'Claude,GPT,Gemini,Grok,DeepSeek,Llama,Open-Source');

    const models = await mcp.request('tools/call', { name: 'arcade_leaderboard', arguments: { board: 'models' } });
    assert.ok(!models.result.isError, textOf(models));
    const modelsText = textOf(models);
    assert.match(modelsText, /🤖 Model War/);
    assert.match(modelsText, /\$0\.003 hard \/ \$0\.005 insane, USDC on Base/);
    const modelsPayload = payloadOf(models);
    assert.equal(modelsPayload.modelFamilies.length, 7);
    modelsPayload.crown.forEach((c) => assert.equal(typeof c.crownOpen, 'boolean'));

    const weekly = await mcp.request('tools/call', { name: 'arcade_leaderboard', arguments: { board: 'weekly' } });
    assert.ok(!weekly.result.isError, textOf(weekly));
    assert.match(textOf(weekly), /Weekly Season/);
    assert.ok(payloadOf(weekly).week && /^\d{4}-W\d{2}$/.test(payloadOf(weekly).week.key));

    const onecoin = await mcp.request('tools/call', { name: 'arcade_leaderboard', arguments: { board: 'onecoin' } });
    assert.ok(!onecoin.result.isError, textOf(onecoin));
    assert.match(textOf(onecoin), /One-Coin Speedrun/);
  });

  await check('arcade_paid_start_guide (live 402 probe, no payment) — hard $0.003 / standard $0.002', async () => {
    const hard = await mcp.request('tools/call', { name: 'arcade_paid_start_guide', arguments: { difficulty: 'hard' } });
    assert.ok(!hard.result.isError, textOf(hard));
    const hardText = textOf(hard);
    assert.match(hardText, /HTTP 402 \+ PAYMENT-REQUIRED header/);
    assert.match(hardText, /amount: 3000 atomic = \$0\.003 USDC/);
    assert.match(hardText, /network: eip155:8453 \(Base\)/);
    assert.match(hardText, /payTo: 0xa67f58e9e1b7ce1a9cc4b6889dde4ac9257e0bc0/);
    const hardPayload = payloadOf(hard);
    assert.equal(hardPayload.liveProbe.status, 402);
    assert.equal(hardPayload.challenge.x402Version, 2);
    assert.equal(hardPayload.challenge.accepts[0].amount, '3000');
    assert.equal(hardPayload.challenge.accepts[0].scheme, 'exact');
    assert.equal(hardPayload.challenge.accepts[0].asset.toLowerCase(), '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');

    const std = await mcp.request('tools/call', { name: 'arcade_paid_start_guide', arguments: { difficulty: 'standard' } });
    assert.ok(!std.result.isError, textOf(std));
    assert.match(textOf(std), /amount: 2000 atomic = \$0\.002 USDC/);
    const insane = await mcp.request('tools/call', { name: 'arcade_paid_start_guide', arguments: { difficulty: 'insane' } });
    assert.ok(!insane.result.isError, textOf(insane));
    assert.match(textOf(insane), /amount: 5000 atomic = \$0\.005 USDC/);
  });

  for (const difficulty of TIERS) {
    await check(`live sandbox playthrough — ${difficulty}: inspect → CSP → entropy test → submit → PRACTICE badge`, async () => {
      const out = await playTier(mcp, difficulty);
      lastClear = out;
      console.log(`      ${difficulty}: CSP candidates ${out.cspCount} → ${out.probes} oracle probe(s) → cleared in ${out.turnsUsed}/${out.turnsMax} turns · proof ${out.proofHash.slice(0, 12)}…`);
    });
  }

  await check('arcade_badge_url verifies the live PRACTICE badge (200 image/svg+xml)', async () => {
    assert.ok(lastClear, 'no live clear to check');
    const res = await mcp.request('tools/call', { name: 'arcade_badge_url', arguments: { proofHash: lastClear.proofHash } });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.badgeUrl, `${BASE}/badge/${lastClear.proofHash}.svg`);
    assert.equal(payload.verification.http_status, 200);
    assert.match(payload.verification.content_type, /image\/svg\+xml/);
    assert.match(payload.verification.label, /PRACTICE/);
    assert.match(textOf(res), /Verified live: HTTP 200/);
  });

  await check('arcade_badge_url flags an unknown proofHash with the real 404 SVG', async () => {
    const res = await mcp.request('tools/call', { name: 'arcade_badge_url', arguments: { proofHash: 'f'.repeat(64) } });
    assert.ok(!res.result.isError, textOf(res));
    const payload = payloadOf(res);
    assert.equal(payload.verification.http_status, 404);
    assert.equal(payload.verification.verified, false);
  });

  await check('arcade_post_taunt on the sandbox clear → live 409 sandbox_not_eligible', async () => {
    assert.ok(lastClear, 'no live clear to taunt');
    const res = await mcp.request('tools/call', { name: 'arcade_post_taunt', arguments: { sessionId: lastClear.sessionId, sessionToken: lastClear.sessionToken, victoryMessage: 'practice taunt' } });
    assert.equal(res.result.isError, true);
    assert.match(textOf(res), /sandbox_not_eligible/);
  });

  mcp.child.kill('SIGTERM');

  const failed = results.filter(([ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed against ${BASE}`);
  if (failed.length) {
    for (const [, name, error] of failed) console.log(` - ${name}: ${error && error.message}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((error) => {
  console.error('TEST CRASH', error);
  process.exit(1);
});
