"""Check the adapter's assumptions about the Codex app-server protocol against the CLI's own generated TypeScript types.

Usage: python tools/inspect_native.py [codexCli]
Runs `codex app-server generate-ts --out <tmp>` and prints the parts the adapter depends on. Writes nothing outside
adapters/codex/.runtime/ (deleted at the end).
"""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cli_locate import resolve_cli  # noqa: E402
CLI = resolve_cli(sys.argv[1] if len(sys.argv) > 1 else None)
OUT = ROOT / '.runtime' / 'generated-ts'
shutil.rmtree(OUT, ignore_errors=True)
OUT.mkdir(parents=True)

version = subprocess.run([CLI, '--version'], capture_output=True, text=True, encoding='utf-8', errors='replace')
print('codex --version:', (version.stdout or version.stderr).strip()[:80])
gen = subprocess.run([CLI, 'app-server', 'generate-ts', '--out', str(OUT), '--experimental'], capture_output=True, text=True, encoding='utf-8', errors='replace')
if gen.returncode != 0:
    gen = subprocess.run([CLI, 'app-server', 'generate-ts', '--out', str(OUT)], capture_output=True, text=True, encoding='utf-8', errors='replace')
print('generate-ts exit:', gen.returncode)

files = {p.relative_to(OUT).as_posix(): p.read_text(encoding='utf-8', errors='replace') for p in OUT.rglob('*.ts')}
print('files:', len(files))
blob = '\n'.join(files.values())


def show(title, pattern, limit=40, flags=0):
    found = sorted(set(re.findall(pattern, blob, flags)))
    print(f'\n## {title} ({len(found)})')
    for item in found[:limit]:
        print('  ', item if isinstance(item, str) else ' | '.join(item))


show('methods mentioning approval', r'"([A-Za-z/]*[Aa]pproval[A-Za-z/]*)"')
show('thread/* and turn/* methods', r'"((?:thread|turn)/[A-Za-z/]+)"')
show('item/* notifications', r'"(item/[A-Za-z/]+)"')
for name in ('CommandExecutionRequestApprovalResponse', 'FileChangeRequestApprovalResponse', 'ApprovalDecision', 'CommandExecutionApprovalDecision',
             'ReviewDecision', 'AskForApproval', 'SandboxMode', 'TokenUsageBreakdown', 'ThreadStartParams', 'ThreadResumeParams',
             'TurnStartParams', 'FileUpdateChange', 'ThreadArchiveParams', 'CommandExecutionRequestApprovalParams', 'FileChangeRequestApprovalParams',
             'FileChangeApprovalDecision', 'PermissionsRequestApprovalParams', 'PermissionsRequestApprovalResponse', 'TurnStartResponse',
             'ThreadTokenUsage', 'ThreadTokenUsageUpdatedNotification'):
    for path, text in files.items():
        m = re.search(r'export type ' + name + r'\b[^;]*;', text, re.S)
        if m:
            print(f'\n## {name} ({path})\n  ' + ' '.join(re.sub(r'/\*\*.*?\*/', '', m.group(0), flags=re.S).split())[:900])
            break
    else:
        print(f'\n## {name}: not found')
shutil.rmtree(OUT, ignore_errors=True)
