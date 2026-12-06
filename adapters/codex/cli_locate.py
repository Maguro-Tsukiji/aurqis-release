"""Locate the Codex CLI: explicit value -> PATH -> Windows Store app (OpenAI.Codex) bundled codex.exe."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess


def resolve_cli(explicit=None):
    if explicit and explicit != 'codex':
        return explicit
    found = shutil.which('codex')
    if found:
        return found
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
