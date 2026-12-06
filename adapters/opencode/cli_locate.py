"""Locate the opencode (OpenCode CLI) executable.

Resolution order: an explicit path (as given, if it exists), the
per-user install location used by the official installer
(~/.opencode/bin), then a PATH lookup. Returns the resolved path,
or the original value so the spawn error can speak for itself.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil


def resolve_cli(cli):
    if cli and cli != 'opencode':
        p = Path(cli)
        if p.is_file():
            return str(p)
        found = shutil.which(cli)
        return found or cli
    home = Path.home()
    for candidate in (home / '.opencode' / 'bin' / 'opencode.exe',
                      home / '.opencode' / 'bin' / 'opencode'):
        if candidate.is_file():
            return str(candidate)
    found = shutil.which('opencode')
    return found or 'opencode'
