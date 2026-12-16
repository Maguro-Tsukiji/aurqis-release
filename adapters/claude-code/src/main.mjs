#!/usr/bin/env node
// AURQIS2 Claude Code adapter — process-type entry point (stdio JSON-RPC 2.0, one JSON message per line).
// Wire conventions (board #641): host->adapter requests use the spec §4 method names; adapter->host events are
// id-less notifications with method "event" and the §6 event object as params; sync errors carry the §7
// errorKind in error.data; every message has protocolVersion "1" at the envelope top level.
//
// Usage: node main.mjs [--state-dir DIR] [--config-dir DIR] [--cli PATH] [--approval-timeout-sec N]
// Only JSON-RPC goes to stdout. Diagnostics go to stderr and never include message text or credentials.
import path from 'node:path';
import os from 'node:os';
import { ClaudeCodeAdapter, AdapterError, PROTOCOL_VERSION } from './core.mjs';
import { resolveCli } from './cli_locate.mjs';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`missing value for ${k}`); return x; };
    if (k === '--state-dir') o.stateDir = v();
    else if (k === '--config-dir') o.configDir = v();
    else if (k === '--cli') o.cli = v();
    else if (k === '--approval-timeout-sec') o.approvalTimeoutSec = Number(v());
    else throw new Error(`unknown option ${k}`);
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const defaultState = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'state'), 'aurqis2', 'adapters', 'claude-code');
const adapter = new ClaudeCodeAdapter({
  stateDir: opts.stateDir || process.env.AURQIS2_CLAUDE_STATE_DIR || defaultState,
  configDir: opts.configDir || null,
  cli: resolveCli(opts.cli || process.env.AURQIS2_CLAUDE_CLI || 'claude'),
  ...(Number.isFinite(opts.approvalTimeoutSec) && opts.approvalTimeoutSec > 0 ? { approvalTimeoutSec: opts.approvalTimeoutSec } : {}),
});

const send = (msg) => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', protocolVersion: PROTOCOL_VERSION, ...msg }) + '\n'); };
adapter.on('event', (ev) => send({ method: 'event', params: ev }));
// Fetch the model/effort list at startup and keep it stored, so describe
// and the host's /model and /effort pickers have it ready immediately.
adapter.listModels().catch(() => {});

function rpcError(id, e) {
  if (e instanceof AdapterError) return send({ id, error: { code: e.rpcCode, message: e.detail, data: { errorKind: e.errorKind } } });
  process.stderr.write(`[claude-code-adapter] internal error: ${String(e?.message || e).slice(0, 200)}\n`);
  return send({ id, error: { code: -32603, message: 'internal error', data: { errorKind: 'unknown' } } });
}

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error', data: { errorKind: 'protocol_error' } } }); }
  const hasId = msg && Object.prototype.hasOwnProperty.call(msg, 'id');
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (hasId) send({ id: msg.id ?? null, error: { code: -32600, message: 'invalid request', data: { errorKind: 'protocol_error' } } });
    return;
  }
  if (!hasId) return; // the host sends no notifications in v1; ignore
  const version = msg.protocolVersion ?? msg.params?.protocolVersion;
  if (version !== PROTOCOL_VERSION) return send({ id: msg.id, error: { code: -32602, message: 'protocolVersion must be "1"', data: { errorKind: 'protocol_error' } } });
  try {
    const result = await adapter.request(msg.method, { ...(msg.params || {}), protocolVersion: PROTOCOL_VERSION });
    send({ id: msg.id, result });
  } catch (e) { rpcError(msg.id, e); }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (line) handle(line); // requests are handled concurrently; ordering per session is the core's job
  }
});
// Host went away: release child processes. Sessions stay resumable (state is on disk).
process.stdin.on('end', async () => { await adapter.shutdown(); process.exit(0); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await adapter.shutdown(); process.exit(0); });
