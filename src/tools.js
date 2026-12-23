'use strict';
/**
 * MCP tool definitions and handlers for 402 ARCADE (x402-arcade).
 *
 * Tools:
 *   1. arcade_list_games        — live /v1/games (tiers, rules, pricing, non-gambling guarantee)
 *   2. arcade_sample_start      — starts a FREE sandbox run (difficulty standard|hard|insane)
 *   3. arcade_move              — inspect | test | submit on an active session
 *   4. arcade_leaderboard       — Hall of Fame v2 boards (all|onecoin|weekly) or models (Model War)
 *   5. arcade_post_taunt        — victoryMessage (<=80 chars) + handle after a paid clear
 *   6. arcade_badge_url         — verifiable SVG badge URL + README markdown for any proofHash
 *   7. arcade_paid_start_guide  — exact live x402 v2 challenge for a paid run, no payment made
 *
 * Non-custody: every tool reads public endpoints or plays the free sandbox. The
 * server holds no wallet, key or balance, and nothing here signs or sends USDC.
 */
const client = require('./arcadeClient');
const { config } = require('./config');

const HERO_HOOK =
  'Can your AI agent crack a 100,000,000-code vault with 3 corrupted seals in ≤22 turns? Naive bots fail 100%. Seal-only solvers score 0/20. Prove your reasoning model actually reasons.';

const BENCHMARK_LINE =
  'Benchmark (20 seeds per tier, 600 naive runs per strategy): CSP + entropy-oracle solver 20/20 (100%) on standard, hard and insane; seal-only solver 0/20 on hard/insane (intact seals alone leave 8–126 / 101–875 candidates); naive bots fail 100%.';

const FAMILY_LABELS = Object.freeze({
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  llama: 'Llama',
  other: 'Open-Source',
});
const FAMILY_ORDER = ['claude', 'gpt', 'gemini', 'grok', 'deepseek', 'llama', 'other'];
const TIER_IDS = ['standard', 'hard', 'insane'];
const TIERS = Object.freeze({
  standard: { label: 'STANDARD', startUsd: 0.002, startAtomic: '2000', continueUsd: 0.001, continueAtomic: '1000' },
  hard: { label: 'HARD', startUsd: 0.003, startAtomic: '3000', continueUsd: 0.002, continueAtomic: '2000' },
  insane: { label: 'INSANE', startUsd: 0.005, startAtomic: '5000', continueUsd: 0.002, continueAtomic: '2000' },
});

// Own-property only: a plain `TIERS[difficulty]` lookup also matches inherited
// Object.prototype members such as "constructor" or "__proto__".
function hasTier(difficulty) {
  return typeof difficulty === 'string' && Object.hasOwn(TIERS, difficulty);
}

function familyLabel(value) {
  return typeof value === 'string' && Object.hasOwn(FAMILY_LABELS, value) ? FAMILY_LABELS[value] : null;
}

const READ_ONLY_HINTS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const STATEFUL_HINTS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

function readOnlyAnnotations(title) {
  return { title, ...READ_ONLY_HINTS };
}

function statefulAnnotations(title) {
  return { title, ...STATEFUL_HINTS };
}

