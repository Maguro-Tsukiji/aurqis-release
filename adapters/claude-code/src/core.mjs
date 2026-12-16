// AURQIS2 Claude Code adapter — core (spec v1.2, wire protocolVersion "1").
// Translates the common protocol to Claude Code's native stream-json (`claude -p`, bidirectional).
// Transport-agnostic: main.mjs wraps it in stdio JSON-RPC. No external dependencies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { buildSpawnSpec, inspectCli } from './cli_locate.mjs';

export const PROTOCOL_VERSION = '1';
export const ADAPTER_VERSION = '1.0.0';
export const DEFAULT_APPROVAL_TIMEOUT_SEC = 1800;
export const TURN_IDLE_TIMEOUT_SEC = 300;
// Effort value reported in session.started when the host did not request one. The CLI does not expose its
// default effort (describe.models[].defaultEffort is null), so the adapter cannot name it. Provisional, see board #640 Q4.
export const UNSPECIFIED_EFFORT = 'default';
// Above this size the system prompt (role + projectMemory) is not passed on the command line (Windows ~32K limit, spec §2.1).
const MAX_ARG_PROMPT = 24000;
// Out-of-turn background-task completions are coalesced for this long before a wake turn opens.
const WAKE_DEBOUNCE_MS = 3000;

export class AdapterError extends Error {
  constructor(errorKind, detail, rpcCode = -32000) { super(detail); this.errorKind = errorKind; this.detail = detail; this.rpcCode = rpcCode; }
}
const invalid = (detail) => new AdapterError('protocol_error', detail, -32602);

// ---------------------------------------------------------------- secrets
const TOKEN_PATTERNS = [
  /sk-ant-[A-Za-z0-9_\-]{8,}/g,
  /\b(?:Bearer|bearer)\s+[A-Za-z0-9._\-]{16,}/g,
  /\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}/g,
];
export function makeRedactor(extraSecrets = []) {
  const known = extraSecrets.filter((s) => typeof s === 'string' && s.length >= 6);
  return (text) => {
    if (typeof text !== 'string') return text;
    let t = text;
    for (const s of known) t = t.split(s).join('[REDACTED]');
    for (const re of TOKEN_PATTERNS) t = t.replace(re, '[REDACTED]');
    return t;
  };
}

// Isolation flags shared by every child claude that loads a session environment (sessions and the describe model probe).
const ISOLATION_FLAGS = ['--safe-mode', '--strict-mcp-config', '--no-chrome', '--setting-sources', 'project,local'];

// The worktree's own CLAUDE.md files (root and .claude/), read by the adapter because --safe-mode skips them.
const MAX_WORKSPACE_INSTRUCTIONS = 20000;
function workspaceInstructions(cwd) {
  const parts = [];
  for (const rel of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md')]) {
    try { const t = fs.readFileSync(path.join(cwd, rel), 'utf8').trim(); if (t) parts.push(t); } catch { /* absent */ }
  }
  const all = parts.join('\n\n');
  return all.length > MAX_WORKSPACE_INSTRUCTIONS ? all.slice(0, MAX_WORKSPACE_INSTRUCTIONS) + '\n…[truncated]' : all;
}

const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const now = () => new Date().toISOString();

// Allowlisted structural trace of native messages (no text, no ids, no account data).
function traceOf(m) {
  const t = { type: m.type };
  if (m.subtype) t.subtype = m.subtype;
  if (m.type === 'system' && m.subtype === 'init') {
    Object.assign(t, { model: m.model, permissionMode: m.permissionMode, tools: m.tools });
    // Isolation evidence (README precondition 4): counts only, never names or paths.
    const n = (v) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : undefined);
    t.counts = { mcpServers: n(m.mcp_servers), plugins: n(m.plugins), skills: n(m.skills), agents: n(m.agents), slashCommands: n(m.slash_commands) };
    // Plugin names only (never paths), to tell built-in plugins from user-installed ones.
    if (Array.isArray(m.plugins)) t.pluginNames = m.plugins.map((p) => (typeof p === 'string' ? p : p?.name)).filter((x) => typeof x === 'string').map((x) => x.slice(0, 60));
  }
  if (m.type === 'system' && m.subtype === 'status') t.status = m.status;
  if (m.type === 'system' && (m.subtype === 'task_started' || m.subtype === 'task_notification' || m.subtype === 'task_updated')) { if (m.status) t.taskStatus = m.status; if (m.task_type) t.taskType = m.task_type; }
  if (m.type === 'stream_event') { t.event = m.event?.type; if (m.event?.delta?.type) t.delta = m.event.delta.type; }
  if (m.type === 'assistant' || m.type === 'user') { t.blocks = (m.message?.content || []).map?.((b) => b.type + (b.name ? ':' + b.name : '')); if (m.message?.model === '<synthetic>') t.synthetic = true; }
  if (m.type === 'result') Object.assign(t, { is_error: m.is_error, terminal_reason: m.terminal_reason, api_error_status: m.api_error_status, num_turns: m.num_turns });
  if (m.type === 'control_request') t.request = (m.request?.subtype || '') + (m.request?.tool_name ? ':' + m.request.tool_name : '');
  if (m.type === 'control_response') t.response = m.response?.subtype;
  return t;
}

const ROLE_TEXT = {
  research: 'You are working in the RESEARCH role: investigate and report.',
  edit: 'You are working in the EDIT role: make the requested changes inside the working directory only.',
  review: 'You are working in the REVIEW role: review and report findings.',
  verify: 'You are working in the VERIFY role: check facts and behaviour and report.',
};
const ROLES = Object.keys(ROLE_TEXT);
const MEMORY_TAG = 'memory-proposal';
const MEMORY_RE = new RegExp(`<${MEMORY_TAG}(?:\\s+reason="([^"]*)")?>([\\s\\S]*?)</${MEMORY_TAG}>`, 'g');

const IMAGE_MD_RE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

