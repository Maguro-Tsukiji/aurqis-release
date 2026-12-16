import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSpawnSpec, inspectCli, resolveCli } from '../src/cli_locate.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aurqis2-claude-locate-'));
try {
  // 1. Explicit existing file path wins over everything
  const customBin = path.join(tmp, 'custom-claude.exe');
  fs.writeFileSync(customBin, 'stub');
  assert.equal(resolveCli(customBin, { env: {}, platform: 'win32', homeDir: tmp }), path.resolve(customBin));
  assert.deepEqual(inspectCli(customBin, { env: {}, platform: 'win32' }), { resolved: customBin, found: true });

  // 2. Native ~/.local/bin/claude.exe is preferred over PATH / npm .cmd on Windows
  const homeNative = path.join(tmp, 'home-native');
  const localBin = path.join(homeNative, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  const nativeExe = path.join(localBin, 'claude.exe');
  fs.writeFileSync(nativeExe, 'native');

  const npmDir = path.join(tmp, 'appdata-npm', 'npm');
  fs.mkdirSync(npmDir, { recursive: true });
  const npmCmd = path.join(npmDir, 'claude.cmd');
  fs.writeFileSync(npmCmd, '@echo off\r\n');

  assert.equal(
    resolveCli('claude', {
      env: { PATH: npmDir, APPDATA: path.join(tmp, 'appdata-npm') },
      platform: 'win32',
      homeDir: homeNative,
    }),
    nativeExe,
  );

  // 3. Falls back to APPDATA\npm\claude.cmd when PATH and native locations are empty
  const emptyHome = path.join(tmp, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  assert.equal(
    resolveCli(null, {
      env: { PATH: '', APPDATA: path.join(tmp, 'appdata-npm') },
      platform: 'win32',
      homeDir: emptyHome,
    }),
    npmCmd,
  );

  // 4. buildSpawnSpec unwraps npm claude.cmd to node + cli.js when present
  const npmCliJs = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(npmCliJs), { recursive: true });
  fs.writeFileSync(npmCliJs, '// cli.js\n');
  assert.deepEqual(
    buildSpawnSpec(npmCmd, ['auth', 'status'], { platform: 'win32', execPath: 'C:\\node\\node.exe' }),
    { command: 'C:\\node\\node.exe', args: [npmCliJs, 'auth', 'status'], shell: false },
  );

  // 5. buildSpawnSpec uses shell:false for native .exe and shell:true for standalone .cmd
  assert.deepEqual(
    buildSpawnSpec(nativeExe, ['auth', 'status'], { platform: 'win32', execPath: 'C:\\node\\node.exe' }),
    { command: nativeExe, args: ['auth', 'status'], shell: false },
  );
  const plainCmd = path.join(tmp, 'plain-claude.cmd');
  fs.writeFileSync(plainCmd, '@echo off\r\n');
  assert.deepEqual(
    buildSpawnSpec(plainCmd, ['auth', 'status'], { platform: 'win32', execPath: 'C:\\node\\node.exe' }),
    { command: plainCmd, args: ['auth', 'status'], shell: true },
  );

  // 6. Missing executable reports found: false
  assert.deepEqual(inspectCli(path.join(tmp, 'nonexistent-claude'), { env: {}, platform: 'win32' }), {
    resolved: null,
    found: false,
  });

  console.log('test-cli-locate: ALL PASSED');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