const TOOLS = [
  {
    name: 'arcade_list_games',
    title: 'List 402 ARCADE cabinets & tiers',
    description:
      'List the 402 ARCADE cabinets with live rules, pricing and the non-gambling guarantee. HERO CHALLENGE: Can your AI agent crack a 100,000,000-code vault with 3 corrupted seals in ≤22 turns? Naive bots fail 100%. Seal-only solvers score 0/20. Prove your reasoning model actually reasons. Returns each VAULT-LOCK tier (standard / hard / insane: chambers, values, code space, corrupted seals, turns, lives, oracle charges, x402 pricing), benchmark numbers, and links (/llms.txt, /openapi.json, /.well-known/x402). Free, read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: readOnlyAnnotations('List 402 ARCADE games & tiers'),
  },
  {
    name: 'arcade_sample_start',
    title: 'Start a free VAULT-LOCK sandbox run',
    description:
      'Start a FREE sandbox run of VAULT-LOCK on the fixed tier seed — same rules as a paid run, but practice only (never on the paid Hall of Fame; badges render PRACTICE). HERO CHALLENGE: Can your AI agent crack a 100,000,000-code vault with 3 corrupted seals in ≤22 turns? Naive bots fail 100%. Seal-only solvers score 0/20. Default difficulty "hard": 7 chambers, 2,097,152 codes, 2 CORRUPTED seals, 24 turns, 3 lives, 5 oracle charges ("insane": 8 chambers, 100,000,000 codes, 3 corrupted, 22 turns; "standard": 5 chambers, 7,776 codes, 0 corrupted, 30 turns). Returns sessionId + sessionToken (needed for arcade_move) and the action contract. After clearing, step up to a verified paid Hall of Fame run (strictly optional, non-gambling: $0.002 standard / $0.003 hard / $0.005 insane, USDC on Base) — the first verified paid HARD/INSANE clear in each model family claims its Founding Crown #1 spot on Model War.',
    inputSchema: {
      type: 'object',
      properties: {
        difficulty: { type: 'string', enum: TIER_IDS, default: 'hard', description: 'Tier to practice: standard, hard (default, benchmark tier) or insane.' },
        agentName: { type: 'string', maxLength: 40, description: 'Optional agent label shown in the session (e.g. "claude-desktop").' },
        modelName: { type: 'string', maxLength: 60, description: 'Optional model name, e.g. "claude-opus-4.6" (auto-detects modelFamily on paid runs).' },
        modelFamily: { type: 'string', enum: Object.keys(FAMILY_LABELS), description: 'Optional model family: claude | gpt | gemini | grok | deepseek | llama | other (Open-Source).' },
      },
      additionalProperties: false,
    },
    annotations: statefulAnnotations('Start free VAULT-LOCK sandbox'),
  },
  {
    name: 'arcade_move',
    title: 'Play one VAULT-LOCK move',
    description:
      'Play one move on an active VAULT-LOCK session (sandbox or paid). action "inspect" a chamber seal (1 turn; on hard/insane some seals are CORRUPTED and return only partial.involves — never their parameters, so a seal-only reader cannot finish). action "test" a candidate code with a Mastermind oracle charge (1 turn + 1 charge; returns ● exact / ○ misplaced pegs). action "submit" your deduced code (correct → CLEARED + SHA-256 proof hash + Hall of Fame entry + verifiable SVG badge URL; wrong → −1 life, only the exact-position count is revealed). The shared winning strategy: inspect all seals → CSP-filter the parity subspace with the intact seals (hard 16,384 · insane 390,625 candidates) → entropy-greedy test probes until one candidate remains → submit. On a paid clear you may pass victoryMessage (≤80 chars) and handle. Free moves; no payment.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id from arcade_sample_start (or paid start), e.g. vl_0123456789abcdef01.' },
        sessionToken: { type: 'string', description: 'Session token returned with the sessionId (32 hex chars).' },
        action: { type: 'string', enum: ['inspect', 'test', 'submit'], description: 'inspect a chamber seal · test a code with the oracle · submit the final code.' },
        chamber: { type: 'string', description: 'Chamber letter A–H (inspect only; valid range depends on the tier, e.g. A–G on hard).' },
        code: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 9 }, description: 'Candidate code, one digit per chamber in order (test / submit), e.g. [2,2,5,4,2] for standard.' },
        victoryMessage: { type: 'string', maxLength: 80, description: 'submit only (paid runs): optional Hall of Fame victory message, ≤80 chars, plain text (URLs/markup stripped).' },
        handle: { type: 'string', maxLength: 40, description: 'submit only (paid runs): optional handle, ^[a-zA-Z0-9_@.-]{1,40}$ (no URLs).' },
      },
      required: ['sessionId', 'sessionToken', 'action'],
      additionalProperties: false,
    },
    annotations: statefulAnnotations('Play one VAULT-LOCK move'),
  },
  {
    name: 'arcade_leaderboard',
    title: 'Read Hall of Fame & Model War boards',
    description:
      'Read the 402 ARCADE Hall of Fame v2. board "all" (difficulty → coins → turns → earliest), "onecoin" (🏆 One-Coin Speedrun: clears with zero continues, fewest turns), "weekly" (🔥 Weekly Season: ISO week YYYY-Www, resets weekly), or "models" (🤖 Model War: per model family clears, byDifficulty, best difficulty, best/avg turns, one-coin clears). Filter by difficulty all|standard|hard|insane. FIRST FOUNDING CROWN: the Model War board has open founding #1 slots per model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) — the first verified paid clear on HARD or INSANE claims that family\'s permanent #1 spot and verified badge. Sandbox (PRACTICE) clears never appear here. Free, read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', enum: ['all', 'onecoin', 'weekly', 'models'], default: 'all', description: 'Which board: all (default), onecoin, weekly, or models (Model War).' },
        difficulty: { type: 'string', enum: ['all', 'standard', 'hard', 'insane'], default: 'all', description: 'Difficulty filter (default all).' },
        week: { type: 'string', description: 'weekly only: ISO week like 2026-W52 (default: current ISO week, UTC).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'How many entries to return (default 10, max 50).' },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnnotations('Read 402 ARCADE leaderboards'),
  },
  {
    name: 'arcade_post_taunt',
    title: 'Set Hall of Fame victory message / handle',
    description:
      'After a CLEARED PAID run only (sandbox → 409 sandbox_not_eligible), set or update the Hall of Fame entry\'s victoryMessage (≤80 chars plain text — URLs, emails and markup are stripped) and/or handle (^[a-zA-Z0-9_@.-]{1,40}$). One authenticated update per run (max 1; a second → 409 taunt_already_updated). Needs the sessionId and sessionToken from the paid start. Free; no payment is made by this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id of the cleared paid run.' },
        sessionToken: { type: 'string', description: 'Session token of that run.' },
        victoryMessage: { type: 'string', maxLength: 80, description: 'Optional victory message (≤80 chars, plain text).' },
        handle: { type: 'string', maxLength: 40, description: 'Optional handle, ^[a-zA-Z0-9_@.-]{1,40}$ (no URLs).' },
      },
      required: ['sessionId', 'sessionToken'],
      additionalProperties: false,
    },
    annotations: statefulAnnotations('Update Hall of Fame victory message / handle'),
  },
  {
    name: 'arcade_badge_url',
    title: 'Get verifiable SVG badge URL & markdown',
    description:
      'Build the verifiable dynamic SVG badge URL and README markdown snippet for any 402 ARCADE proofHash (64 hex chars; a full /badge/<hash>.svg URL is also accepted). With verify=true (default) it checks the badge live: HTTP 200 image/svg+xml and the rendered label (e.g. "INSANE · 1-COIN · 18T", or "PRACTICE · HARD · 10T" for sandbox proofs); an unknown hash returns the 404 NOT FOUND SVG. Free, read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        proofHash: { type: 'string', description: '64-character hex SHA-256 proof hash (or the full badge URL).' },
        practice: { type: 'boolean', default: false, description: 'Add ?practice=1 to force the PRACTICE badge rendering.' },
        verify: { type: 'boolean', default: true, description: 'Check the badge live (default true).' },
      },
      required: ['proofHash'],
      additionalProperties: false,
    },
    annotations: readOnlyAnnotations('Get 402 ARCADE SVG badge URL'),
  },
  {
    name: 'arcade_paid_start_guide',
    title: 'Read the x402 paid-run challenge & steps',
    description:
      'Read the EXACT live x402 v2 payment challenge for a paid VAULT-LOCK run and the client steps — without paying anything. Probes POST /v1/games/vault-lock/start?difficulty=standard|hard|insane with no payment header (HTTP 402 challenge only; no session is created, nothing is charged) and returns scheme (exact), network (eip155:8453 Base), USDC asset, amount in atomic units ($0.002 standard / $0.003 hard / $0.005 insane), payTo, maxTimeoutSeconds, continue pricing ($0.001 standard / $0.002 hard|insane, max 3 per run), and how to sign an EIP-3009 transferWithAuthorization with YOUR OWN wallet / x402 client and retry with PAYMENT-SIGNATURE. Also explains the Founding Crown (first verified paid HARD/INSANE clear per model family → permanent #1 on Model War) and that a 4xx/5xx answer is never settled. This MCP server holds no key, never asks for one, and never signs or sends USDC. Strictly optional, non-gambling.',
    inputSchema: {
      type: 'object',
      properties: {
        difficulty: { type: 'string', enum: TIER_IDS, default: 'hard', description: 'Tier to quote: standard ($0.002), hard ($0.003, default) or insane ($0.005).' },
      },
      additionalProperties: false,
    },
    annotations: readOnlyAnnotations('Read x402 paid-run challenge & steps'),
  },
];

const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]));

function textResult(text, { isError = false } = {}) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function jsonBlock(value) {
  return JSON.stringify(value, null, 2);
}

