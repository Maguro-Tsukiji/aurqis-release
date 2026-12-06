"""Unit tests for adapters/muse-queue/main.py.

Covers non-blocking session.resume & control pool, durable spool done/ archival,
cancel/timeout cleanup of processing/, session.stop event ordering & closed
session guard, operationId idempotency, thread safety, HTTP auth/security/caps,
lease reclaim cursor visibility & numeric sort, Tailscale bind retry loop,
AURQIS_MUSE_API_PORT precedence/parsing, and protocol v1.10 fields.

Run: python3 -B -m unittest adapters/muse-queue/test/test_muse_queue.py
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ADAPTER_DIR = Path(__file__).resolve().parents[1]
MAIN_PATH = ADAPTER_DIR / "main.py"


def load_module(name: str = "muse_queue_main"):
    spec = importlib.util.spec_from_file_location(name, MAIN_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


mq = load_module()


class FakeSocket:
    def __init__(self, raw_request: bytes) -> None:
        self._in = io.BytesIO(raw_request)
        self._out = io.BytesIO()
        self.timeout_set: float | None = None
        self.closed = False

    def makefile(self, mode: str, *args, **kwargs):
        if "r" in mode:
            return io.BufferedReader(self._in) if "b" in mode else io.TextIOWrapper(self._in)
        return self._out

    def settimeout(self, val: float | None) -> None:
        self.timeout_set = val

    def sendall(self, data: bytes) -> None:
        self._out.write(data)

    def close(self) -> None:
        self.closed = True


class FakeServer:
    def __init__(self, server_address, RequestHandlerClass):
        self.server_address = server_address
        self.RequestHandlerClass = RequestHandlerClass
        self.daemon_threads = False


def dispatch_http(handler_cls, method: str, path: str, headers: dict[str, str] | None = None,
                  body: bytes = b"") -> tuple[int, dict, dict[str, str], FakeSocket, object]:
    hdrs = dict(headers or {})
    if body and "Content-Length" not in hdrs and "Transfer-Encoding" not in hdrs:
        hdrs["Content-Length"] = str(len(body))
    lines = [f"{method} {path} HTTP/1.1", "Host: localhost"]
    for k, v in hdrs.items():
        lines.append(f"{k}: {v}")
    raw = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body
    sock = FakeSocket(raw)
    srv = FakeServer(("127.0.0.1", 18422), handler_cls)

    class TestableHandler(handler_cls):
        def handle(self) -> None:
            self.handle_one_request()

    h = TestableHandler(sock, ("127.0.0.1", 54321), srv)
    resp_bytes = sock._out.getvalue()
    head_raw, _, body_raw = resp_bytes.partition(b"\r\n\r\n")
    head_lines = head_raw.decode("utf-8").split("\r\n")
    status_code = int(head_lines[0].split(" ", 2)[1])
    resp_headers: dict[str, str] = {}
    for ln in head_lines[1:]:
        k, _, v = ln.partition(":")
        resp_headers[k.strip().lower()] = v.strip()
    return status_code, json.loads(body_raw.decode("utf-8")), resp_headers, sock, h


class CaptureAdapter(mq.MuseAdapter):
    def __init__(self, tmp_dir: Path, **kwargs):
        self.emitted: list[dict] = []
        self.rpc_out: list[dict] = []
        super().__init__(
            queue_dir=tmp_dir / "queue",
            state_path=tmp_dir / "state.json",
            start_http=False,
            start_outbound=False,
            janitor_interval_sec=0,
            **kwargs,
        )

    def _write(self, obj: dict) -> None:
        with self.stdout_lock:
            if obj.get("method") == "event":
                self.emitted.append(obj["params"])
            else:
                self.rpc_out.append(obj)


class MuseQueueTests(unittest.TestCase):
    def test_nonblocking_session_resume_and_control_pool(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            (tmp / "queue").mkdir(parents=True, exist_ok=True)
            (tmp / "queue" / "poller.json").write_text("{}", encoding="utf-8")
            adapter = CaptureAdapter(tmp, reply_timeout_sec=10.0)

            in_r, in_w = os.pipe()
            out_lines: list[dict] = []
            out_ready = threading.Event()

            def fake_write(obj: dict) -> None:
                with adapter.stdout_lock:
                    out_lines.append(obj)
                    if obj.get("id") in (2, 3, 4):
                        out_ready.set()

            adapter._write = fake_write  # type: ignore[method-assign]
            adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c1"})
            adapter.request("session.stop", {"sessionId": "s1", "operationId": "op-s1"})

            in_stream = os.fdopen(in_r, "r", encoding="utf-8")
            run_thread = threading.Thread(target=lambda: self._run_with_stdin(adapter, in_stream), daemon=True)
            run_thread.start()

            try:
                with os.fdopen(in_w, "w", encoding="utf-8") as w:
                    # 1) Send a blocking session.resume (waits for reply up to 10s)
                    w.write(json.dumps({
                        "jsonrpc": "2.0", "id": 1, "method": "session.resume",
                        "params": {"sessionId": "s1", "operationId": "op-r1", "text": "slow prompt"},
                    }) + "\n")
                    w.flush()
                    # Wait until message hits pending/
                    deadline = time.monotonic() + 2.0
                    while not list((tmp / "queue" / "pending").glob("*.json")):
                        self.assertLess(time.monotonic(), deadline)
                        time.sleep(0.02)

                    # 2) While session.resume is waiting, describe, replay, and interrupt must respond immediately.
                    t0 = time.monotonic()
                    w.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "describe", "params": {}}) + "\n")
                    w.write(json.dumps({
                        "jsonrpc": "2.0", "id": 3, "method": "session.replay",
                        "params": {"sessionId": "s1", "fromSeq": 0},
                    }) + "\n")
                    w.write(json.dumps({
                        "jsonrpc": "2.0", "id": 4, "method": "session.interrupt",
                        "params": {"sessionId": "s1", "operationId": "op-i1"},
                    }) + "\n")
                    w.flush()

                    deadline = time.monotonic() + 2.0
                    while len([o for o in out_lines if o.get("id") in (1, 2, 3, 4)]) < 4:
                        self.assertLess(time.monotonic(), deadline, f"got only {out_lines}")
                        time.sleep(0.02)
                    elapsed = time.monotonic() - t0
                    self.assertLess(elapsed, 2.0)

                run_thread.join(timeout=2.0)
            finally:
                adapter.shutdown()

            by_id = {o["id"]: o for o in out_lines if "id" in o}
            self.assertEqual(by_id[2]["result"]["adapter"]["id"], "muse")
            self.assertGreaterEqual(len(by_id[3]["result"]["events"]), 2)
            self.assertEqual(by_id[4]["result"], {"ok": True})
            self.assertEqual(by_id[1]["result"], {"ok": True})

    @staticmethod
    def _run_with_stdin(adapter: mq.MuseAdapter, stream) -> None:
        old_stdin = sys.stdin
        sys.stdin = stream
        try:
            adapter.run()
        finally:
            sys.stdin = old_stdin
            stream.close()

    def test_durable_done_archival_restart_and_eviction(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            qdir = Path(td) / "queue"
            q = mq.Queue(qdir, reply_timeout_sec=5.0, claim_lease_sec=0.01)

            # 1) Claimed then replied -> moved to done/
            q.post("q-000001", {"id": "q-000001", "sessionId": "s1", "text": "hi"})
            self.assertTrue(q.claim("q-000001"))
            self.assertEqual(q.post_reply("q-000001", "s1", "hello back"), "ok")
            self.assertFalse((qdir / "pending" / "q-000001.json").exists())
            self.assertFalse((qdir / "processing" / "q-000001.json").exists())
            self.assertTrue((qdir / "done" / "q-000001.json").exists())

            # wait_reply wakes immediately via self.changed (not 2s sleep)
            t0 = time.monotonic()
            reply = q.wait_reply("q-000001", threading.Event())
            self.assertEqual(reply, "hello back")
            self.assertLess(time.monotonic() - t0, 0.5)
            self.assertFalse((qdir / "replies" / "q-000001.json").exists())

            # 2) Reply before claim (still in pending/) -> archived to done/
            q.post("q-000002", {"id": "q-000002", "sessionId": "s1", "text": "unclaimed"})
            self.assertEqual(q.post_reply("q-000002", "s1", "ok2"), "ok")
            self.assertFalse((qdir / "pending" / "q-000002.json").exists())
            self.assertTrue((qdir / "done" / "q-000002.json").exists())
            self.assertEqual(q.wait_reply("q-000002", threading.Event()), "ok2")

            # 3) Simulate stale reply on startup + restart durability + >500 eviction
            q.post("q-000003", {"id": "q-000003", "sessionId": "s1", "text": "stale"})
            self.assertTrue(q.claim("q-000003"))
            (qdir / "replies" / "q-000003.json").write_text(
                json.dumps({"id": "q-000003", "sessionId": "s1", "text": "orphan"}),
                encoding="utf-8",
            )
            # Also seed >500 answered IDs in memory to test maxlen=500 eviction bug fix
            for i in range(10, 520):
                q._mark_answered(f"q-{i:06d}")
            self.assertEqual(len(q.answered), 500)
            self.assertEqual(len(q.answered_set), 500)

            # Restart Queue: stale reply archives q-000003 to done/, lease expiry does NOT redeliver
            q2 = mq.Queue(qdir, reply_timeout_sec=5.0, claim_lease_sec=0.01)
            time.sleep(0.03)
            self.assertEqual(q2.reclaim_expired_claims(), 0)
            self.assertEqual(q2.list_messages(0), [])
            self.assertTrue((qdir / "done" / "q-000003.json").exists())
            self.assertEqual(q2.post_reply("q-000001", "s1", "dup"), "already")
            self.assertEqual(q2.post_reply("q-000001", "wrong-session", "dup"), "session_mismatch")

    def test_cancel_and_timeout_cleanup_of_processing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp, reply_timeout_sec=0.08, claim_lease_sec=0.01)
            try:
                adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})

                # 1) Cancel after claim
                cancel = threading.Event()
                adapter.queue.post("q-000001", {"id": "q-000001", "sessionId": "s1", "text": "a"})
                self.assertTrue(adapter.queue.claim("q-000001"))
                cancel.set()
                self.assertIsNone(adapter.queue.wait_reply("q-000001", cancel))
                self.assertFalse((adapter.queue.root / "pending" / "q-000001.json").exists())
                self.assertFalse((adapter.queue.root / "processing" / "q-000001.json").exists())
                time.sleep(0.03)
                self.assertEqual(adapter.queue.reclaim_expired_claims(), 0)
                self.assertEqual(adapter.queue.list_messages(0), [])

                # 2) Timeout after claim emits turn.failed cleanly and archives away from processing/
                def claim_soon():
                    deadline = time.monotonic() + 1.0
                    while time.monotonic() < deadline:
                        msgs = adapter.queue.list_messages(0)
                        if msgs:
                            adapter.queue.claim(msgs[0]["id"])
                            return
                        time.sleep(0.01)

                t = threading.Thread(target=claim_soon, daemon=True)
                t.start()
                res = adapter.request("session.send", {
                    "sessionId": "s1", "operationId": "op-s1", "text": "will timeout",
                })
                t.join(timeout=1.0)
                self.assertEqual(res, {"ok": True})
                time.sleep(0.03)
                self.assertEqual(adapter.queue.reclaim_expired_claims(), 0)
                self.assertEqual(adapter.queue.counts(), {"pending": 0, "processing": 0})
                failed = [e for e in adapter.emitted if e["type"] == "turn.failed"]
                self.assertEqual(len(failed), 1)
                self.assertEqual(failed[0]["errorKind"], "timeout")
                self.assertTrue(failed[0]["turnId"])
                self.assertEqual(failed[0]["detail"], failed[0]["message"])
            finally:
                adapter.shutdown()

    def test_session_stop_ordering_and_closed_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp, reply_timeout_sec=5.0)
            try:
                adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})

                send_err: list[BaseException] = []

                def do_send():
                    try:
                        adapter.request("session.send", {
                            "sessionId": "s1", "operationId": "op-send1", "text": "hello",
                        })
                    except BaseException as exc:  # noqa: BLE001
                        send_err.append(exc)

                t = threading.Thread(target=do_send, daemon=True)
                t.start()
                deadline = time.monotonic() + 2.0
                while not list((adapter.queue.root / "pending").glob("*.json")):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)

                res = adapter.request("session.stop", {"sessionId": "s1", "operationId": "op-stop1"})
                self.assertEqual(res, {"ok": True})
                t.join(timeout=2.0)
                self.assertFalse(send_err)

                types = [e["type"] for e in adapter.emitted]
                self.assertEqual(types, ["session.started", "turn.failed", "session.completed"])
                self.assertEqual(adapter.emitted[1]["errorKind"], "interrupted")

                # Closed session rejects session.send and watch_outbound ignores outbound files
                with self.assertRaises(mq.AdapterError) as ctx:
                    adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-send2", "text": "after stop",
                    })
                self.assertEqual(ctx.exception.kind, "protocol_error")

                # Second stop is idempotent (no duplicate session.completed)
                adapter.request("session.stop", {"sessionId": "s1", "operationId": "op-stop2"})
                self.assertEqual([e["type"] for e in adapter.emitted], ["session.started", "turn.failed", "session.completed"])

                # Outbound post while closed does not emit
                (adapter.queue.root / "outbound" / "out1.json").write_text(
                    json.dumps({"sessionId": "s1", "text": "stray outbound"}),
                    encoding="utf-8",
                )
                # Run one iteration check via session_replay
                replay = adapter.request("session.replay", {"sessionId": "s1", "fromSeq": 0})
                self.assertTrue(replay["closed"])
                self.assertEqual(len(replay["events"]), 3)

                # Resume reopens closed session and delivers next turn
                def auto_reply():
                    dl = time.monotonic() + 2.0
                    while time.monotonic() < dl:
                        msgs = adapter.queue.list_messages(0)
                        if msgs:
                            adapter.queue.claim(msgs[0]["id"])
                            adapter.queue.post_reply(msgs[0]["id"], "s1", "resumed reply")
                            return
                        time.sleep(0.01)

                rt = threading.Thread(target=auto_reply, daemon=True)
                rt.start()
                res2 = adapter.request("session.resume", {
                    "sessionId": "s1", "operationId": "op-res1", "text": "continue",
                })
                rt.join(timeout=2.0)
                self.assertEqual(res2, {"ok": True})
                types_after = [e["type"] for e in adapter.emitted]
                self.assertEqual(types_after, [
                    "session.started", "turn.failed", "session.completed",
                    "session.started", "message.completed", "turn.completed",
                ])
                self.assertTrue(adapter.emitted[3].get("resumed"))
                self.assertEqual(adapter.emitted[5]["finalText"], "resumed reply")
            finally:
                adapter.shutdown()

    def test_operation_id_idempotency_across_retries_and_restart(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp, reply_timeout_sec=5.0)
            try:
                r1 = adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})
                r2 = adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})
                self.assertEqual(r1, {"ok": True})
                self.assertEqual(r2, {"ok": True})
                self.assertEqual(len([e for e in adapter.emitted if e["type"] == "session.started"]), 1)

                with self.assertRaises(mq.AdapterError) as ctx:
                    adapter.request("session.create", {"sessionId": "s2", "operationId": "op-c"})
                self.assertEqual(ctx.exception.kind, "protocol_error")

                # Concurrent retry while session.send is in-flight shares the single turn
                results: list[dict] = []

                def call_send():
                    results.append(adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-s", "text": "once",
                    }))

                t1 = threading.Thread(target=call_send, daemon=True)
                t2 = threading.Thread(target=call_send, daemon=True)
                t1.start()
                t2.start()
                dl = time.monotonic() + 2.0
                while not adapter.queue.list_messages(0):
                    self.assertLess(time.monotonic(), dl)
                    time.sleep(0.01)
                msgs = adapter.queue.list_messages(0)
                self.assertEqual(len(msgs), 1)
                adapter.queue.post_reply(msgs[0]["id"], "s1", "single reply")
                t1.join(timeout=2.0)
                t2.join(timeout=2.0)
                self.assertEqual(results, [{"ok": True}, {"ok": True}])
                self.assertEqual(adapter.state["counter"], 1)
            finally:
                adapter.shutdown()

            # Restart adapter and replay same operationId -> does NOT queue a second message
            adapter2 = CaptureAdapter(tmp, reply_timeout_sec=5.0)
            try:
                r3 = adapter2.request("session.send", {
                    "sessionId": "s1", "operationId": "op-s", "text": "once",
                })
                self.assertEqual(r3, {"ok": True})
                self.assertEqual(adapter2.state["counter"], 1)
                self.assertEqual(adapter2.queue.list_messages(0), [])
            finally:
                adapter2.shutdown()

    def test_thread_safety_emit_post_reply_and_busy_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp, reply_timeout_sec=5.0)
            try:
                adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})
                with adapter.lock:
                    s1 = adapter.state["sessions"]["s1"]

                # Concurrent _emit + session_replay + _save_state
                errs: list[BaseException] = []

                def emit_worker(tid: int):
                    try:
                        for i in range(25):
                            adapter._emit(s1, {"type": "session.activity", "sessionId": "s1", "summary": f"{tid}-{i}"})
                            adapter.request("session.replay", {"sessionId": "s1", "fromSeq": 0})
                    except BaseException as exc:  # noqa: BLE001
                        errs.append(exc)

                threads = [threading.Thread(target=emit_worker, args=(i,)) for i in range(6)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=5.0)
                self.assertEqual(errs, [])
                seqs = [e["seq"] for e in adapter.emitted]
                self.assertEqual(seqs, list(range(1, 152)))

                # Concurrent post_reply calls for the same msg_id + distinct msg_ids on a dedicated Queue
                q_conc = mq.Queue(tmp / "queue_conc")
                for i in range(1, 11):
                    q_conc.post(f"q-{i:06d}", {"id": f"q-{i:06d}", "sessionId": "s1", "text": "x"})
                outcomes: list[str] = []
                olock = threading.Lock()

                def reply_worker(mid: str):
                    res = q_conc.post_reply(mid, "s1", "reply")
                    with olock:
                        outcomes.append(res)

                rthreads = [
                    threading.Thread(target=reply_worker, args=(f"q-{i:06d}",))
                    for i in range(1, 11)
                    for _ in range(3)
                ]
                for t in rthreads:
                    t.start()
                for t in rthreads:
                    t.join(timeout=5.0)
                self.assertEqual(outcomes.count("ok"), 10)
                self.assertEqual(outcomes.count("already"), 20)
                self.assertEqual(list((q_conc.root / "replies").glob("*.tmp")), [])

                # Active-turn busy guard on overlapping session.send
                t_active = threading.Thread(
                    target=lambda: adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-busy-1", "text": "first",
                    }),
                    daemon=True,
                )
                t_active.start()
                dl = time.monotonic() + 2.0
                while not adapter.queue.list_messages(0):
                    self.assertLess(time.monotonic(), dl)
                    time.sleep(0.01)
                with self.assertRaises(mq.AdapterError) as bctx:
                    adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-busy-2", "text": "second",
                    })
                self.assertEqual(bctx.exception.kind, "busy")
                msgs = adapter.queue.list_messages(0)
                adapter.queue.post_reply(msgs[0]["id"], "s1", "done")
                t_active.join(timeout=2.0)
            finally:
                adapter.shutdown()

    def test_http_auth_security_and_body_limits(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            q = mq.Queue(Path(td) / "queue")
            q.post("q-000001", {"id": "q-000001", "sessionId": "s1", "text": "hi"})
            token = "secret-token-value"
            handler_cls = mq._make_api_handler(q, token)

            # 1) Unauthorized GET & POST (checked before oversized body)
            code, body, _, sock, h = dispatch_http(
                handler_cls, "GET", "/v1/status", headers={"Authorization": "Bearer wrong"},
            )
            self.assertEqual(code, 401)
            self.assertEqual(sock.timeout_set, mq.HTTP_SOCKET_TIMEOUT_SEC)

            code, body, _, _, h = dispatch_http(
                handler_cls,
                "POST",
                "/v1/reply",
                headers={"Authorization": "Bearer wrong", "Content-Length": str(10_000_000)},
                body=b"",
            )
            self.assertEqual(code, 401)
            self.assertTrue(h.close_connection)

            auth = {"Authorization": f"Bearer {token}"}

            # 2) Chunked encoding rejected cleanly
            code, _, _, _, h = dispatch_http(
                handler_cls,
                "POST",
                "/v1/claim",
                headers={**auth, "Transfer-Encoding": "chunked"},
                body=b"",
            )
            self.assertEqual(code, 501)
            self.assertTrue(h.close_connection)

            # 3) Negative / invalid Content-Length rejected cleanly
            code, _, _, _, h = dispatch_http(
                handler_cls, "POST", "/v1/claim", headers={**auth, "Content-Length": "-5"},
            )
            self.assertEqual(code, 400)

            code, _, _, _, h = dispatch_http(
                handler_cls, "POST", "/v1/claim", headers={**auth, "Content-Length": "abc"},
            )
            self.assertEqual(code, 400)

            # 4) Oversized Content-Length -> 413 before reading body
            code, _, _, _, h = dispatch_http(
                handler_cls,
                "POST",
                "/v1/reply",
                headers={**auth, "Content-Length": str(mq.MAX_HTTP_BODY_BYTES + 1)},
                body=b"",
            )
            self.assertEqual(code, 413)
            self.assertTrue(h.close_connection)

            # 5) Invalid msg_id regex rejected before path construction
            code, body, _, _, _ = dispatch_http(
                handler_cls, "POST", "/v1/claim", headers=auth, body=b'{"id":"../../etc/passwd"}',
            )
            self.assertEqual(code, 400)
            self.assertEqual(body["error"], "invalid id")

            code, body, _, _, _ = dispatch_http(
                handler_cls, "POST", "/v1/reply", headers=auth,
                body=b'{"id":"../bad","sessionId":"s1","text":"hi"}',
            )
            self.assertEqual(code, 400)
            self.assertEqual(body["error"], "invalid id")

            # 6) Happy path /v1/messages -> /v1/claim -> /v1/reply
            code, body, _, _, _ = dispatch_http(handler_cls, "GET", "/v1/messages?after=0", headers=auth)
            self.assertEqual(code, 200)
            self.assertEqual(len(body["messages"]), 1)

            code, body, _, _, _ = dispatch_http(
                handler_cls, "POST", "/v1/claim", headers=auth, body=b'{"id":"q-000001"}',
            )
            self.assertEqual(code, 200)

            code, body, _, _, _ = dispatch_http(
                handler_cls, "POST", "/v1/reply", headers=auth,
                body=b'{"id":"q-000001","sessionId":"s1","text":"ok"}',
            )
            self.assertEqual(code, 200)
            self.assertEqual(body["result"], "ok")

    def test_lease_reclaim_cursor_visibility_and_numeric_sort(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            q = mq.Queue(Path(td) / "queue", claim_lease_sec=0.01)
            q.post("q-000001", {"id": "q-000001", "sessionId": "s1", "text": "first"})
            msgs = q.list_messages(0)
            self.assertEqual([m["id"] for m in msgs], ["q-000001"])
            cursor = msgs[0]["seq"]
            self.assertEqual(cursor, 1)

            self.assertTrue(q.claim("q-000001"))
            time.sleep(0.03)

            # Even with after=1, reclaimed q-000001 gets a fresh delivery seq > 1
            reclaimed_msgs = q.list_messages(after_seq=cursor)
            self.assertEqual([m["id"] for m in reclaimed_msgs], ["q-000001"])
            self.assertGreater(reclaimed_msgs[0]["seq"], cursor)
            cursor2 = reclaimed_msgs[0]["seq"]

            # Next message posted afterwards advances monotonically beyond reclaimed seq
            q.post("q-000002", {"id": "q-000002", "sessionId": "s1", "text": "second"})
            next_msgs = q.list_messages(after_seq=cursor2)
            self.assertEqual([m["id"] for m in next_msgs], ["q-000002"])
            self.assertGreater(next_msgs[0]["seq"], cursor2)

            # Numeric sort across >= 1_000_000
            q.post("q-1000000", {"id": "q-1000000", "sessionId": "s1", "text": "million"})
            q.post("q-0999999", {"id": "q-0999999", "sessionId": "s1", "text": "just-before"})
            # Wait: q-1000000 was posted before q-0999999 so its delivery seq is lower;
            # test files written with natural seqs (e.g. from state counter 999999 -> 1000000)
            q2 = mq.Queue(Path(td) / "queue_sort")
            q2.post("q-999999", {"id": "q-999999", "sessionId": "s1", "text": "a"})
            q2.post("q-1000000", {"id": "q-1000000", "sessionId": "s1", "text": "b"})
            ordered = [m["id"] for m in q2.list_messages(0)]
            self.assertEqual(ordered, ["q-999999", "q-1000000"])

    def test_tailnet_retry_loop_and_preserve_on_total_bind_failure(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            q = mq.Queue(Path(td) / "queue")
            bound_hosts: list[tuple[str, int]] = []
            tailnet_calls = {"n": 0}

            class StubHttpSrv:
                def __init__(self, addr, _handler):
                    self.addr = addr
                    self.daemon_threads = False
                    bound_hosts.append(addr)

                def serve_forever(self):
                    return

                def shutdown(self):
                    return

                def server_close(self):
                    return

            def flaky_tailnet():
                tailnet_calls["n"] += 1
                return "100.64.10.20" if tailnet_calls["n"] >= 3 else None

            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                mgr = mq.ApiServerManager(
                    q,
                    port=18422,
                    retry_interval_sec=0.02,
                    tailnet_detector=flaky_tailnet,
                    server_cls=StubHttpSrv,
                )
                info = mgr.start()
                try:
                    self.assertEqual(info["listening"], ["127.0.0.1"])
                    self.assertIsNone(info["tailnet"])
                    cfg_mode = stat.S_IMODE(mgr.cfg_path.stat().st_mode)
                    self.assertEqual(cfg_mode, 0o600)

                    dl = time.monotonic() + 2.0
                    while time.monotonic() < dl:
                        cfg = json.loads(mgr.cfg_path.read_text(encoding="utf-8"))
                        if cfg.get("tailnet") == "100.64.10.20":
                            break
                        time.sleep(0.02)
                    cfg = json.loads(mgr.cfg_path.read_text(encoding="utf-8"))
                    self.assertEqual(cfg["tailnet"], "100.64.10.20")
                    self.assertIn("http://100.64.10.20:18422", cfg["urls"])
                    self.assertIn("100.64.10.20", cfg["listening"])
                finally:
                    mgr.stop()
            self.assertIn("Tailscale IPv4 unavailable", stderr_buf.getvalue())

            # Total bind failure preserves existing adapter-api.json
            existing_cfg = {"version": "1", "port": 18422, "urls": ["http://127.0.0.1:18422"], "token": "keep"}
            mgr.cfg_path.write_text(json.dumps(existing_cfg), encoding="utf-8")

            class FailingSrv:
                def __init__(self, addr, _handler):
                    raise OSError("address already in use")

            stderr_fail = io.StringIO()
            with contextlib.redirect_stderr(stderr_fail):
                mgr_fail = mq.ApiServerManager(
                    q,
                    port=18422,
                    retry_interval_sec=0,
                    tailnet_detector=lambda: "100.64.10.20",
                    server_cls=FailingSrv,
                )
                fail_info = mgr_fail.start()
                mgr_fail.stop()
            self.assertEqual(fail_info["urls"], [])
            self.assertEqual(json.loads(mgr.cfg_path.read_text(encoding="utf-8")), existing_cfg)
            self.assertIn("HTTP bind failed", stderr_fail.getvalue())

    def test_api_port_precedence_and_safe_parsing(self) -> None:
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            self.assertEqual(mq.parse_api_port("not-a-port", 18422), 18422)
            self.assertEqual(mq.parse_api_port("70000", 18422), 18422)
            self.assertEqual(mq.parse_api_port("0", 18422), 18422)
        self.assertIn("invalid AURQIS_MUSE_API_PORT", stderr_buf.getvalue())
        self.assertIn("out-of-range AURQIS_MUSE_API_PORT", stderr_buf.getvalue())

        with mock.patch.dict(os.environ, {"AURQIS_MUSE_API_PORT": "19555"}):
            self.assertEqual(mq.resolve_api_port({"port": 18422}), 19555)
        with mock.patch.dict(os.environ, {"AURQIS_MUSE_API_PORT": "bad"}):
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(mq.resolve_api_port({"port": 18500}), 18500)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("AURQIS_MUSE_API_PORT", None)
            self.assertEqual(mq.resolve_api_port({"port": 18501}), 18501)
            self.assertEqual(mq.resolve_api_port(None), 18422)

    def test_v110_capabilities_validation_attachments_and_tailnet_ip_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp)
            try:
                desc = adapter.request("describe", {})
                caps = desc["capabilities"]
                self.assertFalse(caps["canEdit"])
                self.assertFalse(caps["canPlan"])
                self.assertFalse(caps["runsLocally"])
                self.assertTrue(caps["canInterrupt"])
                self.assertTrue(caps["canResume"])
                self.assertEqual(desc["limits"]["execConfinement"], "none")

                # Valid create + model/empty effort + permissionPolicy
                res = adapter.request("session.create", {
                    "sessionId": "s1",
                    "operationId": "op-c1",
                    "model": "muse-wonder",
                    "effort": "",
                    "permissionPolicy": {"mode": "read-only", "exec": "none", "approval": "never"},
                })
                self.assertEqual(res, {"ok": True})
                started = adapter.emitted[0]
                self.assertEqual(started["model"], "muse-wonder")
                self.assertEqual(started["effort"], "default")
                self.assertEqual(started["effortSource"], "requested-unverified")

                # Invalid model / unsupported effort / plan detail rejected
                with self.assertRaises(mq.AdapterError) as mctx:
                    adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-bad-m", "text": "hi", "model": "unknown-model",
                    })
                self.assertEqual(mctx.exception.kind, "protocol_error")

                with self.assertRaises(mq.AdapterError) as ectx:
                    adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-bad-e", "text": "hi", "effort": "high",
                    })
                self.assertEqual(ectx.exception.kind, "protocol_error")

                with self.assertRaises(mq.AdapterError) as pctx:
                    adapter.request("session.send", {
                        "sessionId": "s1", "operationId": "op-bad-p", "text": "hi",
                        "permissionPolicy": {"mode": "read-only", "exec": "none", "approval": "never", "detail": "plan"},
                    })
                self.assertEqual(pctx.exception.kind, "protocol_error")
            finally:
                adapter.shutdown()

            # file:// URL unwrapping in extract_image_attachments
            img = tmp / "chart photo.png"
            img.write_bytes(b"\x89PNG\r\n\x1a\n")
            file_url = img.resolve().as_uri()
            cleaned, atts = mq.extract_image_attachments(
                f"See ![chart]({file_url}) and ![remote](https://example.com/a.png)",
                str(tmp),
            )
            self.assertEqual(len(atts), 1)
            self.assertEqual(atts[0]["name"], "chart photo.png")
            self.assertEqual(Path(atts[0]["path"]).resolve(), img.resolve())
            self.assertIn("https://example.com/a.png", cleaned)

            # _is_tailnet_ipv4 handles malformed lines safely
            self.assertFalse(mq._is_tailnet_ipv4("100.abc.1.2"))
            self.assertFalse(mq._is_tailnet_ipv4("100.63.1.2"))
            self.assertFalse(mq._is_tailnet_ipv4("100.128.1.2"))
            self.assertTrue(mq._is_tailnet_ipv4("100.64.0.10"))

    def test_watch_outbound_open_vs_closed_and_initial_prompt(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp, reply_timeout_sec=5.0)
            try:
                out_thread = threading.Thread(target=adapter.watch_outbound, daemon=True)
                out_thread.start()

                adapter.request("session.create", {
                    "sessionId": "s-init",
                    "operationId": "op-init",
                    "initialPrompt": "hello on create",
                })
                dl = time.monotonic() + 2.0
                while not adapter.queue.list_messages(0):
                    self.assertLess(time.monotonic(), dl)
                    time.sleep(0.01)
                msgs = adapter.queue.list_messages(0)
                adapter.queue.post_reply(msgs[0]["id"], "s-init", "init reply")
                dl = time.monotonic() + 2.0
                while not any(e["type"] == "turn.completed" for e in adapter.emitted):
                    self.assertLess(time.monotonic(), dl)
                    time.sleep(0.01)

                # Outbound post on open session is emitted with turnId and finalText
                out_file = adapter.queue.root / "outbound" / "msg1.json"
                out_file.write_text(json.dumps({"sessionId": "s-init", "text": "proactive"}), encoding="utf-8")
                dl = time.monotonic() + 3.0
                while out_file.exists():
                    self.assertLess(time.monotonic(), dl)
                    time.sleep(0.02)
                completed = [e for e in adapter.emitted if e["type"] == "turn.completed"]
                self.assertEqual(len(completed), 2)
                self.assertEqual(completed[1]["finalText"], "proactive")
                self.assertTrue(completed[1]["turnId"])

                # Stop session, then drop outbound file -> must NOT emit after session.completed
                adapter.request("session.stop", {"sessionId": "s-init", "operationId": "op-stop"})
                before_count = len(adapter.emitted)
                out_closed = adapter.queue.root / "outbound" / "msg2.json"
                out_closed.write_text(json.dumps({"sessionId": "s-init", "text": "blocked"}), encoding="utf-8")
                time.sleep(0.15)
                self.assertEqual(len(adapter.emitted), before_count)
                self.assertTrue(out_closed.exists())
            finally:
                adapter.shutdown()

    def test_replay_retention_floor_and_detect_tailnet_windows(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            adapter = CaptureAdapter(tmp)
            try:
                adapter.request("session.create", {"sessionId": "s1", "operationId": "op-c"})
                with adapter.lock:
                    s1 = adapter.state["sessions"]["s1"]
                for i in range(mq.EVENT_CAP + 5):
                    adapter._emit(s1, {"type": "session.activity", "sessionId": "s1", "summary": str(i)})
                # Exclusive fromSeq within retained boundary succeeds
                min_seq = adapter.state["sessions"]["s1"]["events"][0]["seq"]
                res = adapter.request("session.replay", {"sessionId": "s1", "fromSeq": min_seq - 1})
                self.assertEqual(res["events"][0]["seq"], min_seq)
                # Older than retention raises not_found
                with self.assertRaises(mq.AdapterError) as ctx:
                    adapter.request("session.replay", {"sessionId": "s1", "fromSeq": min_seq - 2})
                self.assertEqual(ctx.exception.kind, "not_found")
            finally:
                adapter.shutdown()

        # Verify detect_tailnet_ipv4 scans x86 path, passes CREATE_NO_WINDOW on nt,
        # and ignores malformed lines before valid 100.x IP.
        calls: list[tuple[list[str], int]] = []

        class FakeProc:
            def __init__(self, stdout: str):
                self.stdout = stdout

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs.get("creationflags", 0)))
            if r"Program Files (x86)" in cmd[0]:
                return FakeProc("100.bad.0.1\n100.64.0.10\n")
            raise FileNotFoundError("not installed")

        with (
            mock.patch.object(mq.os, "name", "nt"),
            mock.patch.object(mq.subprocess, "CREATE_NO_WINDOW", 0x08000000, create=True),
            mock.patch.object(mq.shutil, "which", return_value=None),
            mock.patch.object(mq.subprocess, "run", side_effect=fake_run),
        ):
            ip = mq.detect_tailnet_ipv4()
        self.assertEqual(ip, "100.64.0.10")
        self.assertTrue(any(flags == 0x08000000 for _, flags in calls))


if __name__ == "__main__":
    unittest.main()
