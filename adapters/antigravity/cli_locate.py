"""Locate the agy (Antigravity CLI) executable.

Resolution order: an explicit path (as given, if it exists), the
standard per-user install location %LOCALAPPDATA%\\agy\\bin\\agy.exe,
then a PATH lookup. Returns the resolved path, or the original value
so the spawn error can speak for itself.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil


def resolve_cli(cli):
    if cli and cli != 'agy':
        p = Path(cli)
        if p.is_file():
            return str(p)
        found = shutil.which(cli)
        return found or cli
    base = os.environ.get('LOCALAPPDATA')
    if base:
        candidate = Path(base) / 'agy' / 'bin' / 'agy.exe'
        if candidate.is_file():
            return str(candidate)
    found = shutil.which('agy')
    return found or 'agy'
