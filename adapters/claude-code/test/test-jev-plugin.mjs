// fast-jev-compaction enablement tests for the Claude Code adapter:
// plugin-dir resolution from installed_plugins.json, --plugin-dir in the
// session spawn args, and the decision-key -> TYPESAFE_API_KEY env mapping.
// No real CLI is spawned (buildArgs is pure); run: node test-jev-plugin.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAdapter } from '../src/core.mjs';

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-jev-test-'));

// Fake installed plugin + fake Claude config dir that records it.
const pluginDir = path.join(dir, 'plugin-store', 'fast-jev-compaction', '0.3.0');
fs.mkdirSync(path.join(pluginDir, '.claude-plugin'), { recursive: true });
fs.writeFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fast-jev-compaction', version: '0.3.0' }));
const configDir = path.join(dir, 'claude-home');
fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
  version: 2,
  plugins: { 'fast-jev-compaction@fast-jev-compaction': [{ scope: 'user', installPath: pluginDir, version: '0.3.0' }] },
}));
const emptyConfigDir = path.join(dir, 'claude-home-empty');
fs.mkdirSync(emptyConfigDir, { recursive: true });
const workDir = path.join(dir, 'work');
fs.mkdirSync(workDir, { recursive: true });

const mkSession = (adapter, id) => {
  adapter.state.sessions[id] = {
    nativeSessionId: '00000000-0000-4000-8000-000000000001', cwd: workDir, role: 'edit',
    permissionPolicy: { mode: 'edit', approval: 'never', exec: 'none' },
    requested: { model: null, effort: null }, lastSeq: 0, turnCounter: 0,
    approvalTimeoutSec: null, memory: null, ended: false, everStarted: false, disposed: false,
  };
};

// 1) Resolution: installed -> path, not installed -> null.
const a1 = new ClaudeCodeAdapter({ stateDir: path.join(dir, 'state1'), cli: 'claude', configDir });
check('jevPluginDir resolves the installed plugin', a1.jevPluginDir() === pluginDir);
const a2 = new ClaudeCodeAdapter({ stateDir: path.join(dir, 'state2'), cli: 'claude', configDir: emptyConfigDir });
check('jevPluginDir is null when the plugin is not installed', a2.jevPluginDir() === null);

// 2) Spawn args: --plugin-dir present only when installed.
mkSession(a1, 's1');
const args1 = a1.buildArgs('s1', { resume: false, projectMemory: null }).args;
const i = args1.indexOf('--plugin-dir');
check('buildArgs adds --plugin-dir <installPath>', i >= 0 && args1[i + 1] === pluginDir);
check('buildArgs keeps --safe-mode isolation', args1.includes('--safe-mode'));
mkSession(a2, 's2');
const args2 = a2.buildArgs('s2', { resume: false, projectMemory: null }).args;
check('buildArgs omits --plugin-dir when not installed', !args2.includes('--plugin-dir'));

// 3) Env mapping: AURQIS2_DECISION_KEY -> TYPESAFE_API_KEY, never overriding.
delete process.env.TYPESAFE_API_KEY;
process.env.AURQIS2_DECISION_KEY = 'decision-key-xyz';
check('childEnv maps the decision key to TYPESAFE_API_KEY', a1.childEnv().TYPESAFE_API_KEY === 'decision-key-xyz');
process.env.TYPESAFE_API_KEY = 'explicit-key';
check('childEnv keeps an explicit TYPESAFE_API_KEY', a1.childEnv().TYPESAFE_API_KEY === 'explicit-key');
delete process.env.TYPESAFE_API_KEY;
delete process.env.AURQIS2_DECISION_KEY;
check('childEnv has no TYPESAFE_API_KEY without a decision key', a1.childEnv().TYPESAFE_API_KEY === undefined);

// 4) Function-hooks surface: enabled only when the plugin is installed,
//    and an explicit value is respected.
delete process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS;
check('childEnv enables function hooks when the plugin is installed', a1.childEnv().CLAUDE_CODE_ENABLE_FUNCTION_HOOKS === '1');
check('childEnv leaves function hooks unset when the plugin is absent', a2.childEnv().CLAUDE_CODE_ENABLE_FUNCTION_HOOKS === undefined);
process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = '0';
check('childEnv respects an explicit function-hooks value', a1.childEnv().CLAUDE_CODE_ENABLE_FUNCTION_HOOKS === '0');
delete process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS;

console.log(failures ? `RESULT: ${failures} FAILURE(S)` : 'RESULT: ALL PASS');
process.exit(failures ? 1 : 0);
