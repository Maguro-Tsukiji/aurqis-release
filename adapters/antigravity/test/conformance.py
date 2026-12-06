"""Conformance driver for the Antigravity adapter: speaks the exact
host wire envelope (stdio JSON-RPC) and runs the spec section 8
scenarios. Runs in the interactive session (agy auth lives there).
Writes <temp-dir>/agy-adapter-results.json and a full traffic log.
"""
import json
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ADAPTER_DIR = str(Path(__file__).resolve().parent.parent)
TMP = Path(tempfile.gettempdir())
WORK = TMP / "agy-adapter-test"
WORK.mkdir(parents=True, exist_ok=True)
for f in WORK.iterdir():
    if f.is_file():
        f.unlink()
LOG = open(TMP / "agy-adapter-test-log.jsonl", "w", encoding="utf-8")
RESULTS = {"scenarios": {}}
lock = threading.Lock()
responses = {}
events = []
cond = threading.Condition()


def log(direction, obj):
    with lock:
        LOG.write(json.dumps({"dir": direction, "msg": obj}, ensure_ascii=False) + "\n")
        LOG.flush()


proc = subprocess.Popen(
    ["python", "-u", "main.py"], cwd=ADAPTER_DIR,
    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    stderr=open(TMP / "agy-adapter-stderr.txt", "w", encoding="utf-8"),
    text=True, encoding="utf-8", bufsize=1,
)
next_id = [0]


def send(obj):
    log("out", obj)
    proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
    proc.stdin.flush()


def request(method, params, timeout=120):
    with lock:
        next_id[0] += 1
        rid = next_id[0]
    responses[rid] = None
    send({"jsonrpc": "2.0", "protocolVersion": "1", "id": rid, "method": method, "params": params})
    deadline = time.time() + timeout
    while time.time() < deadline:
        with lock:
            if responses.get(rid) is not None:
                return responses.pop(rid)
        time.sleep(0.2)
    return {"__timeout__": True}


def reader():
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        log("in", msg)
        if "id" in msg and ("result" in msg or "error" in msg):
            with lock:
                responses[msg["id"]] = msg
        elif msg.get("method") == "event":
            ev = msg.get("params") or {}
            with cond:
                events.append(ev)
                cond.notify_all()
            if ev.get("type") == "approval.requested":
                RESULTS["approval_seen"] = ev.get("approvalId")
                threading.Thread(target=_answer_approval, args=(ev.get("approvalId"),), daemon=True).start()


def _answer_approval(approval_id):
    time.sleep(1)
    request("approval.respond", {"approvalId": approval_id, "operationId": f"op-appr-{approval_id}",
                                 "decision": "allow"}, timeout=30)
    RESULTS["approval_answered"] = approval_id


threading.Thread(target=reader, daemon=True).start()


def wait_event(pred, timeout=180):
    deadline = time.time() + timeout
    with cond:
        idx = 0
        while time.time() < deadline:
            while idx < len(events):
                ev = events[idx]
                idx += 1
                if pred(ev):
                    return ev
            cond.wait(1)
    return None


def record(name, ok, evidence):
    RESULTS["scenarios"][name] = {"ok": bool(ok), "evidence": str(evidence)[:400]}


POLICY = {"mode": "edit", "exec": "on-request", "approval": "on-request"}

# 1. describe
r = request("describe", {}, timeout=180)
res = r.get("result") or {}
caps = res.get("capabilities") or {}
record("1_describe", r.get("result") is not None and caps.get("canResume") and len(caps.get("models") or []) >= 5,
       f"models={len(caps.get('models') or [])} auth={(res.get('auth') or {}).get('status')}")

# 2. create
create_params = {"sessionId": "s-test-1", "operationId": "op-create-1", "cwd": str(WORK),
                 "role": "edit", "permissionPolicy": POLICY}
r = request("session.create", create_params, timeout=120)
ev = wait_event(lambda e: e.get("type") == "session.started" and e.get("sessionId") == "s-test-1", timeout=30)
record("2_create", (r.get("result") or {}).get("ok") is True and ev is not None,
       f"result={r.get('result')} started_model={ev.get('model') if ev else None} effort={ev.get('effort') if ev else None}")

# 3. idempotent create resend
before = len([e for e in events if e.get("type") == "session.started" and e.get("sessionId") == "s-test-1"])
r = request("session.create", create_params, timeout=60)
after = len([e for e in events if e.get("type") == "session.started" and e.get("sessionId") == "s-test-1"])
record("3_idempotent_create", (r.get("result") or {}).get("ok") is True and before == after,
       f"started events before={before} after={after}")

# 4. first turn
r = request("session.send", {"sessionId": "s-test-1", "operationId": "op-send-1",
                             "text": "1+1の答えを数字だけで答えて。ツールは使わないで。"}, timeout=60)
mc = wait_event(lambda e: e.get("type") == "message.completed" and e.get("sessionId") == "s-test-1", timeout=240)
tc = wait_event(lambda e: e.get("type") == "turn.completed" and e.get("sessionId") == "s-test-1", timeout=30)
record("4_turn1", mc is not None and "2" in (mc.get("text") or "") and tc is not None,
       f"text={mc.get('text') if mc else None!r}")

# 5. second turn with context
mark = len(events)
r = request("session.send", {"sessionId": "s-test-1", "operationId": "op-send-2",
                             "text": "その答えに3を足した数を、数字だけで答えて。ツールは使わないで。"}, timeout=60)