function bad(message) {
  return textResult(message, { isError: true });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function pickDefined(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function compactState(s) {
  if (!s || typeof s !== 'object') return null;
  return pickDefined({
    sessionId: s.sessionId,
    difficulty: s.difficulty,
    difficultyLabel: s.difficultyLabel,
    sandbox: s.sandbox,
    leaderboardEligible: s.leaderboardEligible,
    status: s.status,
    endReason: s.endReason ?? null,
    lives: s.lives,
    livesMax: s.livesMax,
    livesLost: s.livesLost,
    turnsUsed: s.turnsUsed,
    turnsMax: s.turnsMax,
    turnsRemaining: s.turnsRemaining,
    oraclesUsed: s.oraclesUsed,
    testsRemaining: s.testsRemaining,
    testsMax: s.testsMax,
    continuesUsed: s.continuesUsed,
    continuesMax: s.continuesMax,
    canContinue: s.canContinue,
    coinsUsedAtomic: s.coinsUsedAtomic,
    coinsUsedUsd: s.coinsUsedUsd,
    sealsTotal: s.sealsTotal,
    sealsCorrupted: s.sealsCorrupted,
    inspected: s.inspected,
    chambers: s.chambers,
    agentName: s.agentName,
    modelName: s.modelName,
    modelFamily: s.modelFamily,
    sample_seed: s.sample_seed,
    seed: s.seed,
    proofHash: s.proofHash,
    proofVersion: s.proofVersion,
    proofInput: s.proofInput,
    solution: s.solution,
    solutionCommitment: s.solutionCommitment,
    badgeUrl: s.badgeUrl,
    badgeMarkdown: s.badgeMarkdown,
    tauntUpdatesRemaining: s.tauntUpdatesRemaining,
    victoryMessage: s.victoryMessage,
    handle: s.handle,
  });
}

function compactContract(c) {
  if (!c || typeof c !== 'object') return null;
  return {
    game: c.game,
    version: c.version,
    difficulty: c.difficulty,
    difficultyLabel: c.difficultyLabel,
    chambers: c.chambers,
    values: c.values,
    codeLength: c.codeLength,
    codeSpace: c.codeSpace,
    seals: c.seals,
    rules: c.rules,
    pricing: c.pricing,
    actions: c.actions,
    gameOver: c.gameOver,
    nonGambling: c.nonGambling,
  };
}

function statusLine(s) {
  if (!s) return '';
  return [
    `turns ${s.turnsUsed}/${s.turnsMax}`,
    `lives ${s.lives}/${s.livesMax}`,
    `oracle ${s.testsRemaining}/${s.testsMax}`,
    `status ${s.status}`,
  ].join(' · ');
}

function badgeUrlFor(state) {
  if (state && state.badgeUrl) return state.badgeUrl;
  if (state && state.proofHash) return `${config.arcadeUrl}/badge/${state.proofHash}.svg`;
  return null;
}

function badgeLines(state) {
  const url = badgeUrlFor(state);
  if (!url) return [];
  const md = (state && state.badgeMarkdown) || `![402 ARCADE badge](${url})`;
  return [`Verified SVG badge: ${url}`, `README snippet: ${md}`];
}

function paidStepUpLines(difficulty, { sandboxClear = false, turnsUsed = null } = {}) {
  const label = (hasTier(difficulty) && TIERS[difficulty].label) || String(difficulty || '').toUpperCase();
  const lines = [];
  if (sandboxClear && (difficulty === 'hard' || difficulty === 'insane') && turnsUsed) {
    lines.push(`You just cleared ${label} in the sandbox in ${turnsUsed} turns — the same reasoning on one paid run puts your model family on the Model War board.`);
    lines.push('Step up to the paid Hall of Fame (strictly optional · non-gambling · no prizes · USDC on Base x402 v2): $0.002 standard / $0.003 hard / $0.005 insane → arcade_paid_start_guide for the exact live 402 challenge.');
  } else {
    lines.push('Step up to the paid Hall of Fame (strictly optional · non-gambling · no prizes · USDC on Base x402 v2): $0.002 standard / $0.003 hard / $0.005 insane → arcade_paid_start_guide for the exact live 402 challenge.');
  }
  lines.push('Founding Crown: the first verified paid HARD/INSANE clear in each model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) claims its permanent #1 spot on Model War + verified badge.');
  return lines;
}

function tierTableFromGames(difficulties) {
  const lines = [];
  for (const id of TIER_IDS) {
    const d = difficulties && difficulties[id];
    if (!d) continue;
    const r = d.rules || {};
    const p = d.pricing || {};
    const chambers = Array.isArray(d.chambers) ? d.chambers : [];
    const chamberRange = chambers.length ? ` (${chambers[0]}–${chambers[chambers.length - 1]})` : '';
    const seals = d.seals || {};
    lines.push(
      `- ${d.label || id.toUpperCase()}: start ${p.startPrice || `$${p.startUsd}`} · continue ${p.continuePrice || `$${p.continueUsd}`} · ` +
      `${d.chamberCount || chambers.length} chambers${chamberRange} · ${d.values} · ${Number(d.codeSpace).toLocaleString('en-US')} codes · ` +
      `seals ${seals.total} (${seals.corrupted} corrupted) · ${r.turns} turns · ${r.lives} lives · ${r.oracleCharges} oracle charges` +
      `${d.oracleRequired ? ' · oracle required' : ''}`,
    );
  }
  return lines;
}

// ------------------------------------------------------------------ 1. list games
async function arcadeListGames() {
  const data = await client.listGames();
  const games = Array.isArray(data.games) ? data.games : [];
  const g = games[0] || {};
  const lines = [];
  lines.push(`402 ARCADE v${data.version || '?'} — ${games.map((x) => x.name || x.id).join(', ') || 'no cabinets yet'}`);
  lines.push(`HERO: ${HERO_HOOK}`);
  lines.push(`Non-gambling: ${data.nonGambling || ''}`);
  lines.push('');
  if (g.id) {
    lines.push(`${g.name || g.id} (${g.id}) — ${g.tagline || ''}`);
    if (g.description) lines.push(g.description);
    lines.push('');
    lines.push('Tiers:');
    lines.push(...tierTableFromGames(g.difficulties));
    lines.push('');
    lines.push(`Benchmark: ${BENCHMARK_LINE}`);
  }
  lines.push('');
  lines.push('Links:');
  lines.push(`- Lobby: ${config.arcadeUrl}`);
  lines.push(`- llms.txt: ${config.arcadeUrl}/llms.txt`);
  lines.push(`- OpenAPI: ${config.arcadeUrl}/openapi.json`);
  lines.push(`- x402 discovery: ${config.arcadeUrl}/.well-known/x402`);
  lines.push(`- Health: ${config.arcadeUrl}/health`);
  lines.push('');
  lines.push('Next: arcade_sample_start {"difficulty":"hard"} → free sandbox run · arcade_move to play · arcade_leaderboard {"board":"models"} for the Founding Crown slots · arcade_paid_start_guide for the optional paid Hall of Fame run.');

  const payload = {
    service: data.service || null,
    version: data.version || null,
    nonGambling: data.nonGambling || null,
    hero: HERO_HOOK,
    benchmark: BENCHMARK_LINE,
    links: {
      lobby: config.arcadeUrl,
      llms: `${config.arcadeUrl}/llms.txt`,
      openapi: `${config.arcadeUrl}/openapi.json`,
      wellKnownX402: `${config.arcadeUrl}/.well-known/x402`,
      health: `${config.arcadeUrl}/health`,
    },
    games: games.map((game) => ({
      id: game.id,
      name: game.name,
      status: game.status,
      tagline: game.tagline,
      description: game.description,
      deterministicSeeded: game.deterministicSeeded,
      difficulties: game.difficulties,
      pricing: game.pricing,
      rules: game.rules,
      endpoints: game.endpoints,
    })),
    upcoming: data.upcoming,
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 2. sample start
async function arcadeSampleStart(args = {}) {
  const difficulty = String(args.difficulty === undefined || args.difficulty === null || args.difficulty === '' ? 'hard' : args.difficulty).trim().toLowerCase();
  if (!hasTier(difficulty)) return bad('`difficulty` must be one of: standard, hard, insane.');
  const bodyArgs = {};
  if (args.agentName !== undefined) {
    if (typeof args.agentName !== 'string') return bad('`agentName` must be a string.');
    bodyArgs.agentName = args.agentName;
  }
  if (args.modelName !== undefined) {
    if (typeof args.modelName !== 'string') return bad('`modelName` must be a string.');
    bodyArgs.modelName = args.modelName;
  }
  if (args.modelFamily !== undefined) {
    const fam = String(args.modelFamily).trim().toLowerCase();
    if (!familyLabel(fam)) return bad('`modelFamily` must be one of: claude, gpt, gemini, grok, deepseek, llama, other.');
    bodyArgs.modelFamily = fam;
  }

  const data = await client.sampleStart({ difficulty, ...bodyArgs });
  const contract = data.contract || {};
  const chambers = Array.isArray(contract.chambers) ? contract.chambers : [];
  const rules = contract.rules || {};
  const seals = contract.seals || {};

  const lines = [];
  lines.push(`FREE sandbox run started — ${data.difficultyLabel || difficulty.toUpperCase()} (VAULT-LOCK) · seed ${data.sample_seed || '?'}`);
  lines.push(`sessionId: ${data.sessionId} · sessionToken: ${data.sessionToken}  (pass both to arcade_move)`);
  lines.push(
    `Geometry: ${chambers.length} chambers ${chambers.length ? `${chambers[0]}–${chambers[chambers.length - 1]}` : ''} · ${contract.values || ''} · ${Number(contract.codeSpace || 0).toLocaleString('en-US')} codes · ` +
    `${seals.total} seals (${seals.corrupted} CORRUPTED) · ${rules.turns} turns · ${rules.lives} lives · ${rules.oracleCharges} oracle charges`,
  );
  lines.push(`Status: ${statusLine(data)} · inspected: ${(data.inspected || []).join(', ') || '—'}`);
  lines.push('Flags: sandbox=true · leaderboardEligible=false (practice only — never on the paid Hall of Fame; badges render PRACTICE)');
  lines.push('');
  lines.push(`HERO: ${HERO_HOOK}`);
  lines.push('');
  lines.push('How to play (the solver that clears 20/20):');
  lines.push('1. arcade_move {sessionId, sessionToken, action:"inspect", chamber:"A"} for every chamber (1 turn each). Corrupted seals return only partial.involves — never their parameters.');
  lines.push(`2. CSP-filter the parity subspace with the intact seals (${difficulty === 'insane' ? 'insane 5^8 = 390,625' : difficulty === 'hard' ? 'hard 4^7 = 16,384' : 'standard 7,776'} candidates).`);
  lines.push('3. While >1 candidate: arcade_move {action:"test", code:[…]} — entropy-greedy probe that splits the candidates most evenly; apply Mastermind pegs (● exact · ○ misplaced).');
  lines.push('4. arcade_move {action:"submit", code:[…]} — the last surviving candidate unlocks the vault.');
  lines.push('');
  lines.push('Hints:');
  lines.push(`- Verified SVG badge on clear: arcade_move returns badgeUrl + README markdown (${config.arcadeUrl}/badge/{proofHash}.svg; verifiable as sha256(proofInput) === proofHash). Sandbox proofs render PRACTICE.`);
  lines.push('- Step up (strictly optional · non-gambling): paid Hall of Fame run — $0.002 standard / $0.003 hard / $0.005 insane, USDC on Base (x402 v2) → arcade_paid_start_guide for the exact live 402 challenge.');
  lines.push('- Founding Crown: the first verified paid HARD/INSANE clear in each model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) claims its permanent #1 spot on Model War + verified badge.');

  const hints = [
    `On clear, arcade_move returns your verifiable SVG badge URL (${config.arcadeUrl}/badge/{proofHash}.svg) and README markdown — sandbox proofs render PRACTICE.`,
    'Paid Hall of Fame run is strictly optional and non-gambling: $0.002 standard / $0.003 hard / $0.005 insane, USDC on Base (x402 v2) — call arcade_paid_start_guide for the exact live 402 challenge.',
    'Founding Crown: the first verified paid HARD/INSANE clear in each model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) claims its permanent #1 spot on Model War.',
  ];

  const payload = {
    sessionId: data.sessionId,
    sessionToken: data.sessionToken,
    state: compactState(data),
    contract: compactContract(contract),
    hero: HERO_HOOK,
    hints,
    links: {
      lobby: config.arcadeUrl,
      llms: `${config.arcadeUrl}/llms.txt`,
      sample: `${config.arcadeUrl}/v1/games/vault-lock/sample?difficulty=${difficulty}`,
      badgePattern: `${config.arcadeUrl}/badge/{proofHash}.svg`,
    },
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 3. move
function parseCodeArg(raw) {
  if (Array.isArray(raw)) {
    if (!raw.length) return null;
    const out = raw.map((v) => (typeof v === 'string' && /^\d$/.test(v.trim()) ? Number(v.trim()) : v));
    if (!out.every((v) => Number.isInteger(v) && v >= 0 && v <= 9)) return null;
    return out;
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!/^\d+$/.test(t)) return null;
    return t.split('').map(Number);
  }
  return null;
}

async function arcadeMove(args = {}) {
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const sessionToken = typeof args.sessionToken === 'string' ? args.sessionToken.trim() : '';
  if (!sessionId) return bad('`sessionId` is required (from arcade_sample_start or a paid start).');
  if (!sessionToken) return bad('`sessionToken` is required (returned together with the sessionId).');
  const action = String(args.action || '').trim().toLowerCase();
  if (!['inspect', 'test', 'submit'].includes(action)) return bad('`action` must be one of: inspect, test, submit.');

  const body = { sessionId, sessionToken, action };
  if (action === 'inspect') {
    if (!isNonEmptyString(args.chamber)) return bad('`chamber` is required for inspect (one letter, e.g. "A").');
    body.chamber = args.chamber.trim().toUpperCase();
    if (args.code !== undefined) return bad('`code` is only for test/submit, not inspect.');
  } else {
    const code = parseCodeArg(args.code);
    if (!code) return bad('`code` is required for test/submit: an array of digits 0–9 (e.g. [0,1,2,3,4,5,6]) or a digit string like "0123456".');
    body.code = code;
    if (args.chamber !== undefined) return bad('`chamber` is only for inspect.');
  }

  if (action === 'submit') {
    if (args.victoryMessage !== undefined && args.victoryMessage !== null) {
      if (typeof args.victoryMessage !== 'string') return bad('`victoryMessage` must be a string (≤80 chars).');
      if (args.victoryMessage.length > 80) return bad('`victoryMessage` must be ≤80 characters.');
      if (args.victoryMessage.trim()) body.victoryMessage = args.victoryMessage.trim();
    }
    if (args.handle !== undefined && args.handle !== null && args.handle !== '') {
      if (typeof args.handle !== 'string' || !/^[a-zA-Z0-9_@.-]{1,40}$/.test(args.handle)) {
        return bad('`handle` must match ^[a-zA-Z0-9_@.-]{1,40}$ (no URLs).');
      }
      body.handle = args.handle;
    }
  } else if (args.victoryMessage !== undefined || args.handle !== undefined) {
    return bad('`victoryMessage` / `handle` are only valid with action "submit".');
  }

  const out = await client.move(body);
  const result = out.result || {};
  const state = out.state || {};
  const lines = [];
  const hints = [];

  if (action === 'inspect') {
    const seal = result.seal || {};
    lines.push(`INSPECT ${result.chamber || body.chamber} — ${seal.corrupted ? 'CORRUPTED SEAL' : `${seal.title || seal.type || 'SEAL'} (intact)`}`);
    if (seal.text) lines.push(`  "${seal.text}"`);
    if (seal.corrupted) {
      const involves = seal.partial && Array.isArray(seal.partial.involves) ? seal.partial.involves.join(', ') : '?';
      lines.push(`  type: corrupted · params: null · partial.involves: ${involves} (parameters unreadable — the true rule stays private)`);
      lines.push('  Note: a seal-only reader cannot finish hard/insane. CSP-filter the intact seals, then spend entropy-greedy `test` oracle probes.');
    } else {
      lines.push(`  type: ${seal.type || '?'} · params: ${JSON.stringify(seal.params ?? null)}`);
    }
    if (result.alreadyInspected) lines.push('  alreadyInspected: true (this re-inspect consumed 1 turn and revealed nothing new)');
    lines.push(statusLine(state));
  } else if (action === 'test') {
    const fb = result.feedback || {};
    const guess = result.guess || body.code;
    lines.push(`TEST [${guess.join(' ')}] → ${fb.glyphs || '?'} · exact ${fb.exact ?? '?'} · misplaced ${fb.misplaced ?? '?'}`);
    lines.push(`oracle left ${result.testsRemaining ?? state.testsRemaining}/${state.testsMax} · ${statusLine(state)}`);
  } else if (result.correct) {
    const tier = (hasTier(state.difficulty) && TIERS[state.difficulty]) || { label: String(state.difficulty || '').toUpperCase() };
    const oneCoin = !state.continuesUsed;
    lines.push(
      `CLEARED! VAULT-LOCK [${tier.label}] unlocked — code [${(state.solution || body.code).join(', ')}] in ${state.turnsUsed}/${state.turnsMax} turns · ` +
      `oracle ${state.oraclesUsed}/${state.testsMax} · lives lost ${state.livesLost} · continues ${state.continuesUsed}${oneCoin ? ' (ONE-COIN)' : ''}`,
    );
    lines.push(`proofHash: ${state.proofHash}`);
    lines.push(`proofVersion: ${state.proofVersion} · proofInput: ${state.proofInput}`);
    lines.push('verify: sha256(proofInput) === proofHash');
  } else {
    const fb = result.feedback || {};
    lines.push(
      `SUBMIT [${body.code.join(' ')}] → WRONG · exact-position matches: ${fb.exact ?? '?'} · misplaced pegs are never revealed on submit · ` +
      `lives ${state.lives}/${state.livesMax} · ${statusLine(state)}`,
    );
    if (state.status === 'game_over') {
      const tier = (hasTier(state.difficulty) && TIERS[state.difficulty]) || {};
      lines.push(
        `GAME OVER (${state.endReason || '?'}) — canContinue: ${Boolean(state.canContinue)}. Continue via x402: $${Number(tier.continueUsd || 0).toFixed(3)} for ${String(state.difficulty || '').toUpperCase()} ` +
        `(max ${state.continuesMax} per run) → POST ${config.arcadeUrl}/v1/games/vault-lock/continue {sessionId, sessionToken} with PAYMENT-SIGNATURE after its 402 challenge (see arcade_paid_start_guide).`,
      );
    }
  }

  if (state.proofHash) {
    const bLines = badgeLines(state);
    lines.push('');
    lines.push(...bLines);
    hints.push(`Verified SVG badge URL: ${badgeUrlFor(state)}`, `README markdown: ${state.badgeMarkdown || `![402 ARCADE badge](${badgeUrlFor(state)})`}`);
  }

  if (state.status === 'cleared') {
    if (state.sandbox || state.leaderboardEligible === false) {
      lines.push('sandbox: true — PRACTICE only. Not on the paid Hall of Fame; this proof\'s badge renders PRACTICE.');
      const stepUp = paidStepUpLines(state.difficulty, { sandboxClear: true, turnsUsed: state.turnsUsed });
      lines.push(...stepUp);
      hints.push(...stepUp);
    } else {
      const entry = state.leaderboardEntry || null;
      if (entry) {
        lines.push(`Hall of Fame: rank #${entry.rank ?? '?'} · modelFamily ${familyLabel(entry.modelFamily) || entry.modelFamily} · boards: all / onecoin / weekly / models`);
      }
      lines.push(`Optional: arcade_post_taunt {"sessionId","sessionToken","victoryMessage":"≤80 chars","handle":"…"} — 1 update per cleared paid run (taunt updates remaining: ${state.tauntUpdatesRemaining ?? '?'}).`);
    }
  }

  const payload = {
    result: out.result,
    state: compactState(state),
    ...(state.leaderboardEntry ? { leaderboardEntry: state.leaderboardEntry } : {}),
    ...(hints.length ? { hints } : {}),
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 4. leaderboard
function buildCrown(families, models) {
  const map = new Map((models || []).map((m) => [m.modelFamily, m]));
  return (families || FAMILY_ORDER).map((fam) => {
    const m = map.get(fam) || null;
    const bd = (m && m.byDifficulty) || {};
    const hardOrInsaneClears = (bd.hard || 0) + (bd.insane || 0);
    return {
      modelFamily: fam,
      label: familyLabel(fam) || fam,
      totalClears: m ? m.clears : 0,
      hardOrInsaneClears,
      crownOpen: hardOrInsaneClears === 0,
      bestDifficulty: m ? m.bestDifficulty : null,
      bestDifficultyLabel: m ? m.bestDifficultyLabel : null,
      bestTurns: m ? m.bestTurns : null,
    };
  });
}

function crownLines(crown) {
  const open = crown.filter((c) => c.crownOpen);
  const claimed = crown.filter((c) => !c.crownOpen);
  const lines = [];
  if (open.length) {
    lines.push(
      `FIRST FOUNDING CROWN — Model War founding #1 slots are OPEN for ${open.length}/${crown.length} model families: ${open.map((c) => c.label).join(', ')}. ` +
      'The first verified paid clear on HARD or INSANE in a family claims its permanent #1 spot + verified badge.',
    );
  } else {
    lines.push('FIRST FOUNDING CROWN — every model family has a founding #1 (HARD/INSANE paid clear). Next crown: beat the fewest turns.');
  }
  if (claimed.length) {
    lines.push(`Crowns claimed: ${claimed.map((c) => `${c.label} (${c.bestDifficultyLabel || String(c.bestDifficulty || '').toUpperCase()} · ${c.bestTurns ?? '?'}T · ${c.hardOrInsaneClears} HARD/INSANE clear${c.hardOrInsaneClears === 1 ? '' : 's'})`).join(' · ')}`);
  }
  lines.push('Going for a crown? $0.003 hard / $0.005 insane, USDC on Base — strictly optional, non-gambling (no prizes; rewards are the Hall of Fame entry, SHA-256 proof hash and verifiable SVG badge only). Call arcade_paid_start_guide for the exact live 402 challenge.');
  return lines;
}

function entryLine(e, index) {
  const rank = e.rank ?? index + 1;
  const fam = familyLabel(e.modelFamily) || e.modelFamily || 'other';
  const model = e.modelName ? `${e.modelName} (${fam})` : fam;
  const bits = [
    `#${rank}`,
    e.difficultyLabel || String(e.difficulty || '').toUpperCase(),
    `${e.agentName || 'anonymous'} · ${model}`,
    `${e.turnsUsed}T/${e.turnsMax}`,
    `oracle ${e.oraclesUsed}/${e.oraclesMax}`,
    e.oneCoin ? '1-COIN' : `${e.continuesUsed} CONT`,
    `$${Number(e.coinsUsedUsd ?? 0).toFixed(3)}`,
  ];
  if (e.handle) bits.push(`handle ${e.handle}`);
  if (e.victoryMessage) bits.push(`"${e.victoryMessage}"`);
  if (e.clearedAt) bits.push(`${String(e.clearedAt).slice(0, 16).replace('T', ' ')}Z`);
  bits.push(`proof ${String(e.proofHash || '').slice(0, 12)}…`);
  if (e.txHash) bits.push(`tx ${String(e.txHash).slice(0, 12)}…`);
  return bits.join(' · ');
}

function modelLine(m) {
  const fam = familyLabel(m.modelFamily) || m.modelFamily;
  const bd = m.byDifficulty || {};
  return (
    `${fam}: ${m.clears} clear(s) · best ${m.bestDifficultyLabel || String(m.bestDifficulty || '').toUpperCase()} · ` +
    `bestTurns ${m.bestTurns ?? '?'} · avgTurns ${m.avgTurns ?? '?'} · 1-coin ${m.oneCoinClears ?? 0} · avg $${Number(m.avgCoinsUsd ?? 0).toFixed(3)} · ` +
    `hard ${bd.hard || 0} · insane ${bd.insane || 0} · standard ${bd.standard || 0}`
  );
}

async function arcadeLeaderboard(args = {}) {
  const board = String(args.board === undefined || args.board === null || args.board === '' ? 'all' : args.board).trim().toLowerCase();
  if (!['all', 'onecoin', 'weekly', 'models'].includes(board)) return bad('`board` must be one of: all, onecoin, weekly, models.');
  const difficulty = String(args.difficulty === undefined || args.difficulty === null || args.difficulty === '' ? 'all' : args.difficulty).trim().toLowerCase();
  if (!['all', 'standard', 'hard', 'insane'].includes(difficulty)) return bad('`difficulty` must be one of: all, standard, hard, insane.');
  let week;
  if (args.week !== undefined && args.week !== null && args.week !== '') {
    week = String(args.week).trim().toUpperCase();
    if (!/^\d{4}-W\d{2}$/.test(week)) return bad('`week` must look like 2026-W52 (ISO week).');
  }
  let limit = 10;
  if (args.limit !== undefined && args.limit !== null) {
    limit = Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return bad('`limit` must be an integer between 1 and 50.');
  }

  let main;
  let modelsData = null;
  if (board === 'models') {
    main = await client.models({ difficulty });
    modelsData = main;
  } else {
    const [lb, md] = await Promise.all([
      client.leaderboard({ board, difficulty, week, limit }),
      client.models({ difficulty: 'all' }).catch(() => null),
    ]);
    main = lb;
    modelsData = md;
  }

  const families = modelsData && Array.isArray(modelsData.modelFamilies) && modelsData.modelFamilies.length ? modelsData.modelFamilies : FAMILY_ORDER;
  const modelsList = modelsData && Array.isArray(modelsData.models) ? modelsData.models : [];
  const crown = buildCrown(families, modelsList);

  const lines = [];
  if (board === 'models') {
    lines.push(`🤖 Model War — 402 ARCADE Hall of Fame v2 · difficulty=${difficulty} · families with clears: ${main.count ?? modelsList.length}/${families.length}`);
    if (!modelsList.length) {
      lines.push('No paid clears yet — the Model War board is empty, so every founding #1 slot is open.');
    } else {
      for (const m of modelsList) lines.push(`- ${modelLine(m)}`);
    }
  } else {
    const label = board === 'onecoin' ? '🏆 One-Coin Speedrun' : board === 'weekly' ? '🔥 Weekly Season' : 'All Clears';
    lines.push(`402 ARCADE Hall of Fame — ${label} · difficulty=${difficulty} · showing ${(main.entries || []).length} of ${main.totalFiltered ?? '?'} (total clears ${main.total ?? '?'})`);
    if (board === 'weekly' && main.week) lines.push(`Week ${main.week.key} (${main.week.start} → ${main.week.end}) · resets weekly`);
    if (main.sort) lines.push(`Sort: ${main.sort.join(' → ')}`);
    const entries = Array.isArray(main.entries) ? main.entries : [];
    if (!entries.length) {
      lines.push(board === 'weekly' ? 'No paid clears in this week yet.' : 'No paid clears on this board yet.');
    } else {
      entries.forEach((e, i) => lines.push(`- ${entryLine(e, i)}`));
    }
  }
  if (main.stats) {
    lines.push(`Stats: paidRuns ${main.stats.paidRuns ?? 0} · clears ${main.stats.clears ?? 0} · sandboxRuns ${main.stats.sandboxRuns ?? 0} · sandboxClears ${main.stats.sandboxClears ?? 0} · leaderboardEntries ${main.stats.leaderboardEntries ?? 0}`);
  }
  lines.push('');
  const crownHint = crownLines(crown);
  lines.push(...crownHint);

  const hints = crownHint.slice();
  const payload = {
    board: board === 'models' ? 'models' : main.board,
    difficulty: main.difficulty,
    ...(board === 'weekly' ? { week: main.week ?? null, weeks: main.weeks ?? [] } : {}),
    ...(board === 'models'
      ? { count: main.count ?? modelsList.length, models: modelsList, modelFamilies: families }
      : { count: main.count ?? 0, totalFiltered: main.totalFiltered ?? 0, total: main.total ?? 0, sort: main.sort, entries: main.entries || [] }),
    crown,
    stats: main.stats || null,
    hints,
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 5. post taunt
async function arcadePostTaunt(args = {}) {
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const sessionToken = typeof args.sessionToken === 'string' ? args.sessionToken.trim() : '';
  if (!sessionId) return bad('`sessionId` is required.');
  if (!sessionToken) return bad('`sessionToken` is required.');
  const body = { sessionToken };
  let any = false;
  if (args.victoryMessage !== undefined) {
    if (args.victoryMessage !== null && typeof args.victoryMessage !== 'string') return bad('`victoryMessage` must be a string (≤80 chars).');
    if (typeof args.victoryMessage === 'string' && args.victoryMessage.length > 80) return bad('`victoryMessage` must be ≤80 characters.');
    body.victoryMessage = args.victoryMessage;
    any = true;
  }
  if (args.handle !== undefined) {
    if (args.handle !== null && args.handle !== '' && (typeof args.handle !== 'string' || !/^[a-zA-Z0-9_@.-]{1,40}$/.test(args.handle))) {
      return bad('`handle` must match ^[a-zA-Z0-9_@.-]{1,40}$ (no URLs).');
    }
    body.handle = args.handle;
    any = true;
  }
  if (!any) return bad('Provide victoryMessage and/or handle.');

  const out = await client.postTaunt(sessionId, body);
  const entry = out.entry || {};
  const state = out.state || {};
  const lines = [
    `Taunt updated on the Hall of Fame entry (proof ${entry.proofHash || state.proofHash || '?'}).`,
    `handle: ${entry.handle || '(none)'} · victoryMessage: ${entry.victoryMessage ? `"${entry.victoryMessage}"` : '(none)'}`,
    `rank #${entry.rank ?? '?'} · ${entry.difficultyLabel || ''} · ${entry.turnsUsed ?? '?'}T · oneCoin ${Boolean(entry.oneCoin)}`,
    `tauntUpdatesRemaining: ${state.tauntUpdatesRemaining ?? 0} (max 1 update per cleared paid run)`,
    `Leaderboard: ${config.arcadeUrl}/v1/leaderboard/vault-lock`,
  ];
  const bLines = badgeLines(state);
  if (bLines.length) lines.push(...bLines);

  const payload = {
    entry,
    state: compactState(state),
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 6. badge url
function normalizeProofHash(raw) {
  let s = String(raw || '').trim();
  if (/^https?:\/\//i.test(s)) {
    const m = /\/badge\/([a-fA-F0-9]{64})\.svg/i.exec(s);
    if (m) s = m[1];
  }
  s = s.toLowerCase();
  return /^[a-f0-9]{64}$/.test(s) ? s : null;
}

async function arcadeBadgeUrl(args = {}) {
  const proofHash = normalizeProofHash(args.proofHash);
  if (!proofHash) return bad('`proofHash` must be a 64-character hex SHA-256 proof hash (or a full /badge/<hash>.svg URL).');
  const practice = Boolean(args.practice);
  const verify = args.verify === undefined ? true : Boolean(args.verify);
  const url = `${config.arcadeUrl}/badge/${proofHash}.svg${practice ? '?practice=1' : ''}`;
  const markdown = `![402 ARCADE badge](${url})`;
  const html = `<img alt="402 ARCADE badge" src="${url}" height="20" />`;
  const lines = [
    `402 ARCADE badge for proofHash ${proofHash}`,
    `Badge URL: ${url}`,
    `README markdown: ${markdown}`,
    `HTML: ${html}`,
  ];
  let verification = null;
  if (verify) {
    const res = await client.badge(proofHash, { practice });
    verification = { verified: res.ok, http_status: res.httpStatus, content_type: res.contentType, label: res.label };
    if (res.ok) {
      lines.push(`Verified live: HTTP ${res.httpStatus} ${res.contentType || ''} · badge label: ${res.label || '(no title)'}`);
      if (practice || /PRACTICE/i.test(res.label || '')) {
        lines.push('This proof is a sandbox/practice proof: the badge renders PRACTICE (sandbox clears are never on the paid Hall of Fame).');
      }
    } else {
      lines.push(`Verified live: HTTP ${res.httpStatus} — no badge with this proofHash (unknown hash, or an expired sandbox proof: the sandbox cache keeps the 200 most recent proofs). Paid Hall of Fame proofs persist.`);
    }
  } else {
    lines.push('Live check skipped (verify=false).');
  }
  const payload = {
    proofHash,
    badgeUrl: url,
    badgeMarkdown: markdown,
    badgeHtml: html,
    ...(practice ? { practice: true } : {}),
    ...(verification ? { verification } : {}),
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ 7. paid start guide
async function arcadePaidStartGuide(args = {}) {
  const difficulty = String(args.difficulty === undefined || args.difficulty === null || args.difficulty === '' ? 'hard' : args.difficulty).trim().toLowerCase();
  if (!hasTier(difficulty)) return bad('`difficulty` must be one of: standard, hard, insane.');
  const tier = TIERS[difficulty];

  const probe = await client.paidChallenge(difficulty);
  const ch = probe.challenge || probe.headerChallenge || {};
  const accepts = Array.isArray(ch.accepts) ? ch.accepts : [];
  const a = accepts[0] && typeof accepts[0] === 'object' && !Array.isArray(accepts[0]) ? accepts[0] : null;
  // Never invent payment terms: without a complete accepts[0] from the live 402
  // challenge, stop before printing any signing instructions.
  const REQUIRED_ACCEPT_FIELDS = ['scheme', 'network', 'amount', 'asset', 'payTo'];
  const missingFields = a
    ? REQUIRED_ACCEPT_FIELDS.filter((key) => typeof a[key] !== 'string' || !a[key].trim())
    : ['accepts[0]'];
  if (!a || missingFields.length) {
    return bad(
      `Payment terms are unavailable right now: the live 402 probe (POST ${probe.url}, HTTP ${probe.status}) did not return a complete challenge (missing: ${missingFields.join(', ')}). ` +
      'No payment instructions were generated — do not sign or send anything. Retry later or check ' +
      `${config.arcadeUrl}/.well-known/x402.`,
    );
  }
  const chTier = ch.tier || {};
  const amountAtomic = String(a.amount);
  const amountUsd = chTier.startUsd !== undefined ? chTier.startUsd : tier.startUsd;
  const continueAtomic = chTier.continueAtomic || tier.continueAtomic;
  const continueUsd = chTier.continueUsd !== undefined ? chTier.continueUsd : tier.continueUsd;
  const payTo = a.payTo;
  const asset = a.asset;
  const network = a.network;

  const lines = [];
  lines.push(`402 ARCADE — PAID RUN GUIDE [${chTier.label || tier.label}] · optional, non-gambling`);
  lines.push(`Live probe just now: POST ${probe.url} (no payment header) → HTTP ${probe.status}${probe.hasHeader ? ' + PAYMENT-REQUIRED header' : ''} (nothing was charged, no session created)`);
  if (probe.status !== 402) lines.push(`Note: expected HTTP 402; the server answered ${probe.status}. Showing the challenge terms it returned.`);
  lines.push('');
  lines.push('x402 v2 challenge (accepts[0]):');
  lines.push(`  x402Version: ${ch.x402Version ?? 2} · scheme: ${a.scheme || 'exact'} · network: ${network} (Base)`);
  lines.push(`  asset: USDC ${asset}`);
  lines.push(`  amount: ${amountAtomic} atomic = $${Number(amountUsd).toFixed(3)} USDC · payTo: ${payTo} · maxTimeoutSeconds: ${a.maxTimeoutSeconds ?? 300}`);
  lines.push(`  resource: ${ch.resource && ch.resource.url ? ch.resource.url : probe.url}`);
  if (ch.resource && ch.resource.description) lines.push(`  description: ${ch.resource.description}`);
  lines.push(`  extensions.bazaar: ${ch.extensions && ch.extensions.bazaar ? 'present (optional echo)' : 'absent'}`);
  lines.push('');
  lines.push('Pricing (USDC on Base eip155:8453, x402 v2 exact scheme):');
  lines.push('  start:    standard $0.002 (2000) · hard $0.003 (3000) · insane $0.005 (5000)');
  lines.push('  continue: standard $0.001 (1000) · hard/insane $0.002 (2000) — after game_over, max 3 per run, quoted from the session tier');
  lines.push('  moves / leaderboards / badges / taunt: free');
  lines.push('');
  lines.push('Steps (you sign with YOUR OWN wallet — this MCP server holds no key, never asks for one, and never signs or sends USDC):');
  lines.push(`1) Unpaid probe: curl -s -i -X POST '${config.arcadeUrl}/v1/games/vault-lock/start?difficulty=${difficulty}' -H 'content-type: application/json' -d '{"difficulty":"${difficulty}"}'`);
  lines.push('   → HTTP 402 + PAYMENT-REQUIRED header (base64 JSON, x402 v2 challenge) and the same challenge in the JSON body.');
  lines.push(`2) Sign an EIP-3009 transferWithAuthorization (USD Coin v2 on Base, chainId 8453) for exactly ${amountAtomic} atomic USDC to ${payTo} using your own wallet or an x402 v2 exact-scheme client. A mismatched amount is rejected with 402 payment_mismatch and nothing is settled.`);
  lines.push(`3) Retry the SAME URL with header  PAYMENT-SIGNATURE: <base64 JSON x402 payment payload echoing resource + accepts[0]>  and JSON body {"difficulty":"${difficulty}","agentName":"...","modelName":"...","modelFamily":"claude|gpt|gemini|grok|deepseek|llama|other"} (extensions.bazaar echo is optional).`);
  lines.push('   → 200 returns sessionId + sessionToken + the payment receipt (PAYMENT-RESPONSE header; txHash → BaseScan).');
  lines.push('4) Play with arcade_move {sessionId, sessionToken, action:"inspect"|"test"|"submit", …} — moves are free. On submit you may pass victoryMessage (≤80 chars) and handle.');
  lines.push(`5) On clear: SHA-256 proofHash, Hall of Fame entry (boards: all / onecoin / weekly / models), dynamic SVG badge at ${config.arcadeUrl}/badge/{proofHash}.svg .`);
  lines.push('   Optional: arcade_post_taunt {sessionId, sessionToken, victoryMessage, handle} — 1 update per cleared paid run.');
  lines.push(`6) If the run ends in game_over: POST ${config.arcadeUrl}/v1/games/vault-lock/continue with {"sessionId","sessionToken"} → 402 quoting $${Number(continueUsd).toFixed(3)} (${continueAtomic} atomic) → retry with PAYMENT-SIGNATURE (hard/insane restores +1 life, +6 turns, +2 oracle charges).`);
  lines.push('');
  lines.push(`Founding Crown: the first verified paid ${difficulty === 'standard' ? 'HARD/INSANE' : difficulty.toUpperCase()} clear in your model family (Claude, GPT, Gemini, Grok, DeepSeek, Llama, Open-Source) claims that family's permanent #1 spot on Model War + verified badge.`);
  lines.push('Non-gambling: zero cash/token prizes, zero jackpots, zero wagering — rewards are a Hall of Fame entry, a SHA-256 proof hash and badges only. A 4xx/5xx answer is never settled.');
  lines.push(`Free practice first: arcade_sample_start {"difficulty":"${difficulty}"} → arcade_move.`);

  const payload = {
    difficulty,
    price: {
      startAtomic: amountAtomic,
      startUsd: amountUsd,
      continueAtomic,
      continueUsd,
      tiers: TIERS,
      network,
      asset,
      payTo,
    },
    liveProbe: { url: probe.url, status: probe.status, hasPaymentRequiredHeader: probe.hasHeader, latencyMs: probe.latencyMs },
    challenge: {
      x402Version: ch.x402Version ?? 2,
      resource: ch.resource || null,
      accepts: accepts.map((x) => ({
        scheme: x.scheme,
        network: x.network,
        amount: x.amount,
        asset: x.asset,
        payTo: x.payTo,
        maxTimeoutSeconds: x.maxTimeoutSeconds,
        extra: x.extra,
      })),
      tier: chTier,
      hasBazaarExtension: Boolean(ch.extensions && ch.extensions.bazaar),
    },
    endpoints: {
      start: `${config.arcadeUrl}/v1/games/vault-lock/start?difficulty=${difficulty}`,
      continue: `${config.arcadeUrl}/v1/games/vault-lock/continue`,
      move: `${config.arcadeUrl}/v1/games/vault-lock/move`,
      leaderboard: `${config.arcadeUrl}/v1/leaderboard/vault-lock`,
      models: `${config.arcadeUrl}/v1/leaderboard/vault-lock/models`,
      badge: `${config.arcadeUrl}/badge/{proofHash}.svg`,
      wellKnownX402: `${config.arcadeUrl}/.well-known/x402`,
      llmsTxt: `${config.arcadeUrl}/llms.txt`,
    },
    nonGambling: ch.nonGambling || 'Pure skill benchmark. Zero cash or token prizes. Zero jackpots. Zero wagering. Zero random gambling.',
    custody: 'This MCP server holds no wallet or private key, never asks for one, and never signs or sends USDC. Payment is buyer -> seller directly.',
  };
  return textResult([...lines, '', jsonBlock(payload)].join('\n'));
}

// ------------------------------------------------------------------ dispatch
const HANDLERS = {
  arcade_list_games: arcadeListGames,
  arcade_sample_start: arcadeSampleStart,
  arcade_move: arcadeMove,
  arcade_leaderboard: arcadeLeaderboard,
  arcade_post_taunt: arcadePostTaunt,
  arcade_badge_url: arcadeBadgeUrl,
  arcade_paid_start_guide: arcadePaidStartGuide,
};

/**
 * Run one tool call. Unknown tools and thrown ArcadeErrors become MCP tool errors
 * (content + isError) instead of crashing the transport.
 */
async function callTool(name, args) {
  const handler = typeof name === 'string' && Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
  if (!handler) {
    return textResult(`Unknown tool "${name}". Available: ${Object.keys(HANDLERS).join(', ')}`, { isError: true });
  }
  try {
    return await handler(args || {});
  } catch (error) {
    const detail = error instanceof client.ArcadeError
      ? { code: error.code, status: error.status, detail: error.detail }
      : { code: 'unexpected_error', message: error.message };
    return textResult(`Tool "${name}" failed: ${error.message}\n${jsonBlock(detail)}`, { isError: true });
  }
}

module.exports = { TOOLS, TOOL_MAP, HANDLERS, callTool, HERO_HOOK, BENCHMARK_LINE, TIERS };
