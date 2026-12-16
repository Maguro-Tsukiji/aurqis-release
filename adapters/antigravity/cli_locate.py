"""Locate the agy (Antigravity CLI) executable.

Resolution order: an explicit path (as given, if it exists), the
standard per-user install location (%LOCALAPPDATA%\\agy\\bin\\agy.exe
on Windows, ~/.local/bin/agy etc. on Unix), then a PATH lookup.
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
        candidates = []
        base = os.environ.get('LOCALAPPDATA')
        if base:
            candidates.append(Path(base) / 'agy' / 'bin' / 'agy.exe')
        candidates.append(home / '.local' / 'bin' / 'agy.exe')
        return candidates
    return [
        home / '.local' / 'bin' / 'agy',
        home / '.agy' / 'bin' / 'agy',
        Path('/opt/homebrew/bin/agy'),
        Path('/usr/local/bin/agy'),
    ]


def resolve_cli(cli):
    trimmed = cli.strip() if isinstance(cli, str) else ''
    if trimmed and trimmed != 'agy':
        p = Path(trimmed)
        if p.is_file():
            return str(p.resolve())
        found = shutil.which(trimmed)
        return found or trimmed
    for candidate in _standard_candidates():
        if candidate.is_file():
            return str(candidate)
    found = shutil.which('agy')
    return found or 'agy'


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
