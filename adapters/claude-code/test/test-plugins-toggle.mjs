// Adapter-level user-plugin toggle tests for the Claude Code adapter:
// with AURQIS2_PLUGINS_ENABLED=1 the session spawn drops --safe-mode
// and loads every installed plugin via --plugin-dir; without it the
// spawn keeps --safe-mode and passes only the fast-jev plugin.
// No real CLI is spawned (buildArgs is pure); run: node test-plugins-toggle.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAdapter } from '../src/core.mjs';

let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-plugins-test-'));
const mkPlugin = (name, version) => {
  const p = path.join(dir, 'plugin-store', name, version);
  fs.mkdirSync(path.join(p, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(p, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }));
  return p;
};
const jevDir = mkPlugin('fast-jev-compaction', '0.3.0');
const otherDir = mkPlugin('some-other-plugin', '1.2.0');
const configDir = path.join(dir, 'claude-home');
fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
  version: 2,
  plugins: {
    'fast-jev-compaction@fast-jev-compaction': [{ scope: 'user', installPath: jevDir, version: '0.3.0' }],
    'some-other-plugin@some-marketplace': [{ scope: 'user', installPath: otherDir, version: '1.2.0' }],
  },
}));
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
const pluginDirArgs = (args) => {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--plugin-dir') out.push(args[i + 1]);
  return out;
};

const a = new ClaudeCodeAdapter({ stateDir: path.join(dir, 'state'), cli: 'claude', configDir });
mkSession(a, 's1');

// OFF (default): safe-mode kept, only the jev plugin is passed.
delete process.env.AURQIS2_PLUGINS_ENABLED;
check('pluginsEnabled() is false without the env', a.pluginsEnabled() === false);
const offArgs = a.buildArgs('s1', { resume: false, projectMemory: null }).args;
check('off: --safe-mode kept', offArgs.includes('--safe-mode'));
check('off: only the jev plugin is passed', JSON.stringify(pluginDirArgs(offArgs)) === JSON.stringify([jevDir]));

// ON: safe-mode dropped, every installed plugin is passed.
process.env.AURQIS2_PLUGINS_ENABLED = '1';
check('pluginsEnabled() is true with the env', a.pluginsEnabled() === true);
check('installedPluginDirs lists both plugins', JSON.stringify(a.installedPluginDirs()) === JSON.stringify([jevDir, otherDir]));
const onArgs = a.buildArgs('s1', { resume: false, projectMemory: null }).args;
check('on: --safe-mode dropped', !onArgs.includes('--safe-mode'));
check('on: --setting-sources kept', onArgs.includes('--setting-sources'));
check('on: every installed plugin is passed', JSON.stringify(pluginDirArgs(onArgs)) === JSON.stringify([jevDir, otherDir]));
// ON + per-plugin disable list: the named plugin is left out, the rest load.
process.env.AURQIS2_PLUGINS_ENABLED = '1';
process.env.AURQIS2_DISABLED_PLUGINS = 'some-other-plugin@some-marketplace';
check('disabledPlugins parses the env', JSON.stringify(a.disabledPlugins()) === JSON.stringify(['some-other-plugin@some-marketplace']));
const filteredArgs = a.buildArgs('s1', { resume: false, projectMemory: null }).args;
check('on+disabled: only the remaining plugin is passed', JSON.stringify(pluginDirArgs(filteredArgs)) === JSON.stringify([jevDir]));
check('installedPlugins carries registry keys', JSON.stringify(a.installedPlugins().map((p) => p.key)) === JSON.stringify(['fast-jev-compaction@fast-jev-compaction', 'some-other-plugin@some-marketplace']));
delete process.env.AURQIS2_DISABLED_PLUGINS;
delete process.env.AURQIS2_PLUGINS_ENABLED;

console.log(failures ? `RESULT: ${failures} FAILURE(S)` : 'RESULT: ALL PASS');
process.exit(failures ? 1 : 0);
