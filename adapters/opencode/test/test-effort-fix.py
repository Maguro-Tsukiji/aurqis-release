#!/usr/bin/env python3
"""Regression test: session.create with an effort the selected model
does not offer must succeed (skipping the effort) instead of dying
with a raw AcpError.

Usage: test-effort-fix.py <adapter_dir>   (run against old and new code)
"""
import sys
import tempfile
import time
from pathlib import Path

adapter_dir = sys.argv[1]
sys.path.insert(0, adapter_dir)
sys.path.insert(0, str(Path(__file__).parent))

from core import OpencodeAdapter  # noqa: E402

FAKE = str(Path(__file__).parent / 'fake-opencode.py')
events = []
adapter = OpencodeAdapter(
    tempfile.mkdtemp(prefix='oc-test-'), cli=FAKE,
    emit=lambda e: events.append(e))

params = {
    'protocolVersion': '1', 'operationId': 'op-test-1',
    'sessionId': 'test-sess-1', 'cwd': tempfile.gettempdir(),
    'role': 'edit',
    'permissionPolicy': {'mode': 'edit', 'approval': 'never', 'exec': 'allow'},
    'model': 'ollama/qwen3-coder:30b', 'effort': 'high',
}
try:
    result = adapter.request('session.create', params)
    created = result == {'ok': True}
except Exception as e:  # noqa: BLE001
    created = False
    print(f'CREATE RAISED {type(e).__name__}: {e}')

started = [e for e in events if e.get('type') == 'session.started']
notes = [e for e in events if e.get('type') == 'session.activity']
print(f'created={created} started={len(started)} '
      f'started_model={started[0].get("model") if started else None} '
      f'notes={[n.get("text") for n in notes]}')
ok = created and started and started[0].get('model') == 'ollama/qwen3-coder:30b' and notes
print('PASS' if ok else 'FAIL')
sys.exit(0 if ok else 1)