deadline = time.time() + 240
mc2 = None
with cond:
    idx = mark
    while time.time() < deadline:
        while idx < len(events):
            ev = events[idx]
            idx += 1
            if ev.get("type") == "message.completed" and ev.get("sessionId") == "s-test-1":
                mc2 = ev
                break
        if mc2:
            break
        cond.wait(1)
record("5_turn2_context", mc2 is not None and "5" in (mc2.get("text") or ""),
       f"text={mc2.get('text') if mc2 else None!r}")

# 6. invalid model refused
r = request("session.create", {"sessionId": "s-test-bad", "operationId": "op-create-bad", "cwd": str(WORK),
                               "role": "edit", "permissionPolicy": POLICY, "model": "no-such-model"}, timeout=60)
err = r.get("error") or {}
record("6_invalid_model", (err.get("data") or {}).get("errorKind") == "protocol_error", f"error={err}")

# 7. missing cwd refused
r = request("session.create", {"sessionId": "s-test-bad2", "operationId": "op-create-bad2",
                               "cwd": str(TMP / "agy-adapter-no-such-dir"), "role": "edit",
                               "permissionPolicy": POLICY}, timeout=60)
err = r.get("error") or {}
record("7_missing_cwd", (err.get("data") or {}).get("errorKind") == "not_found", f"error={err}")

# 8. file edit turn (approval may or may not surface, depending on agy settings)
r = request("session.send", {"sessionId": "s-test-1", "operationId": "op-send-3",
                             "text": "このフォルダに adapter-test.txt というファイルを作って、中身は ok とだけ書いて。"}, timeout=60)
tc = wait_event(lambda e: e.get("type") in ("turn.completed", "turn.failed") and e.get("sessionId") == "s-test-1"
                and e.get("turnId", "").endswith("-t3"), timeout=300)
made = WORK / "adapter-test.txt"
record("8_edit_turn", tc is not None and tc.get("type") == "turn.completed" and made.is_file()
       and made.read_text(encoding="utf-8").strip() == "ok",
       f"turn={tc.get('type') if tc else None} file={made.is_file()} approval_seen={RESULTS.get('approval_seen')}")

# 9. stop
mark = len(events)
r = request("session.stop", {"sessionId": "s-test-1", "operationId": "op-stop-1"}, timeout=60)
ev = None
with cond:
    idx = mark
    deadline = time.time() + 30
    while time.time() < deadline:
        while idx < len(events):
            e2 = events[idx]
            idx += 1
            if e2.get("type") == "session.completed" and e2.get("sessionId") == "s-test-1":
                ev = e2
                break
        if ev:
            break
        cond.wait(1)
record("9_stop", (r.get("result") or {}).get("ok") is True and ev is not None, f"result={r.get('result')}")

# 10. resume with context
r = request("session.resume", {"sessionId": "s-test-1", "operationId": "op-resume-1",
                               "text": "さっき作ったファイルの名前を答えて。ツールは使わないで。"}, timeout=120)
mc3 = wait_event(lambda e: e.get("type") == "message.completed" and e.get("sessionId") == "s-test-1"
                 and "adapter-test" in (e.get("text") or ""), timeout=240)
started = [e for e in events if e.get("type") == "session.started" and e.get("sessionId") == "s-test-1"]
record("10_resume", mc3 is not None and any(e.get("resumed") for e in started),
       f"text={mc3.get('text') if mc3 else None!r} resumed_flags={[e.get('resumed') for e in started]}")

# 11. replay semantics
r = request("session.replay", {"sessionId": "s-test-1", "fromSeq": 0}, timeout=60)
evs = (r.get("result") or {}).get("events") or []
seqs = [e.get("seq") for e in evs]
last = seqs[-1] if seqs else 0
r2 = request("session.replay", {"sessionId": "s-test-1", "fromSeq": last}, timeout=60)
evs2 = (r2.get("result") or {}).get("events") or []
record("11_replay", len(evs) >= 5 and seqs == sorted(seqs) and len(evs2) == 0,
       f"events={len(evs)} seqs_monotonic={seqs == sorted(seqs)} tail_empty={len(evs2) == 0}")

# 12. interrupt a long turn
r = request("session.create", {"sessionId": "s-test-2", "operationId": "op-create-2", "cwd": str(WORK),
                               "role": "edit", "permissionPolicy": POLICY}, timeout=120)
r = request("session.send", {"sessionId": "s-test-2", "operationId": "op-send-x",
                             "text": "1から300まで順に数える長い文章を、ゆっくり書いて。"}, timeout=60)
time.sleep(3)
r = request("session.interrupt", {"sessionId": "s-test-2", "operationId": "op-int-1"}, timeout=60)
tf = wait_event(lambda e: e.get("type") == "turn.failed" and e.get("sessionId") == "s-test-2", timeout=90)
record("12_interrupt", tf is not None and tf.get("errorKind") == "interrupted",
       f"failed={tf.get('errorKind') if tf else None}")
request("session.stop", {"sessionId": "s-test-2", "operationId": "op-stop-2"}, timeout=60)
request("session.stop", {"sessionId": "s-test-1", "operationId": "op-stop-3"}, timeout=60)

(TMP / "agy-adapter-results.json").write_text(
    json.dumps(RESULTS, ensure_ascii=False, indent=1), encoding="utf-8")
try:
    proc.stdin.close()
except Exception:
    pass
time.sleep(1)
proc.terminate()
print("DRIVER_DONE")
