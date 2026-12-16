// Locate the Claude Code CLI executable.
//
// Resolution order:
//   1. Explicit path (argument or AURQIS2_CLAUDE_CLI), if not the bare default "claude"
//   2. Standard native installer locations (prefers native executable over npm .cmd wrappers on Windows)
//   3. PATH lookup (on Windows, prefers .exe over .cmd/.bat)
//   4. Platform fallback directories (npm global, Homebrew, /usr/local/bin, Volta, etc.)
//
// Also resolves Windows .cmd shims to `[process.execPath, cli.js]` when they wrap
// `@anthropic-ai/claude-code`, so `spawn(..., { shell: false })` works safely without
// shell quoting issues or Node 20+ EINVAL on .cmd files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isExistingFile(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function searchPath(name, env = process.env, platform = process.platform) {
  const pathEnv = env.PATH || env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  if (platform === 'win32') {
    const hasExt = Boolean(path.extname(name));
    const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat', ''];
    // Check higher-priority extensions across PATH first so a native .exe
    // is preferred over a .cmd wrapper even when npm appears earlier in PATH.
    for (const ext of exts) {
      for (const dir of dirs) {
        const candidate = path.join(dir, name + ext);
        if (isExistingFile(candidate)) return candidate;
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExistingFile(candidate)) return candidate;
  }
  return null;
}

function standardCandidates(env = process.env, platform = process.platform, homeDir = os.homedir()) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || '';
    const appData = env.APPDATA || '';
    const native = [
      path.join(homeDir, '.local', 'bin', 'claude.exe'),
      path.join(homeDir, '.claude', 'local', 'claude.exe'),
      ...(localAppData
        ? [
            path.join(localAppData, 'Programs', 'claude', 'claude.exe'),
            path.join(localAppData, 'Claude', 'claude.exe'),
          ]
        : []),
      path.join(homeDir, '.volta', 'bin', 'claude.exe'),
    ];
    const wrappers = [
      ...(appData ? [path.join(appData, 'npm', 'claude.cmd')] : []),
      path.join(homeDir, '.volta', 'bin', 'claude.cmd'),
    ];
    return { native, wrappers };
  }
  const native = [
    path.join(homeDir, '.local', 'bin', 'claude'),
    path.join(homeDir, '.claude', 'local', 'claude'),
  ];
  const wrappers = [
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(homeDir, '.npm-global', 'bin', 'claude'),
    path.join(homeDir, '.volta', 'bin', 'claude'),
    path.join(homeDir, '.asdf', 'shims', 'claude'),
    path.join(homeDir, '.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'claude'),
  ];
  return { native, wrappers };
}

export function resolveCli(explicit = null, { env = process.env, platform = process.platform, homeDir = os.homedir() } = {}) {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed && trimmed !== 'claude') {
    if (isExistingFile(trimmed)) return path.resolve(trimmed);
    const found = searchPath(trimmed, env, platform);
    return found || trimmed;
  }

  const { native, wrappers } = standardCandidates(env, platform, homeDir);
  for (const candidate of native) {
    if (isExistingFile(candidate)) return candidate;
  }

  const fromPath = searchPath('claude', env, platform);
  if (fromPath) return fromPath;

  for (const candidate of wrappers) {
    if (isExistingFile(candidate)) return candidate;
  }

  return 'claude';
}

export function inspectCli(cli, { env = process.env, platform = process.platform } = {}) {
  const value = typeof cli === 'string' ? cli.trim() : '';
  if (!value) return { resolved: null, found: false };
  if (isExistingFile(value)) return { resolved: value, found: true };
  const fromPath = searchPath(value, env, platform);
  if (fromPath) return { resolved: fromPath, found: true };
  return { resolved: null, found: false };
}

/**
 * Turn a resolved CLI path + args into `{ command, args, shell }` suitable for `child_process.spawn`.
 * On Windows, `.cmd` / `.bat` files cannot be spawned directly with `shell: false` on Node 20+.
 * When the shim is an npm wrapper for `@anthropic-ai/claude-code`, run its `cli.js` directly with
 * the current Node executable so long arguments and newlines are never mangled by cmd.exe.
 */
export function buildSpawnSpec(cli, args, { platform = process.platform, execPath = process.execPath } = {}) {
  if (platform === 'win32') {
    if (/\.(m?js|cjs)$/i.test(cli)) {
      return { command: execPath, args: [cli, ...args], shell: false };
    }
    if (/\.(cmd|bat)$/i.test(cli)) {
      const dir = path.dirname(cli);
      const npmCliJs = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
      if (isExistingFile(npmCliJs)) {
        return { command: execPath, args: [npmCliJs, ...args], shell: false };
      }
      return { command: cli, args, shell: true };
    }
  }
  return { command: cli, args, shell: false };
}
