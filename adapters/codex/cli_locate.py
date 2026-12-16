"""Locate the Codex CLI: explicit value -> PATH -> standard install locations -> Windows Store app (OpenAI.Codex)."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess


def _standard_candidates():
    home = Path.home()
    if os.name == 'nt':
        candidates = []
        appdata = os.environ.get('APPDATA')
        if appdata:
            candidates.append(Path(appdata) / 'npm' / 'codex.cmd')
            candidates.append(Path(appdata) / 'npm' / 'codex.exe')
        local_appdata = os.environ.get('LOCALAPPDATA')
        if local_appdata:
            candidates.append(Path(local_appdata) / 'Programs' / 'codex' / 'codex.exe')
        candidates.extend([
            home / '.local' / 'bin' / 'codex.exe',
            home / '.local' / 'bin' / 'codex.cmd',
            home / '.volta' / 'bin' / 'codex.exe',
            home / '.volta' / 'bin' / 'codex.cmd',
        ])
        return candidates
    return [
        home / '.local' / 'bin' / 'codex',
        Path('/opt/homebrew/bin/codex'),
        Path('/usr/local/bin/codex'),
        home / '.npm-global' / 'bin' / 'codex',
        home / '.volta' / 'bin' / 'codex',
        home / '.asdf' / 'shims' / 'codex',
        home / '.local' / 'share' / 'fnm' / 'aliases' / 'default' / 'bin' / 'codex',
    ]


def resolve_cli(explicit=None):
    trimmed = explicit.strip() if isinstance(explicit, str) else ''
    if trimmed and trimmed != 'codex':
        p = Path(trimmed)
        if p.is_file():
            return str(p.resolve())
        found = shutil.which(trimmed)
        return found or trimmed
    found = shutil.which('codex')
    if found:
        return found
    for candidate in _standard_candidates():
        if candidate.is_file():
            return str(candidate)
    if os.name == 'nt':
        try:
            out = subprocess.run(
                ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'],
                capture_output=True, text=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW,
            ).stdout.strip()
            if out:
                candidate = Path(out.splitlines()[0]) / 'app' / 'resources' / 'codex.exe'
                if candidate.exists():
                    return str(candidate)
        except (OSError, subprocess.SubprocessError):
            pass
    return 'codex'


def inspect_cli(cli):
    value = cli.strip() if isinstance(cli, str) else ''
    if not value:
        return {'resolved': None, 'found': False}
    p = Path(value)
    if p.is_file():
        return {'resolved': str(p), 'found': True}
    found = shutil.which(value)
    if found:
        return {'resolved': found, 'found': True}
    return {'resolved': None, 'found': False}
