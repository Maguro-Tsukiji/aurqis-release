"""Locate the opencode (OpenCode CLI) executable.

Resolution order: an explicit path (as given, if it exists), the
per-user install location used by the official installer
(~/.opencode/bin and platform standard dirs), then a PATH lookup.
Returns the resolved path, or the original value so the spawn error
can speak for itself.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil


def _standard_candidates():
    home = Path.home()
    if os.name == 'nt':
        candidates = [
            home / '.opencode' / 'bin' / 'opencode.exe',
            home / '.local' / 'bin' / 'opencode.exe',
        ]
        local_appdata = os.environ.get('LOCALAPPDATA')
        if local_appdata:
            candidates.append(Path(local_appdata) / 'opencode' / 'bin' / 'opencode.exe')
        appdata = os.environ.get('APPDATA')
        if appdata:
            candidates.append(Path(appdata) / 'npm' / 'opencode.cmd')
        return candidates
    return [
        home / '.opencode' / 'bin' / 'opencode',
        home / '.local' / 'bin' / 'opencode',
        Path('/opt/homebrew/bin/opencode'),
        Path('/usr/local/bin/opencode'),
        home / '.npm-global' / 'bin' / 'opencode',
    ]


def resolve_cli(cli):
    trimmed = cli.strip() if isinstance(cli, str) else ''
    if trimmed and trimmed != 'opencode':
        p = Path(trimmed)
        if p.is_file():
            return str(p.resolve())
        found = shutil.which(trimmed)
        return found or trimmed
    for candidate in _standard_candidates():
        if candidate.is_file():
            return str(candidate)
    found = shutil.which('opencode')
    return found or 'opencode'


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
