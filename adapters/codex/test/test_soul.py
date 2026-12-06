"""Soul (persona) tests for the Codex adapter: instruction composition,
validation, and session storage. No native CLI is contacted: validation
fires before any native call, and the storage check uses a nonexistent
cwd, which ends the session before auth."""
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import core  # noqa: E402

failures = 0


def check(name, ok):
    global failures
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        failures += 1


SOUL = "穏やかで少し控えめな口調で話すこと。"
POLICY = {"mode": "edit", "exec": "on-request", "approval": "on-request"}

# 1) instruction composition
with_soul = core.build_instructions("edit", None, SOUL)
check("persona block present with soul", "<persona>" in with_soul and SOUL in with_soul)
check("role text still first", with_soul.startswith(core.ROLE_TEXT["edit"]))
with_mem = core.build_instructions("edit", "MEMCONTENT", None)
check("project memory block kept", "<project-memory>" in with_mem and "MEMCONTENT" in with_mem)
check("no persona block without soul", "<persona>" not in with_mem)
plain = core.build_instructions("edit", None, None)
check("plain instructions have neither block", "<persona>" not in plain and "<project-memory>" not in plain)
both = core.build_instructions("edit", "MEMCONTENT", SOUL)
check("memory and persona coexist", "<project-memory>" in both and "<persona>" in both)

# 2) validation + storage via op_create
adapter = core.CodexAdapter(state_dir=tempfile.mkdtemp())
try:
    adapter.op_create({"sessionId": "s-bad", "role": "edit", "permissionPolicy": POLICY, "soul": 123})
    check("non-string soul rejected", False)
except core.AdapterError as e:
    check("non-string soul rejected", "soul" in (e.detail or ""))

adapter.op_create({"sessionId": "s-soul", "role": "edit", "permissionPolicy": POLICY,
                   "cwd": "/nonexistent/aurqis2-soul-test", "soul": SOUL})
check("soul stored on the session", adapter.state["sessions"]["s-soul"].get("soul") == SOUL)

adapter.op_create({"sessionId": "s-plain", "role": "edit", "permissionPolicy": POLICY,
                   "cwd": "/nonexistent/aurqis2-soul-test"})
check("no soul stored when absent", adapter.state["sessions"]["s-plain"].get("soul") is None)

print("ALL PASS" if failures == 0 else f"{failures} FAILURES")
sys.exit(0 if failures == 0 else 1)