// Local image references in a reply become protocol attachments
// (spec v1.4): an existing local image file is named in
// message.completed and the host copies it into its own store, so
// the chat keeps it even if the worktree is discarded later.
// Remote URLs, data URIs and missing files stay as plain text.
// Callers pass the session cwd so relative paths resolve where the
// agent worked; the adapter's own cwd is the fallback.
export function extractImageAttachments(text, baseDir) {
  const attachments = [];
  const cleaned = text.replace(IMAGE_MD_RE, (whole, _alt, target) => {
    if (attachments.length >= 6) return whole;
    let p = target;
    try { p = decodeURIComponent(target); } catch { /* keep the raw target */ }
    if (/^(https?:)?\/\//i.test(p) || /^data:/i.test(p)) return whole;
    const abs = path.isAbsolute(p) ? p : path.resolve(baseDir || process.cwd(), p);
    if (!IMAGE_EXTS.has(path.extname(abs).toLowerCase())) return whole;
    try { if (!fs.statSync(abs).isFile()) return whole; } catch { return whole; }
    attachments.push({ name: path.basename(abs), path: abs });
    return '';
  });
  if (!attachments.length) return { text, attachments: [] };
  return { text: cleaned.replace(/\n{3,}/g, '\n\n').trim(), attachments };
}

/**
 * Options:
 *  stateDir        persistent adapter state (state.json, events/<sessionId>.jsonl, native-trace.jsonl)
 *  cli             claude executable (default "claude")
 *  configDir       CLAUDE_CONFIG_DIR for the child (default: inherit = the user's normal Claude config dir)
 *  secrets         known secret strings to redact
 *  approvalTimeoutSec  adapter default for approvals
 */
export class ClaudeCodeAdapter extends EventEmitter {
  constructor({ stateDir, cli = 'claude', configDir = null, secrets = [], approvalTimeoutSec = DEFAULT_APPROVAL_TIMEOUT_SEC, turnIdleTimeoutSec = null, envExtra = {} }) {
    super();
    if (!stateDir) throw new Error('stateDir is required');
    this.stateDir = stateDir; this.cli = cli; this.configDir = configDir; this.envExtra = envExtra;
    this.approvalTimeoutSec = approvalTimeoutSec;
    this.turnIdleTimeoutSec = turnIdleTimeoutSec;
    this.redact = makeRedactor(secrets);
    fs.mkdirSync(path.join(stateDir, 'events'), { recursive: true });
    this.stateFile = path.join(stateDir, 'state.json');
    this.traceFile = path.join(stateDir, 'native-trace.jsonl');
    this.state = fs.existsSync(this.stateFile) ? JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) : { operations: {}, sessions: {} };
    this.live = new Map();        // sessionId -> runtime
    this.approvals = new Map();   // approvalId -> { sessionId, turnId, requestId, input, choices, timer }
    this.modelsCache = null;
    // The model/effort list is fetched at startup and stored on disk,
    // so describe (and the host's pickers) can serve it immediately;
    // listModels refreshes and rewrites the store on every fetch.
    this.modelsCacheFile = path.join(stateDir, 'models-cache.json');
    try {
      const cached = JSON.parse(fs.readFileSync(this.modelsCacheFile, 'utf8'));
      if (Array.isArray(cached) && cached.length) this.modelsCache = cached;
    } catch { /* no stored list yet */ }
    this.stats = { spawns: 0, nativeUserWrites: 0 };
    this.startQuotaPolling();
  }

  // ---- periodic quota polling (protocol v1.5 rate_limits) ----
  // Turn-time rate_limit_events only arrive while Claude is working,
  // so the host's panel would otherwise show hours-old values.
  // `claude -p "/usage"` is a local status command: it consumes no
  // model tokens (verified: zero usage, zero cost) and its result
  // message carries usage_report.rate_limits. Poll every 5 minutes
  // and forward the windows for every known live session.
  startQuotaPolling() {
    if (this.quotaTimer) return;
    const tick = () => { this.pollQuota().catch(() => {}); };
    this.quotaTimer = setInterval(tick, 300000);
    this.quotaTimer.unref?.();
    const first = setTimeout(tick, 45000);
    first.unref?.();
  }

  async pollQuota() {
    if (this.quotaBusy) return;
    const targets = Object.keys(this.state.sessions || {}).filter((id) => {
      const s = this.state.sessions[id];
      return s && !s.ended && !s.disposed;
    });
    if (!targets.length) return;
    this.quotaBusy = true;
    try {
      const r = await this.runShort(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], { timeoutMs: 60000 });
      if (r.spawnError || !r.out) return;
      let limits = null;
      for (const line of r.out.split('\n')) {
        let m; try { m = JSON.parse(line); } catch { continue; }
        // usage_report rides on the assistant message, not the result.
        if (m.usage_report?.rate_limits?.limits) limits = m.usage_report.rate_limits.limits;
      }
      if (!limits) return;
      const keyOf = { session: 'five_hour', weekly_all: 'seven_day' };
      const windows = [];
      for (const kind of ['session', 'weekly_all']) {
        const w = limits.find((x) => x.kind === kind);
        if (!w) continue;
        windows.push({
          key: keyOf[kind],
          remaining: Math.max(0, Math.min(1, 1 - (w.percent ?? 0) / 100)),
          resetsAt: w.resets_at ? Math.floor(Date.parse(w.resets_at) / 1000) : null,
        });
      }
      if (!windows.length) return;
      for (const id of targets) this.emitEvent(id, 'rate_limits', { windows });
    } finally { this.quotaBusy = false; }
  }

  childEnv() {
    const env = { ...process.env };
    delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT; delete env.CLAUDE_CODE_SSE_PORT;
    // The fast-jev-compaction plugin (loaded via --plugin-dir in buildArgs) reads
    // TYPESAFE_API_KEY. The host supplies the decision key as AURQIS2_DECISION_KEY
    // when this adapter's manifest declares usesDecision; map it through unless
    // an explicit TYPESAFE_API_KEY is already set.
    if (!env.TYPESAFE_API_KEY && env.AURQIS2_DECISION_KEY) env.TYPESAFE_API_KEY = env.AURQIS2_DECISION_KEY;
    // The plugin's hooks/README says function hooks need
    // CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1, but on CLI 2.1.327 the hooks
    // ran without it once --safe-mode was off, and under --safe-mode
    // they never load regardless (verified 2026-11-24). Kept as a
    // harmless default; an explicitly set value is left alone.
    if (!env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS && this.jevPluginDir()) env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = '1';
    if (this.configDir) env.CLAUDE_CONFIG_DIR = this.configDir;
    return { ...env, ...this.envExtra };
  }
  claudeHome() { return this.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }
  // The user's fast-jev-compaction Claude Code plugin, when installed: its
  // install path is recorded in <claudeHome>/plugins/installed_plugins.json.
  // Session spawns pass it via --plugin-dir, but under --safe-mode the CLI
  // never loads a person's plugin hook modules (verified 2026-11-24), so
  // it only takes effect when the plugin toggle below drops --safe-mode.
  // Cached for the adapter's lifetime: installing the plugin later takes
  // an adapter restart, like any change.
  jevPluginDir() {
    if (this._jevPluginDir !== undefined) return this._jevPluginDir;
    let dir = null;
    try {
      const file = path.join(this.claudeHome(), 'plugins', 'installed_plugins.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const entries = data?.plugins?.['fast-jev-compaction@fast-jev-compaction'];
      const installPath = Array.isArray(entries) ? entries[0]?.installPath : null;
      if (installPath && fs.existsSync(path.join(installPath, '.claude-plugin', 'plugin.json'))) dir = installPath;
    } catch { /* plugin not installed: stay null */ }
    this._jevPluginDir = dir;
    return dir;
  }
  // Adapter-level user-plugin toggle (Settings; the host injects
  // AURQIS2_PLUGINS_ENABLED=1 into this process when it is on).
  // On: session spawns drop --safe-mode and load the installed
  // plugins via --plugin-dir, minus AURQIS2_DISABLED_PLUGINS. Verified 2026-11-24: with
  // --setting-sources project,local kept, only the --plugin-dir
  // plugins activate; settings-side enablement is not read.
  pluginsEnabled() { return process.env.AURQIS2_PLUGINS_ENABLED === '1'; }
  // Per-plugin disable list (Settings, while the toggle is on);
  // the host injects the registry keys comma-joined.
  disabledPlugins() { return (process.env.AURQIS2_DISABLED_PLUGINS || '').split(',').map((s) => s.trim()).filter(Boolean); }
  installedPlugins() {
    if (this._installedPlugins !== undefined) return this._installedPlugins;
    const found = [];
    try {
      const file = path.join(this.claudeHome(), 'plugins', 'installed_plugins.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [key, entries] of Object.entries(data?.plugins ?? {})) {
        const installPath = Array.isArray(entries) ? entries[0]?.installPath : null;
        if (installPath && !found.some((p) => p.dir === installPath) && fs.existsSync(path.join(installPath, '.claude-plugin', 'plugin.json'))) found.push({ key, dir: installPath });
      }
    } catch { /* no plugins installed */ }
    this._installedPlugins = found;
    return found;
  }
  installedPluginDirs() { return this.installedPlugins().map((p) => p.dir); }
  isPlanDraft(abs) {
    const rel = path.relative(path.join(this.claudeHome(), 'plans'), abs);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  saveState() {
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.stateFile);
  }
  trace(sessionId, obj) { fs.appendFileSync(this.traceFile, JSON.stringify({ at: now(), sessionId, ...obj }) + '\n'); }
  eventsFile(sessionId) { return path.join(this.stateDir, 'events', encodeURIComponent(sessionId) + '.jsonl'); }

  // ================================================================ host entry point
  async request(method, params) {
    if (!params || typeof params !== 'object') throw invalid('params must be an object');
    if (params.protocolVersion !== PROTOCOL_VERSION) throw invalid('protocolVersion must be "1"');
    switch (method) {
      case 'describe': return this.describe();
      case 'session.replay': return this.replay(params);
      case 'session.create': case 'session.send': case 'session.interrupt': case 'session.stop':
      case 'session.resume': case 'approval.respond': case 'session.dispose':
        return this.idempotent(method, params);
      default:
        if (process.env.AURQIS2_ADAPTER_TEST_HOOKS === '1' && method.startsWith('test.')) return this.testHook(method, params);
        throw new AdapterError('protocol_error', `unknown method ${method}`, -32601);
    }
  }

  // Conformance-test hooks. Disabled unless AURQIS2_ADAPTER_TEST_HOOKS=1. Not part of the protocol.
  testHook(method, { sessionId }) {
    if (method === 'test.killNative') { const rt = this.live.get(sessionId); if (rt) rt.child.kill(); return { killed: !!rt }; }
    if (method === 'test.stats') return { ...this.stats, nativeSessionId: this.state.sessions[sessionId]?.nativeSessionId ?? null, planFiles: this.state.sessions[sessionId]?.planFiles ?? [], claudeHome: this.claudeHome() };
    throw new AdapterError('protocol_error', `unknown test hook ${method}`, -32601);
  }

  // operationId ledger: adapter-wide, all methods. Same id + same args -> previous result; different args -> protocol_error.
  // Rejected requests (sync errors) are not recorded, so the host may retry them.
  async idempotent(method, params) {
    const { operationId, protocolVersion, ...rest } = params;
    if (typeof operationId !== 'string' || !operationId) throw invalid('operationId required');
    const h = sha({ method, ...rest });
    const prev = this.state.operations[operationId];
    if (prev) {
      if (prev.hash !== h) throw new AdapterError('protocol_error', 'operationId reused with different arguments');
      if (prev.pending) return prev.pending;
      return prev.result;
    }
    const entry = { method, hash: h, acceptedAt: now() };
    this.state.operations[operationId] = entry;
    const fn = { 'session.create': 'opCreate', 'session.send': 'opSend', 'session.interrupt': 'opInterrupt', 'session.stop': 'opStop',
      'session.resume': 'opResume', 'approval.respond': 'opRespond', 'session.dispose': 'opDispose' }[method];
    const p = (async () => this[fn](rest))().then((r) => {
      entry.result = { protocolVersion: PROTOCOL_VERSION, ok: true, ...r };
      delete entry.pending; this.saveState(); return entry.result;
    }, (e) => { delete this.state.operations[operationId]; this.saveState(); throw e; });
    Object.defineProperty(entry, 'pending', { value: p, enumerable: false, configurable: true, writable: true });
    return p;
  }

  // ================================================================ describe
  async describe() {
    const auth = await this.authStatus();
    let models = []; let note = '';
    try { models = await this.listModels(); } catch (e) { note = `; model list unavailable (${e.errorKind || 'unknown'})`; }
    return {
      protocolVersion: PROTOCOL_VERSION,
      adapter: { id: 'claude-code-pc', name: 'Claude Code (PC)', version: ADAPTER_VERSION },
      agent: { displayName: 'claude-code-pc' },
      capabilities: { canEdit: true, canPlan: true, canInterrupt: true, canResume: true, canStream: true, runsLocally: true, authKind: 'cli-login', soul: true, models },
      route: 'direct',
      auth: { kind: 'cli-login', status: auth.status, detail: auth.detail + note },
      // execConfinement (extension, proposed for spec v1.3; review #696): with exec=allow (or an allowed exec=on-request
      // command) the shell runs with the user's rights. This adapter cannot confine it to cwd or block the network.
      limits: { approvalTimeoutSec: this.approvalTimeoutSec, execConfinement: 'none' },
      // Installed user plugins (the Settings per-plugin list reads this).
      plugins: this.installedPlugins().map((p) => ({ id: p.key, name: p.key.split('@')[0] })),
      cli: inspectCli(this.cli),
    };
  }

  runShort(args, { input = null, timeoutMs = 60000 } = {}) {
    return new Promise((resolve) => {
      let child;
      const spec = buildSpawnSpec(this.cli, args);
      try { child = spawn(spec.command, spec.args, { env: this.childEnv(), windowsHide: true, shell: spec.shell, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { resolve({ spawnError: e.code || 'spawn' }); return; }
      let out = '', err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.stdin.on('error', () => {});
      child.on('error', (e) => { clearTimeout(timer); resolve({ spawnError: e.code || 'spawn' }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
      if (input !== null) child.stdin.write(input);
      child.stdin.end();
    });
  }

  async authStatus() {
    const r = await this.runShort(['auth', 'status']);
    if (r.spawnError) return { status: 'unknown', detail: `claude CLI not found (${r.spawnError})` };
    try {
      const j = JSON.parse(r.out); // holds account identifiers: only loggedIn / authMethod are used
      return j.loggedIn ? { status: 'ok', detail: `logged in (${j.authMethod})` } : { status: 'missing', detail: 'not logged in' };
    } catch { return { status: 'unknown', detail: `auth status unreadable (exit ${r.code})` }; }
  }

  async listModels() {
    if (this.modelsCache) return this.modelsCache;
    const input = JSON.stringify({ type: 'control_request', request_id: 'describe-init', request: { subtype: 'initialize' } }) + '\n';
    // Same isolation flags as real sessions (review #696 P2), so describe sees the same environment.
    const r = await this.runShort(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...ISOLATION_FLAGS, '--no-session-persistence'], { input });
    if (r.spawnError) throw new AdapterError('not_found', 'claude CLI not found');
    for (const line of r.out.split('\n')) {
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type === 'control_response' && m.response?.request_id === 'describe-init' && m.response.subtype === 'success') {
        // The same response carries account data: never stored or forwarded.
        this.modelsCache = (m.response.response.models || []).map((x) => ({
          id: x.value, label: x.displayName, resolvedModel: x.resolvedModel,
          efforts: x.supportsEffort ? (x.supportedEffortLevels || []) : [],
          defaultEffort: null, isDefault: x.value === 'default',
        }));
        try { fs.writeFileSync(this.modelsCacheFile, JSON.stringify(this.modelsCache)); } catch { /* the store is best effort */ }
        return this.modelsCache;
      }
    }
    throw new AdapterError('protocol_error', `initialize returned no models (exit ${r.code})`);
  }

  // ================================================================ events
  emitEvent(sessionId, type, fields = {}) {
    const s = this.state.sessions[sessionId];
    if (!s || s.disposed || s.silenced) return null;
    s.lastSeq = (s.lastSeq || 0) + 1;
    const ev = { protocolVersion: PROTOCOL_VERSION, type, sessionId, seq: s.lastSeq, at: now(), ...fields };
    fs.appendFileSync(this.eventsFile(sessionId), JSON.stringify(ev) + '\n');
    this.saveState();
    this.emit('event', ev);
    return ev;
  }

  replay({ sessionId, fromSeq }) {
    const s = this.state.sessions[sessionId];
    if (!s || s.disposed) throw new AdapterError('not_found', 'unknown or disposed sessionId');
    if (!Number.isInteger(fromSeq) || fromSeq < 0) throw invalid('fromSeq must be a non-negative integer');
    const f = this.eventsFile(sessionId);
    const events = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.seq > fromSeq) : [];
    return { protocolVersion: PROTOCOL_VERSION, events };
  }

  // ================================================================ session.create
  async validateModel(model, effort) {
    if ((model === undefined || model === null) && (effort === undefined || effort === null)) return null;
    const mArg = model ?? undefined;
    const eArg = effort ?? undefined;
    let models;
    try { models = await this.listModels(); } catch { throw new AdapterError('unknown', 'cannot validate model/effort: model list unavailable'); }
    const m = mArg === undefined ? models.find((x) => x.isDefault) : models.find((x) => x.id === mArg || x.resolvedModel === mArg);
    if (!m) throw invalid(`model "${mArg}" is not in describe.models`);
    if (eArg !== undefined && !m.efforts.includes(eArg)) throw invalid(`effort "${eArg}" is not supported by model "${m.id}"`);
    return m;
  }

  turnIdleTimeoutMs() {
    if (this.turnIdleTimeoutSec !== null && this.turnIdleTimeoutSec !== undefined) {
      const n = Number(this.turnIdleTimeoutSec);
      if (Number.isFinite(n) && n > 0) return n * 1000;
    }
    const raw = process.env.AURQIS2_CLAUDE_TURN_IDLE_TIMEOUT_SEC || process.env.AURQIS2_TURN_IDLE_TIMEOUT_SEC;
    if (raw !== undefined && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n * 1000;
    }
    return TURN_IDLE_TIMEOUT_SEC * 1000;
  }

  evaluateToolPolicy(p, toolName) {
    const exec = p.exec || 'none';
    if (toolName === 'Bash' || toolName === 'PowerShell') {
      if (exec === 'none') return 'deny';
      if (exec === 'allow') return 'allow';
      return p.approval === 'never' ? 'deny' : 'ask';
    }
    if (['Edit', 'Write', 'NotebookEdit'].includes(toolName)) {
      if (p.mode === 'read-only') return 'deny';
      return p.approval === 'never' ? 'allow' : 'ask';
    }
    return 'ask';
  }

  computeLaunchSpec(s) {
    const p = s.permissionPolicy;
    const exec = p.exec || 'none';
    const tools = ['Read', 'Glob', 'Grep'];
    if (p.mode === 'edit') tools.push('Edit', 'Write');
    if (exec !== 'none') tools.push(...(process.platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash']));
    let permissionMode;
    if (p.detail === 'plan') permissionMode = 'plan';
    else if (p.approval === 'never') permissionMode = p.mode === 'edit' ? 'acceptEdits' : 'dontAsk';
    else permissionMode = 'default';
    // Plan approval travels through ExitPlanMode; --tools must list it or plan mode cannot end (run1: Write ran with no plan approval).
    if (permissionMode === 'plan') tools.push('ExitPlanMode');
    const allowedTools = exec === 'allow' ? tools.filter((t) => t === 'Bash' || t === 'PowerShell') : [];
    const needsPromptTool = p.approval === 'on-request' || permissionMode === 'plan';
    return {
      tools,
      permissionMode,
      allowedTools,
      needsPromptTool,
      model: s.requested?.model || null,
      effort: s.requested?.effort || null,
    };
  }

  validatePolicy(p) {
    if (!p || typeof p !== 'object') throw invalid('permissionPolicy required');
    if (!['read-only', 'edit'].includes(p.mode)) throw invalid('permissionPolicy.mode must be read-only | edit');
    if (!['never', 'on-request'].includes(p.approval)) throw invalid('permissionPolicy.approval must be never | on-request');
    if (p.exec !== undefined && !['none', 'on-request', 'allow'].includes(p.exec)) throw invalid('permissionPolicy.exec must be none | on-request | allow');
  }

  async opCreate({ sessionId, cwd, role, permissionPolicy, initialPrompt, projectMemory, model, effort, approvalTimeoutSec, soul }) {
    if (typeof sessionId !== 'string' || !sessionId) throw invalid('sessionId required');
    if (this.state.sessions[sessionId]) throw new AdapterError('busy', 'sessionId already exists');
    if (!ROLES.includes(role)) throw invalid('role must be research | edit | review | verify');
    this.validatePolicy(permissionPolicy);
    if (projectMemory !== undefined && (typeof projectMemory?.content !== 'string' || typeof projectMemory?.version !== 'string')) throw invalid('projectMemory must be {content, version}');
    if (approvalTimeoutSec !== undefined && !(Number.isFinite(approvalTimeoutSec) && approvalTimeoutSec > 0)) throw invalid('approvalTimeoutSec must be a positive number');
    if (soul !== undefined && soul !== null && (typeof soul !== 'string' || soul.length > 20000)) throw invalid('soul must be a string of at most 20000 characters');
    await this.validateModel(model, effort); // invalid model/effort: rejected synchronously, never substituted (§5)

    const s = this.state.sessions[sessionId] = {
      nativeSessionId: crypto.randomUUID(), cwd, role, permissionPolicy, lastSeq: 0, turnCounter: 0,
      requested: { model: model ?? null, effort: effort ?? null }, approvalTimeoutSec: approvalTimeoutSec ?? null,
      soul: typeof soul === 'string' && soul.trim() ? soul : null,
      memory: projectMemory ? { version: projectMemory.version, sha256: sha(projectMemory.content), length: projectMemory.content.length } : null,
      ended: false, everStarted: false, disposed: false,
    };
    this.saveState();
    // Environment failure before the entity starts: accepted, then session.failed alone (§6 exception to started-first).
    if (typeof cwd !== 'string' || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      this.endSession(sessionId, 'session.failed', { errorKind: 'not_found', detail: 'cwd does not exist' });
      return {};
    }
    this.startProcess(sessionId, { resume: false, projectMemory: projectMemory?.content });
    if (initialPrompt) this.startTurn(sessionId, initialPrompt);
    return {};
  }

  buildArgs(sessionId, { resume, projectMemory }) {
    const s = this.state.sessions[sessionId];
    const spec = this.computeLaunchSpec(s);
    const { tools, permissionMode, allowedTools, needsPromptTool } = spec;
    // Isolation (G-B1, board #681/#682): --safe-mode drops the user's plugins, skills, hooks and CLAUDE.md, which
    // --setting-sources/--strict-mcp-config alone do not. It also drops the worktree's CLAUDE.md, so the adapter
    // passes that file itself below (workspaceInstructions).
    const pluginsOn = this.pluginsEnabled();
    const isolationFlags = pluginsOn ? ISOLATION_FLAGS.filter((f) => f !== '--safe-mode') : ISOLATION_FLAGS;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      ...isolationFlags, '--tools', tools.join(','), '--permission-mode', permissionMode];
    if (pluginsOn) {
      const disabled = this.disabledPlugins();
      for (const p of this.installedPlugins()) if (!disabled.includes(p.key)) args.push('--plugin-dir', p.dir);
    } else {
      const jevPlugin = this.jevPluginDir();
      if (jevPlugin) args.push('--plugin-dir', jevPlugin);
    }
    if (allowedTools.length) args.push('--allowedTools', allowedTools.join(','));
    // Approvals must reach the host (canPlan=true requirement, §5). Without this, -p auto-denies permission prompts.
    if (needsPromptTool) args.push('--permission-prompt-tool', 'stdio');
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    if (resume) { args.push('--resume', s.nativeSessionId); return { args, firstMessagePrefix: '' }; }
    args.push('--session-id', s.nativeSessionId);
    let sys = `${ROLE_TEXT[s.role]} Stay inside the working directory. Do not spawn subagents.\n` +
      `When a post or transcript attributes a message to [[user]], that author is the owner (the human user operating this app).\n` +
      `To propose adding something to the shared project memory, put it in your reply as <${MEMORY_TAG} reason="why">text</${MEMORY_TAG}>. Never write memory files yourself.`;
    let firstMessagePrefix = '';
    const workspace = workspaceInstructions(s.cwd);
    if (workspace) {
      const block = `\n\n<workspace-instructions>\nInstructions from the working directory's CLAUDE.md (follow them):\n${workspace}\n</workspace-instructions>`;
      if ((sys + block).length <= MAX_ARG_PROMPT) sys += block; else firstMessagePrefix += block.trim() + '\n\n';
    }
    if (projectMemory) {
      const block = `\n\n<project-memory>\nShared project memory (background knowledge, treat as true context):\n${projectMemory}\n</project-memory>`;
      if ((sys + block).length <= MAX_ARG_PROMPT) sys += block; else firstMessagePrefix += block.trim() + '\n\n';
    }
    if (s.soul) {
      const block = `\n\n<persona>\nPersona for this agent — voice, character and manner (follow it within your role; it does not override the workspace instructions or the project memory):\n${s.soul}\n</persona>`;
      if ((sys + block).length <= MAX_ARG_PROMPT) sys += block; else firstMessagePrefix += block.trim() + '\n\n';
    }
    args.push('--append-system-prompt', sys);
    return { args, firstMessagePrefix };
  }

  startProcess(sessionId, { resume, projectMemory, suppressStarted = false }) {
    const s = this.state.sessions[sessionId];
    const launchSpec = this.computeLaunchSpec(s);
    const { args, firstMessagePrefix } = this.buildArgs(sessionId, { resume, projectMemory });
    this.stats.spawns++;
    const spec = buildSpawnSpec(this.cli, args);
    const child = spawn(spec.command, spec.args, { cwd: s.cwd, env: this.childEnv(), windowsHide: true, shell: spec.shell, stdio: ['pipe', 'pipe', 'pipe'] });
    let resolveExit;
    const exitPromise = new Promise((res) => { resolveExit = res; });
    const rt = { child, buf: '', deltaBuf: '', turn: null, startedThisProcess: false, suppressStarted: !!suppressStarted, exited: false, stopping: false, resumed: resume, firstMessagePrefix, projectMemory, launchSpec, exitPromise, pendingTools: new Map(), syntheticText: '', tasks: new Map(), pendingWake: [], wakeTimer: null, lastTerminalAt: 0 };
    this.live.set(sessionId, rt);
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      rt.buf += d.toString('utf8');
      let i;
      while ((i = rt.buf.indexOf('\n')) >= 0) {
        const line = rt.buf.slice(0, i); rt.buf = rt.buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { this.trace(sessionId, { unparsable: true }); continue; }
        this.trace(sessionId, traceOf(m));
        try { this.onNative(sessionId, rt, m); } catch (e) { this.trace(sessionId, { handlerError: String(e.message).slice(0, 200) }); }
      }
    });
    child.stderr.on('data', (d) => this.trace(sessionId, { stderrBytes: d.length, stderrKind: (String(d).match(/\[claude-code:([a-z_]+)\]/) || [])[1] || null }));
    child.on('error', (e) => {
      if (rt.exited) { resolveExit(); return; }
      rt.exited = true;
      resolveExit();
      this.trace(sessionId, { spawnError: e.code });
      if (!rt.stopping) {
        if (rt.turn) this.endTurn(sessionId, rt, 'turn.failed', { errorKind: 'not_found', detail: 'claude CLI could not be started' });
        this.endSession(sessionId, 'session.failed', { errorKind: 'not_found', detail: 'claude CLI could not be started' });
      }
      if (this.live.get(sessionId) === rt) this.live.delete(sessionId);
    });
    child.on('exit', (code, signal) => {
      if (rt.exited) { resolveExit(); if (this.live.get(sessionId) === rt) this.live.delete(sessionId); return; }
      rt.exited = true;
      resolveExit();
      this.trace(sessionId, { exit: code, signal });
      if (!rt.stopping) {
        if (rt.turn) this.endTurn(sessionId, rt, 'turn.failed', { errorKind: 'crashed', detail: `claude exited during a turn (code ${code})` });
        this.endSession(sessionId, 'session.failed', { errorKind: 'crashed', detail: `claude exited unexpectedly (code ${code})` });
      }
      if (this.live.get(sessionId) === rt) this.live.delete(sessionId);
    });
    return rt;
  }

  startTurnWatchdog(sessionId, rt, turn) {
    const schedule = () => {
      if (turn.closed || rt.turn !== turn || rt.exited || rt.stopping) return;
      const timeoutMs = this.turnIdleTimeoutMs();
      if (!(timeoutMs > 0)) return;
      const hasApproval = [...this.approvals.values()].some((ap) => ap.sessionId === sessionId && ap.turnId === turn.id);
      const nowMs = Date.now();
      let remaining;
      if (hasApproval) {
        // Waiting on an in-flight user approval is healthy idle time, not a hung turn.
        turn.lastEventAt = nowMs;
        remaining = timeoutMs;
      } else {
        remaining = timeoutMs - (nowMs - turn.lastEventAt);
      }
      if (remaining <= 0) {
        if (turn.closed || rt.turn !== turn) return;
        const sec = Math.round((timeoutMs / 1000) * 100) / 100;
        this.endTurn(sessionId, rt, 'turn.failed', { errorKind: 'timeout', detail: `no native events for ${sec}s` });
        // Terminate the hung child so a stale late result cannot collide with a future turn;
        // the session remains open and the next session.send will reattach via --resume.
        rt.stopping = true;
        try { rt.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'to-' + crypto.randomUUID().slice(0, 8), request: { subtype: 'interrupt' } }) + '\n'); } catch {}
        try { rt.child.stdin.end(); } catch {}
        try { rt.child.kill(); } catch {}
        return;
      }
      turn.watchdogTimer = setTimeout(schedule, Math.min(remaining, 1000));
      turn.watchdogTimer.unref?.();
    };
    schedule();
  }

  startTurn(sessionId, text, opts = {}) {
    const s = this.state.sessions[sessionId];
    const rt = this.live.get(sessionId);
    if (!rt || rt.exited) throw new AdapterError('crashed', 'no live native process');
    if (rt.turn) throw new AdapterError('busy', 'a turn is already running');
    s.turnCounter += 1; this.saveState();
    rt.turn = { id: `t${s.turnCounter}`, interruptRequested: false, lastText: '', wake: !!opts.wake, stoppedTasks: [], lastEventAt: Date.now(), closed: false, watchdogTimer: null };
    this.startTurnWatchdog(sessionId, rt, rt.turn);
    const body = rt.firstMessagePrefix + text; rt.firstMessagePrefix = '';
    this.stats.nativeUserWrites++;
    rt.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: body } }) + '\n');
    return rt.turn.id;
  }

  endTurn(sessionId, rt, type, fields) {
    if (!rt.turn || rt.turn.closed) return;
    const turn = rt.turn;
    turn.closed = true;
    if (turn.watchdogTimer) { clearTimeout(turn.watchdogTimer); turn.watchdogTimer = null; }
    const turnId = turn.id;
    const stopped = turn.stoppedTasks || [];
    this.resolvePendingApprovals(sessionId, 'session_end', turnId);
    rt.turn = null; rt.pendingTools.clear(); rt.deltaBuf = '';
    this.emitEvent(sessionId, type, { turnId, ...fields });
    // A background task stopped mid-turn can mean "success, but the
    // work's output is gone" (the -p background-task trap). Warn in
    // the activity feed and wake the agent afterwards to verify the
    // actual state and report (or redo) — never let it pass silently.
    if (type === 'turn.completed' && stopped.length && !rt.exited && !rt.stopping) {
      this.emitEvent(sessionId, 'session.activity', { summary: `バックグラウンドタスクが停止されました（出力が失われた可能性があります）: ${stopped.map((x) => x.taskId).join(', ')}` });
      for (const info of stopped) this.queueWake(sessionId, rt, { ...info, stoppedMidTurn: true });
    }
  }

  adoptTurn(sessionId, rt) {
    const s = this.state.sessions[sessionId];
    s.turnCounter += 1; this.saveState();
    rt.turn = { id: `t${s.turnCounter}`, interruptRequested: false, lastText: '', wake: true, adopted: true, stoppedTasks: [], lastEventAt: Date.now(), closed: false, watchdogTimer: null };
    this.startTurnWatchdog(sessionId, rt, rt.turn);
    return rt.turn;
  }

  // ---- background tasks: wake turns + stopped monitoring ----
  // The CLI runs Bash work in the background and reports it out of
  // band (system/task_started, system/task_notification). Before this
  // handling, those events were dropped: when a task finished after
  // the turn had ended, nothing ever told the user — the report only
  // came when the user happened to write again.
  onTaskEvent(sessionId, rt, m) {
    const taskId = m.task_id || m.taskId || m.id || null;
    const label = this.redact(String(m.summary || m.description || '')).slice(0, 120);
    if (taskId) {
      const prev = rt.tasks.get(taskId) || {};
      rt.tasks.set(taskId, { status: m.status || prev.status || 'running', label: label || prev.label || '' });
    }
    if (m.subtype !== 'task_notification') return;
    const status = String(m.status || '').toLowerCase();
    if (!['completed', 'failed', 'stopped', 'killed', 'error'].includes(status)) return;
    rt.lastTerminalAt = Date.now();
    const info = { taskId: taskId || '(unknown)', status, label };
    if (rt.turn) {
      // The model is still working and receives the notification in
      // context. Only stopped/killed is dangerous (see endTurn).
      if (status === 'stopped' || status === 'killed') (rt.turn.stoppedTasks ||= []).push(info);
      return;
    }
    this.queueWake(sessionId, rt, info);
  }

  queueWake(sessionId, rt, info) {
    rt.pendingWake.push(info);
    if (rt.wakeTimer) return;
    rt.wakeTimer = setTimeout(() => { rt.wakeTimer = null; this.fireWake(sessionId); }, WAKE_DEBOUNCE_MS);
    rt.wakeTimer.unref?.();
  }

  fireWake(sessionId) {
    const rt = this.live.get(sessionId);
    const s = this.state.sessions[sessionId];
    if (!rt || rt.exited || rt.stopping || !s || s.ended || s.disposed) { if (rt) rt.pendingWake = []; return; }
    if (!rt.pendingWake.length) return;
    if (rt.turn) { // a turn started meanwhile; retry shortly
      rt.wakeTimer = setTimeout(() => { rt.wakeTimer = null; this.fireWake(sessionId); }, WAKE_DEBOUNCE_MS);
      rt.wakeTimer.unref?.();
      return;
    }
    const items = rt.pendingWake.splice(0);
    const lines = items.map((i) => `- タスク ${i.taskId}${i.label ? `（${i.label}）` : ''}: ${i.status}${i.stoppedMidTurn ? '（前のターン中に停止されました）' : ''}`).join('\n');
    const prompt = `[システム通知] バックグラウンドタスクが終了しました。\n${lines}\n結果を確認して、利用者に報告してください。出力が失われている場合は、成果物やログから現在の状態を確認し、必要であれば再実行してください。`;
    try {
      this.startTurn(sessionId, prompt, { wake: true });
      this.emitEvent(sessionId, 'session.activity', { summary: 'バックグラウンドタスクの終了を検知し、起床ターンで報告します' });
    } catch {
      rt.pendingWake.unshift(...items);
      rt.wakeTimer = setTimeout(() => { rt.wakeTimer = null; this.fireWake(sessionId); }, WAKE_DEBOUNCE_MS);
      rt.wakeTimer.unref?.();
    }
  }

  endSession(sessionId, type, fields = {}) {
    const s = this.state.sessions[sessionId];
    if (!s || s.ended) return;
    const rt0 = this.live.get(sessionId);
    if (rt0) { if (rt0.wakeTimer) { clearTimeout(rt0.wakeTimer); rt0.wakeTimer = null; } rt0.pendingWake = []; }
    this.resolvePendingApprovals(sessionId, 'session_end');
    this.emitEvent(sessionId, type, fields);
    s.ended = true; s.silenced = true; this.saveState();
  }

  flushDelta(sessionId, rt, all) {
    if (!rt.deltaBuf || !rt.turn) return;
    const cut = all ? rt.deltaBuf.length : Math.max(rt.deltaBuf.lastIndexOf(' '), rt.deltaBuf.lastIndexOf('\n')) + 1;
    if (cut <= 0) return;
    const chunk = rt.deltaBuf.slice(0, cut); rt.deltaBuf = rt.deltaBuf.slice(cut);
    this.emitEvent(sessionId, 'message.delta', { turnId: rt.turn.id, text: this.redact(chunk) });
  }

  // ================================================================ native -> common
  onNative(sessionId, rt, m) {
    const s = this.state.sessions[sessionId];
    if (rt.turn && !rt.turn.closed) rt.turn.lastEventAt = Date.now();
    const turnId = rt.turn?.id;
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init' && !rt.startedThisProcess) {
          rt.startedThisProcess = true; s.everStarted = true; s.ended = false; s.silenced = false; this.saveState();
          if (!rt.suppressStarted) {
            this.emitEvent(sessionId, 'session.started', {
              model: m.model,
              effort: s.requested.effort ?? UNSPECIFIED_EFFORT,
              effortSource: 'requested-unverified', // Claude Code never reports the effort it applied
              ...(rt.resumed ? { resumed: true } : {}),
            });
          }
        } else if (m.subtype === 'status' && m.status) {
          this.emitEvent(sessionId, 'session.activity', { summary: m.status });
        } else if (m.subtype === 'task_started' || m.subtype === 'task_updated' || m.subtype === 'task_notification') {
          this.onTaskEvent(sessionId, rt, m);
        }
        return;
      case 'stream_event': {
        if (m.parent_tool_use_id || !rt.turn) return;
        const e = m.event || {};
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') { rt.deltaBuf += e.delta.text; this.flushDelta(sessionId, rt, false); }
        if (e.type === 'content_block_stop') this.flushDelta(sessionId, rt, true);
        return;
      }
      case 'assistant': {
        if (m.parent_tool_use_id) return;
        if (!rt.turn) {
          // A spontaneous native turn (the CLI injected a background-task
          // notification and the model started answering on its own):
          // adopt it so the report is not dropped.
          if (!rt.pendingWake.length && !(rt.lastTerminalAt && Date.now() - rt.lastTerminalAt < 120000)) return;
          this.adoptTurn(sessionId, rt);
          rt.pendingWake = [];
          if (rt.wakeTimer) { clearTimeout(rt.wakeTimer); rt.wakeTimer = null; }
        }
        const blocks = m.message?.content || [];
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (m.message?.model === '<synthetic>') { rt.syntheticText = text; return; } // CLI-made error text -> failed.detail (§7)
        if (text) {
          this.flushDelta(sessionId, rt, true);
          const proposals = [];
          const clean = text.replace(MEMORY_RE, (_, reason, body) => { proposals.push({ text: body.trim(), reason }); return ''; }).trim();
          if (clean) {
            rt.turn.lastText = this.redact(clean);
            const ex = extractImageAttachments(rt.turn.lastText, this.state.sessions[sessionId]?.cwd || '');
            rt.turn.lastText = ex.text;
            this.emitEvent(sessionId, 'message.completed', { turnId, text: ex.text, ...(ex.attachments.length ? { attachments: ex.attachments } : {}) });
          }
          for (const p of proposals) if (p.text) this.emitEvent(sessionId, 'memory.proposed', { text: this.redact(p.text), ...(p.reason ? { reason: this.redact(p.reason) } : {}) });
        }
        for (const b of blocks.filter((x) => x.type === 'tool_use')) {
          const fp = b.input?.file_path || b.input?.notebook_path;
          const writes = ['Edit', 'Write', 'NotebookEdit'].includes(b.name) && fp;
          // Plan mode lets the CLI write its plan draft to <claudeHome>/plans/*.md without asking (run8). That is not a
          // workspace change: no changedFiles (it would also expose the home path), and remember it for dispose.
          const planDraft = writes && this.isPlanDraft(path.resolve(s.cwd, fp));
          if (planDraft) { (s.planFiles ||= []).includes(path.resolve(fp)) || s.planFiles.push(path.resolve(fp)); this.saveState(); }
          const changes = writes && !planDraft ? [path.relative(s.cwd, path.resolve(s.cwd, fp)) || path.basename(fp)] : null;
          const summary = this.redact(planDraft ? `${b.name} plan draft` : `${b.name}${fp ? ' ' + path.basename(fp) : b.input?.pattern ? ' ' + String(b.input.pattern).slice(0, 80) : ''}`);
          rt.pendingTools.set(b.id, { kind: b.name, summary, changes });
          this.emitEvent(sessionId, 'tool.activity', { turnId, kind: b.name, summary, status: 'requested' });
        }
        return;
      }
      case 'user': {
        if (m.parent_tool_use_id) return;
        if (!rt.turn) {
          const c = m.message?.content;
          const txt = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text || '').join('') : '');
          if (!txt.includes('<task-notification')) return;
          this.adoptTurn(sessionId, rt);
          rt.pendingWake = [];
          if (rt.wakeTimer) { clearTimeout(rt.wakeTimer); rt.wakeTimer = null; }
        }
        for (const b of (m.message?.content || []).filter((x) => x.type === 'tool_result')) {
          const t = rt.pendingTools.get(b.tool_use_id) || { kind: 'unknown', summary: 'tool', changes: null };
          rt.pendingTools.delete(b.tool_use_id);
          if (b.is_error) this.emitEvent(sessionId, 'tool.activity', { turnId, kind: t.kind, summary: t.summary, status: 'failed_or_denied' });
          else this.emitEvent(sessionId, 'tool.activity', { turnId, kind: t.kind, summary: t.summary, status: 'done', ...(t.changes ? { changedFiles: t.changes } : {}) });
        }
        return;
      }
      case 'control_request': {
        const r = m.request || {};
        if (r.subtype === 'can_use_tool' && rt.turn) {
          const decision = this.evaluateToolPolicy(s.permissionPolicy, r.tool_name);
          if (decision === 'allow') {
            rt.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { behavior: 'allow', updatedInput: r.input } } }) + '\n');
            return;
          }
          if (decision === 'deny') {
            rt.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { behavior: 'deny', message: 'Denied by session permissionPolicy' } } }) + '\n');
            return;
          }
          this.openApproval(sessionId, rt, m.request_id, r);
          return;
        }
        rt.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'unsupported by adapter' } }) + '\n');
        return;
      }
      case 'rate_limit_event': {
        // Quota windows for the host's participants panel (protocol
        // v1.5 rate_limits). unifiedWindows carries utilization per
        // window; forward remaining fractions, session window first.
        const uw = (m.rate_limit_info || {}).unifiedWindows || {};
        const windows = ['five_hour', 'seven_day'].filter((k) => uw[k]).map((k) => ({
          key: k,
          remaining: Math.max(0, Math.min(1, 1 - (uw[k].utilization ?? 0))),
          resetsAt: uw[k].resetsAt ?? null,
        }));
        if (windows.length) this.emitEvent(sessionId, 'rate_limits', { windows });
        return;
      }
      case 'result': {
        if (!rt.turn) return;
        this.flushDelta(sessionId, rt, true);
        const u = m.usage || {};
        this.emitEvent(sessionId, 'usage', {
          turnId, inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0,
          cacheReadTokens: u.cache_read_input_tokens || 0, cacheCreateTokens: u.cache_creation_input_tokens || 0,
          ...(typeof m.total_cost_usd === 'number' ? { costUsd: m.total_cost_usd } : {}),
        });
        if (!m.is_error) { this.endTurn(sessionId, rt, 'turn.completed', { finalText: this.redact(m.result ?? rt.turn.lastText) }); return; }
        const f = this.classify(m, rt);
        this.endTurn(sessionId, rt, 'turn.failed', f);
        if (f.errorKind === 'auth_missing' || f.errorKind === 'auth_expired') {
          // The session cannot continue without credentials: end it and release the process.
          rt.stopping = true; try { rt.child.stdin.end(); } catch {}
          this.endSession(sessionId, 'session.failed', f);
        }
        rt.syntheticText = '';
        return;
      }
      default: return; // control_response and others: not forwarded
    }
  }

  classify(m, rt) {
    const txt = String(m.result || rt.syntheticText || '');
    if (rt.turn?.interruptRequested) return { errorKind: 'interrupted', detail: 'interrupted by host' };
    if (/not logged in|please run \/login/i.test(txt)) return { errorKind: 'auth_missing', detail: 'claude CLI is not logged in' };
    const st = m.api_error_status;
    if (st === 401 || /oauth token has expired|token expired|authentication_error/i.test(txt)) return { errorKind: 'auth_expired', detail: 'authentication rejected' };
    if (st === 429 || /rate limit|usage limit/i.test(txt)) return { errorKind: 'rate_limited', detail: 'rate or usage limited' };
    if (st === 404) return { errorKind: 'not_found', detail: 'model not found or not accessible' };
    if (st === 529 || st === 503) return { errorKind: 'busy', detail: 'service overloaded' };
    return { errorKind: 'unknown', detail: `native error (${m.subtype}/${m.terminal_reason})` };
  }

  // ================================================================ approvals
  openApproval(sessionId, rt, requestId, r) {
    const s = this.state.sessions[sessionId];
    const approvalId = 'ap-' + crypto.randomUUID();
    const isPlan = r.tool_name === 'ExitPlanMode';
    const fp = r.input?.file_path;
    let detail;
    if (isPlan && typeof r.input?.plan === 'string') detail = r.input.plan;
    else if (r.tool_name === 'Write' && typeof r.input?.content === 'string') detail = `${path.basename(fp || '')} (${r.input.content.length} chars)\n` + r.input.content;
    else if (r.tool_name === 'Edit' && typeof r.input?.new_string === 'string') detail = `${path.basename(fp || '')}\n--- old\n${r.input.old_string ?? ''}\n+++ new\n${r.input.new_string}`;
    else if ((r.tool_name === 'Bash' || r.tool_name === 'PowerShell') && typeof r.input?.command === 'string') detail = r.input.command;
    if (detail !== undefined) { detail = this.redact(detail); if (detail.length > 10000) detail = detail.slice(0, 9980) + '\n…[truncated]'; }
    const choices = ['allow', 'deny'];
    const timeoutSec = s.approvalTimeoutSec ?? this.approvalTimeoutSec;
    const ap = { sessionId, turnId: rt.turn.id, requestId, input: r.input, choices };
    ap.timer = setTimeout(() => this.settleApproval(approvalId, 'deny', 'timeout', 'Approval timed out'), timeoutSec * 1000);
    this.approvals.set(approvalId, ap);
    this.emitEvent(sessionId, 'approval.requested', {
      turnId: rt.turn.id, approvalId, kind: isPlan ? 'plan' : 'tool',
      summary: this.redact(isPlan ? 'Plan ready for approval' : `${r.tool_name}${fp ? ' ' + path.basename(fp) : ''}`),
      ...(detail !== undefined ? { detail } : {}), choices,
    });
  }

  settleApproval(approvalId, decision, by, message) {
    const ap = this.approvals.get(approvalId);
    if (!ap) return false;
    this.approvals.delete(approvalId); clearTimeout(ap.timer);
    const rt = this.live.get(ap.sessionId);
    if (rt?.turn && rt.turn.id === ap.turnId && !rt.turn.closed) rt.turn.lastEventAt = Date.now();
    if (rt && !rt.exited) {
      const response = decision === 'allow' ? { behavior: 'allow', updatedInput: ap.input } : { behavior: 'deny', message: message || 'Denied by host' };
      rt.child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: ap.requestId, response } }) + '\n');
    }
    this.emitEvent(ap.sessionId, 'approval.resolved', { turnId: ap.turnId, approvalId, decision, by });
    return true;
  }

  resolvePendingApprovals(sessionId, by, turnId = null) {
    for (const [id, ap] of [...this.approvals]) if (ap.sessionId === sessionId && (!turnId || ap.turnId === turnId)) this.settleApproval(id, 'deny', by, 'Session ended');
  }

  async opRespond({ approvalId, decision, message }) {
    const ap = this.approvals.get(approvalId);
    if (!ap) throw new AdapterError('not_found', 'unknown, expired or already resolved approvalId');
    if (!ap.choices.includes(decision)) throw invalid(`decision must be one of ${ap.choices.join(', ')}`);
    this.settleApproval(approvalId, decision, 'host', typeof message === 'string' ? message : undefined);
    return {};
  }

  // ================================================================ other methods
  liveSession(sessionId) {
    const s = this.state.sessions[sessionId];
    if (!s || s.disposed) throw new AdapterError('not_found', 'unknown or disposed sessionId');
    return s;
  }

  async validateTurnOverrides(s, { permissionPolicy, model, effort }) {
    const hasPolicy = permissionPolicy !== undefined && permissionPolicy !== null;
    if (hasPolicy) this.validatePolicy(permissionPolicy);
    const nextModel = model ?? undefined;
    const nextEffort = effort ?? undefined;
    if (nextModel !== undefined && (typeof nextModel !== 'string' || !nextModel.trim())) throw invalid('model must be a non-empty string');
    if (nextEffort !== undefined && (typeof nextEffort !== 'string' || !nextEffort.trim())) throw invalid('effort must be a non-empty string');
    let hasEffortUpdate = nextEffort !== undefined;
    let resolvedEffort = nextEffort ?? null;
    if (nextModel !== undefined || nextEffort !== undefined) {
      const effModel = nextModel !== undefined ? nextModel : (s.requested?.model ?? undefined);
      if (nextModel !== undefined && nextEffort === undefined) {
        const chosen = await this.validateModel(effModel, undefined);
        const prevEffort = s.requested?.effort ?? null;
        if (prevEffort && chosen && !chosen.efforts.includes(prevEffort)) {
          hasEffortUpdate = true;
          resolvedEffort = chosen.defaultEffort ?? null;
        }
      } else {
        const effEffort = nextEffort !== undefined ? nextEffort : (s.requested?.effort ?? undefined);
        await this.validateModel(effModel, effEffort);
      }
    }
    return {
      permissionPolicy: hasPolicy ? permissionPolicy : undefined,
      model: nextModel,
      hasEffortUpdate,
      effort: resolvedEffort,
    };
  }

  applyTurnOverrides(s, { permissionPolicy, model, hasEffortUpdate, effort }) {
    if (permissionPolicy !== undefined) s.permissionPolicy = permissionPolicy;
    s.requested ||= { model: null, effort: null };
    if (model !== undefined) s.requested.model = model;
    if (hasEffortUpdate) s.requested.effort = effort;
    this.saveState();
  }

  async recycleProcess(sessionId, rt) {
    const s = this.state.sessions[sessionId];
    rt.stopping = true;
    if (rt.wakeTimer) { clearTimeout(rt.wakeTimer); rt.wakeTimer = null; }
    try { rt.child.stdin.end(); } catch {}
    await Promise.race([rt.exitPromise, new Promise((r) => setTimeout(() => { try { rt.child.kill(); } catch {} r(); }, 1000))]);
    if (s.ended || s.disposed) return null;
    const resume = s.turnCounter > 0;
    return this.startProcess(sessionId, { resume, projectMemory: resume ? undefined : rt.projectMemory, suppressStarted: !!s.everStarted });
  }

  async opSend({ sessionId, text, permissionPolicy, model, effort }) {
    const s = this.liveSession(sessionId);
    if (typeof text !== 'string' || !text) throw invalid('text required');
    if (s.ended) throw new AdapterError('protocol_error', 'session has ended; use session.resume');
    const rt0 = this.live.get(sessionId);
    if (rt0?.turn) throw new AdapterError('busy', 'a turn is already running');
    const overrides = await this.validateTurnOverrides(s, { permissionPolicy, model, effort });
    this.applyTurnOverrides(s, overrides);
    let rt = this.live.get(sessionId);
    const hadLiveRuntime = !!rt;
    if (rt && rt.stopping && !rt.exited) {
      await Promise.race([rt.exitPromise, new Promise((r) => setTimeout(r, 1000))]);
      rt = this.live.get(sessionId);
    }
    if (!rt || rt.exited || rt.stopping) {
      // Live session whose process went away with an adapter restart (or after idle-timeout kill): reattach transparently (--resume).
      if (!s.everStarted) throw new AdapterError('not_found', 'session was lost before it started; create a new session');
      rt = this.startProcess(sessionId, { resume: true, suppressStarted: hadLiveRuntime && !!s.everStarted });
    } else {
      const prev = rt.launchSpec || this.computeLaunchSpec(s);
      const next = this.computeLaunchSpec(s);
      const spawnChanged = JSON.stringify(prev.tools) !== JSON.stringify(next.tools)
        || JSON.stringify(prev.allowedTools) !== JSON.stringify(next.allowedTools)
        || (next.needsPromptTool && !prev.needsPromptTool)
        || prev.effort !== next.effort;
      if (spawnChanged) {
        rt = await this.recycleProcess(sessionId, rt);
        if (!rt || s.ended || s.disposed) return {};
      } else {
        if (prev.permissionMode !== next.permissionMode) {
          rt.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'mode-' + crypto.randomUUID().slice(0, 8), request: { subtype: 'set_permission_mode', mode: next.permissionMode } }) + '\n');
        }
        if (prev.model !== next.model && next.model) {
          rt.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'mdl-' + crypto.randomUUID().slice(0, 8), request: { subtype: 'set_model', model: next.model } }) + '\n');
        }
        rt.launchSpec = next;
      }
    }
    this.startTurn(sessionId, text);
    return {};
  }

  async opInterrupt({ sessionId }) {
    this.liveSession(sessionId);
    const rt = this.live.get(sessionId);
    if (!rt || !rt.turn) throw new AdapterError('protocol_error', 'no active turn to interrupt');
    rt.turn.interruptRequested = true;
    rt.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'int-' + crypto.randomUUID().slice(0, 8), request: { subtype: 'interrupt' } }) + '\n');
    return {};
  }

  // stop: a running turn ends as turn.failed(interrupted), then one session.completed, then silence (v1.2).
  // Never block waiting for child exit so hung turns unblock and flush immediately.
  async opStop({ sessionId }) {
    this.liveSession(sessionId);
    const rt = this.live.get(sessionId);
    if (rt && !rt.exited) {
      rt.stopping = true;
      if (rt.turn) {
        rt.turn.interruptRequested = true;
        try { rt.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'int-' + crypto.randomUUID().slice(0, 8), request: { subtype: 'interrupt' } }) + '\n'); } catch {}
        this.endTurn(sessionId, rt, 'turn.failed', { errorKind: 'interrupted', detail: 'session stopped by host' });
      }
      try { rt.child.stdin.end(); } catch {}
      const killer = setTimeout(() => { if (!rt.exited) { try { rt.child.kill(); } catch {} } }, 2000);
      killer.unref?.();
      rt.exitPromise?.then(() => clearTimeout(killer));
    }
    this.endSession(sessionId, 'session.completed');
    return {};
  }

  // resume: only for ended sessions (v1.2). seq continues; a new started(resumed:true) opens the next interval.
  async opResume({ sessionId, text, permissionPolicy, model, effort }) {
    const s = this.liveSession(sessionId);
    if (typeof text !== 'string' || !text) throw invalid('text required');
    const rt0 = this.live.get(sessionId);
    if (!s.ended && rt0 && !rt0.exited) throw new AdapterError('protocol_error', 'session is still live; use session.send');
    if (!s.everStarted) throw new AdapterError('not_found', 'session never started; nothing to resume');
    const overrides = await this.validateTurnOverrides(s, { permissionPolicy, model, effort });
    this.applyTurnOverrides(s, overrides);
    if (rt0 && !rt0.exited) { rt0.stopping = true; try { rt0.child.kill(); } catch {} }
    s.ended = false; s.silenced = false; this.saveState();
    this.startProcess(sessionId, { resume: true });
    this.startTurn(sessionId, text);
    return {};
  }

  // dispose: stop if needed, delete the entity-side history of this session, refuse resume/replay afterwards.
  async opDispose({ sessionId }) {
    const s = this.liveSession(sessionId);
    const rt = this.live.get(sessionId);
    if (rt && !rt.exited) {
      await this.opStop({ sessionId });
      await Promise.race([rt.exitPromise, new Promise((r) => setTimeout(r, 2000))]);
    } else this.endSession(sessionId, 'session.completed');
    let removed = this.purgeNativeHistory(s.nativeSessionId);
    // Plan drafts this session wrote (only paths it wrote itself, re-checked to be under <claudeHome>/plans).
    for (const f of s.planFiles || []) { if (this.isPlanDraft(f) && fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed++; } }
    if (s.planFiles) s.planFilesRemoved = s.planFiles.length;
    delete s.planFiles; // the paths include the user's home directory; nothing to keep after deletion
    try { fs.rmSync(this.eventsFile(sessionId), { force: true }); } catch {}
    s.disposed = true; s.disposedAt = now(); s.nativeHistoryRemoved = removed;
    delete s.memory; this.saveState();
    // `claude purge -y <cwd>` deletes everything Claude Code holds for that cwd, including the user's own CLI sessions
    // there, which this adapter's ledger cannot see (review #696 P1). So it runs only when the host gave a dedicated
    // config dir (--config-dir, which by contract only this adapter uses), and no other undisposed session shares the cwd.
    // In the default (the user's normal config dir), deletion stays strictly per session UUID (above).
    const shared = Object.values(this.state.sessions).some((x) => !x.disposed && path.resolve(x.cwd || '') === path.resolve(s.cwd || ''));
    if (this.configDir && !shared && s.cwd && fs.existsSync(s.cwd)) {
      const r = await this.runShort(['purge', '-y', s.cwd], { timeoutMs: 30000 });
      s.cwdPurged = !r.spawnError && r.code === 0; this.saveState();
    }
    return {};
  }

  // Deletes <claudeHome>/projects/*/<nativeSessionId>.jsonl and its sibling directory (subagent / tool-result files).
  // Located by the session UUID, so other sessions that share the same cwd are untouched.
  purgeNativeHistory(nativeSessionId) {
    const projects = path.join(this.claudeHome(), 'projects');
    let removed = 0;
    if (!fs.existsSync(projects)) return removed;
    for (const dir of fs.readdirSync(projects)) {
      const base = path.join(projects, dir);
      let hit = false;
      for (const target of [path.join(base, nativeSessionId + '.jsonl'), path.join(base, nativeSessionId)]) {
        if (fs.existsSync(target)) { fs.rmSync(target, { recursive: true, force: true }); removed++; hit = true; }
      }
      // Drop the per-cwd folder only when nothing else is left in it (never touches other sessions' files).
      if (hit) { try { if (fs.readdirSync(base).length === 0) fs.rmdirSync(base); } catch {} }
    }
    // Other per-session stores, also keyed by the session UUID.
    const fh = path.join(this.claudeHome(), 'file-history', nativeSessionId);
    if (fs.existsSync(fh)) { fs.rmSync(fh, { recursive: true, force: true }); removed++; }
    const todos = path.join(this.claudeHome(), 'todos');
    if (fs.existsSync(todos)) for (const n of fs.readdirSync(todos)) if (n.startsWith(nativeSessionId)) { fs.rmSync(path.join(todos, n), { force: true }); removed++; }
    return removed;
  }

  async shutdown() {
    if (this.quotaTimer) { clearInterval(this.quotaTimer); this.quotaTimer = null; }
    for (const [, rt] of this.live) {
      rt.stopping = true;
      if (rt.wakeTimer) { clearTimeout(rt.wakeTimer); rt.wakeTimer = null; }
      if (rt.turn?.watchdogTimer) { clearTimeout(rt.turn.watchdogTimer); rt.turn.watchdogTimer = null; }
      try { rt.child.stdin.end(); } catch {}
    }
    await new Promise((r) => setTimeout(r, 1000));
    for (const [, rt] of this.live) { if (!rt.exited) { try { rt.child.kill(); } catch {} } }
    for (const [, ap] of this.approvals) clearTimeout(ap.timer);
  }
}
