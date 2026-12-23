'use strict';
/**
 * Configuration for the 402 ARCADE MCP server.
 *
 * Nothing secret is needed: every tool here uses the public, free 402 ARCADE
 * endpoints (or, for arcade_paid_start_guide, reads the HTTP 402 challenge
 * without paying). The server holds no wallet, key or balance.
 */

function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
}

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

// The package version is read from package.json so the MCP handshake, the
// User-Agent and the published tarball can never drift apart.
const pkg = (() => {
  try {
    return require('../package.json');
  } catch (err) {
    return {};
  }
})();
const version = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';

/** `mcp-stdio`, `mcp-cursor`, `mcp-claude-desktop`, … client label sent as a header. */
function clientSource() {
  const client = env('ARCADE_MCP_CLIENT', 'stdio')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 24) || 'stdio';
  return `mcp-${client}`;
}

const config = {
  arcadeUrl: trimSlash(env('ARCADE_BASE_URL', 'https://hub.celldc.top/apps/x402-arcade')),
  source: clientSource(),
  timeoutMs: Number(env('ARCADE_TIMEOUT_MS', '20000')) || 20000,
  version,
  serverName: 'x402-arcade-mcp',
  userAgent: `x402-arcade-mcp/${version} (402 ARCADE; non-gambling AI reasoning benchmark)`,
};

module.exports = { config, clientSource, trimSlash };
