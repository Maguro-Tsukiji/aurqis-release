#!/usr/bin/env python3
"""muse adapter for AURQIS2 (local queue + tailnet HTTP bridge).

muse lives on the cloud side and exposes no API/CLI/MCP endpoint a PC can
call. This adapter therefore uses a mailbox the product owns: a queue
directory on this machine.

    %LOCALAPPDATA%\\aurqis2\\muse-queue\\
        pending\\     messages for muse (one JSON file per message)
        processing\\  claimed by muse's poller
        done\\        answered messages (archive)
        cancelled\\   cancelled / timed-out messages (archive)
        replies\\     muse's replies, named by message id

session.send / session.resume write a pending file and wait for its reply. On
muse's side, muse long-polls this adapter's HTTP API over the tailnet
(/v1/wait), claims the message (/v1/claim) and posts the reply back
(/v1/reply); the token for that API lives in adapter-api.json in the queue
directory. The queue files are the adapter's own durable spool — muse no
longer reads or writes them directly. (Transitional fallback: the doorbell in
doorbell.json still rings on new posts, and a muse-side poller may still
work the folders directly until it is switched over.)

The host only offers this adapter when poller.json exists in the queue
directory, i.e. when a muse-side poller has actually been set up for this
machine. See docs/distribution-agents.md.

Protocol: AURQIS2 adapter protocol v1.10 (stdio, one JSON-RPC 2.0 message per
line). Standard library only.
"""

from __future__ import annotations

import collections
import concurrent.futures
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROTOCOL_VERSION = "1"
ADAPTER_VERSION = "0.3.0"
REPLY_TIMEOUT_SEC = 900
POLL_INTERVAL_SEC = 2.0
HISTORY_CAP = 30
EVENT_CAP = 1000
OPERATION_CAP = 500
EVENT_RETENTION_SEC = 315360000
OPERATION_RETENTION_SEC = 315360000

# muse-facing HTTP API (v1): muse's VM is a client on the user's tailnet,
# so the adapter serves a small authenticated HTTP API on the tailnet
# address (+ loopback) and muse long-polls it instead of reaching into
# the queue folders. The queue files remain only as this adapter's own
# durable spool. See docs/muse-adapter-tailscale-redesign-2026-11-28.md.
DEFAULT_API_PORT = 18422
CLAIM_LEASE_SEC = 600
TAILNET_RETRY_SEC = 60.0
HTTP_SOCKET_TIMEOUT_SEC = 30.0
MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB
JANITOR_INTERVAL_SEC = 15.0

DEFAULT_MODEL_ID = "muse-wonder"
DESCRIBE_MODELS = [
    {
        "id": DEFAULT_MODEL_ID,
        "label": "Muse Wonder",
        "efforts": [],
        "defaultEffort": None,
        "isDefault": True,
    }
]
VALID_ROLES = ("research", "edit", "review", "verify")

MSG_ID_RE = re.compile(r"q-\d+")


def parse_api_port(raw: str | None, default: int | None = DEFAULT_API_PORT) -> int | None:
    """Safely parse a TCP port string without crashing at import time."""
    if raw is None or not str(raw).strip():
        return default
    text = str(raw).strip()
    try:
        port = int(text)
    except ValueError:
        sys.stderr.write(f"[muse-queue] invalid AURQIS_MUSE_API_PORT={raw!r}; ignoring\n")
        return default
    if not (1 <= port <= 65535):
        sys.stderr.write(f"[muse-queue] out-of-range AURQIS_MUSE_API_PORT={port}; ignoring\n")
        return default
    return port


API_PORT = parse_api_port(os.environ.get("AURQIS_MUSE_API_PORT"), DEFAULT_API_PORT) or DEFAULT_API_PORT

BASE_DIR = Path(os.environ.get("LOCALAPPDATA") or str(Path.home())) / "aurqis2"
QUEUE_DIR = BASE_DIR / "muse-queue"
STATE_PATH = BASE_DIR / "adapters" / "muse" / "state.json"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _digest(value) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _atomic_write_text(target: Path, content: str, mode: int | None = None) -> None:
    """Write content via a unique sibling temp file and atomically replace target."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.stem}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        if mode is not None:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(content)
                    f.flush()
            except BaseException:
                raise
        else:
            tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, target)
        if mode is not None:
            try:
                os.chmod(target, mode)
            except OSError:
                pass
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


IMAGE_MD_RE = re.compile(r'!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)')
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


# Local image references in a reply become protocol attachments
# (spec v1.4): an existing local image file is named in
# message.completed and the host copies it into its own store.
# Remote URLs, data URIs and missing files stay as plain text.
def extract_image_attachments(text: str, base_dir: str):
    attachments = []

    def take(match):
        if len(attachments) >= 6:
            return match.group(0)
        raw_target = match.group(2)
        if raw_target.startswith("//"):
            return match.group(0)
        parsed = urllib.parse.urlsplit(raw_target)
        scheme = parsed.scheme.lower()
        if scheme in ("http", "https", "data"):
            return match.group(0)
        if scheme == "file":
            if parsed.netloc and parsed.netloc.lower() != "localhost":
                return match.group(0)
            target = urllib.request.url2pathname(parsed.path)
        elif len(scheme) > 1:
            # Non-drive URI schemes (e.g. ftp:, mailto:) stay plain text.
            return match.group(0)
        else:
            target = urllib.parse.unquote(raw_target)
        p = Path(target)
        if not p.is_absolute():
            p = Path(base_dir or ".") / p
        if p.suffix.lower() not in IMAGE_EXTS:
            return match.group(0)
        try:
            if not p.is_file():
                return match.group(0)
        except OSError:
            return match.group(0)
        attachments.append({"name": p.name, "path": str(p.resolve())})
        return ""

    cleaned = IMAGE_MD_RE.sub(take, text)
    if not attachments:
        return text, []
    return re.sub(r"\n{3,}", "\n\n", cleaned).strip(), attachments


class AdapterError(Exception):
    def __init__(self, kind: str, message: str, rpc_code: int | None = None):
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.rpc_code = rpc_code


def _invalid(message: str) -> AdapterError:
    return AdapterError("protocol_error", message, -32602)


def safe_unlink(path: Path, retries: int = 8) -> None:
    """Unlink tolerating Windows sharing violations (WinError 32): the other
    side may still hold the file briefly. A leftover file is inert (message
    ids are unique), so giving up after a few retries is safe."""
    for _ in range(retries):
        try:
            path.unlink(missing_ok=True)
            return
        except OSError:
            time.sleep(0.4)


def _ring_log(root: Path, text: str) -> None:
    try:
        with open(root / "ring.log", "a", encoding="utf-8") as f:
            f.write(f"{datetime.now(timezone.utc).isoformat()} {text}\n")
    except Exception:
        pass


def ring_doorbell(root: Path) -> None:
    """Best-effort wake-up bell for muse's poller. Configured per
    machine by doorbell.json in the queue dir (written by muse's
    setup); absent on machines whose poller polls the folder
    directly. The bell carries no content — just the pending
    count — and every failure is ignored for delivery purposes
    (the queue files remain the source of truth), but attempts
    are recorded in ring.log so a silent bell can be diagnosed."""
    try:
        cfg = json.loads((root / "doorbell.json").read_text(encoding="utf-8"))
        url = str(cfg.get("url") or "")
        if not url:
            _ring_log(root, "no url in doorbell.json")
            return
        n = len(list((root / "pending").glob("*.json")))
        data = json.dumps({"n": n}).encode("utf-8")

        def send() -> None:
            req = urllib.request.Request(
                url,
                data=data,
                headers={
                    "Content-Type": "application/json",
                    "User-Agent": "aurqis2-muse-queue/1.0",
                },
                method="POST",
            )
            try:
                body = urllib.request.urlopen(req, timeout=5).read()
                _ring_log(root, f"ok n={n} resp={body[:80]!r}")
                return
            except Exception as e:
                _ring_log(root, f"urllib failed n={n}: {e!r}")
            # Fallback: curl uses the OS cert store and proxy
            # settings, which fixes most environment-specific
            # urllib failures on macOS.
            curl_bin = shutil.which("curl") or ("/usr/bin/curl" if os.path.exists("/usr/bin/curl") else None)
            if not curl_bin:
                _ring_log(root, "curl unavailable")
                return
            try:
                flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
                r = subprocess.run(
                    [
                        curl_bin,
                        "-fsS",
                        "-m",
                        "8",
                        "-X",
                        "POST",
                        "-H",
                        "Content-Type: application/json",
                        "-d",
                        data.decode("utf-8"),
                        url,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=12,
                    creationflags=flags,
                )
                _ring_log(root, f"curl rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]!r}")
            except Exception as e:
                _ring_log(root, f"curl failed: {e!r}")

        threading.Thread(target=send, daemon=True).start()
    except Exception as e:
        _ring_log(root, f"setup failed: {e!r}")


class Queue:
    def __init__(self, root: Path, reply_timeout_sec: float = REPLY_TIMEOUT_SEC,
                 claim_lease_sec: float = CLAIM_LEASE_SEC):
        self.root = Path(root)
        self.reply_timeout_sec = float(reply_timeout_sec)
        self.claim_lease_sec = float(claim_lease_sec)
        for sub in ("pending", "processing", "done", "cancelled", "replies", "outbound"):
            (self.root / sub).mkdir(parents=True, exist_ok=True)
        # Shared lock + condition: /v1/wait sleepers and wait_reply waiters
        # share this condition, and all spool/answered/seq mutations run
        # under self.lock so concurrent HTTP/RPC threads stay serialized.
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.answered: collections.deque[str] = collections.deque(maxlen=500)
        self.answered_set: set[str] = set()
        self._seq_path = self.root / "delivery-seq.json"
        self._last_seq = self._load_initial_seq()

        # Recover durable completion state: if a stale reply from a prior
        # adapter life exists on disk, archive its spool item to done/ before
        # deleting the orphan reply so reclaim_expired_claims never redelivers it.
        for stale in sorted((self.root / "replies").glob("*.json")):
            msg_id = stale.stem
            if self.valid_msg_id(msg_id):
                self._archive_answered_locked(msg_id)
                self._mark_answered(msg_id)
            safe_unlink(stale, retries=2)

        done_ids = sorted(
            (p.stem for p in (self.root / "done").glob("*.json") if self.valid_msg_id(p.stem)),
            key=self._seq_of,
        )
        for msg_id in done_ids[-500:]:
            self._mark_answered(msg_id)

    @staticmethod
    def valid_msg_id(msg_id: str) -> bool:
        return isinstance(msg_id, str) and bool(MSG_ID_RE.fullmatch(msg_id))

    @staticmethod
    def _seq_of(msg_id: str) -> int:
        m = re.fullmatch(r"q-(\d+)", msg_id or "")
        return int(m.group(1)) if m else 0

    def _read_payload(self, path: Path) -> dict | None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def _delivery_seq_of(self, payload: dict | None, path: Path) -> int:
        if isinstance(payload, dict):
            raw_seq = payload.get("seq")
            if isinstance(raw_seq, int) and not isinstance(raw_seq, bool) and raw_seq > 0:
                return raw_seq
            return self._seq_of(str(payload.get("id") or path.stem))
        return self._seq_of(path.stem)

    def _load_initial_seq(self) -> int:
        best = 0
        seq_data = self._read_payload(self._seq_path)
        if seq_data and isinstance(seq_data.get("lastSeq"), int):
            best = max(best, seq_data["lastSeq"])
        for sub in ("pending", "processing", "done", "cancelled"):
            for path in (self.root / sub).glob("*.json"):
                best = max(best, self._seq_of(path.stem))
                payload = self._read_payload(path)
                if payload is not None:
                    best = max(best, self._delivery_seq_of(payload, path))
        return best

    def _alloc_delivery_seq_locked(self, min_seq: int = 0) -> int:
        next_seq = max(self._last_seq + 1, int(min_seq or 0))
        self._last_seq = next_seq
        try:
            _atomic_write_text(self._seq_path, json.dumps({"lastSeq": next_seq}))
        except OSError:
            pass
        return next_seq

    def notify_changed(self) -> None:
        with self.changed:
            self.changed.notify_all()

    def _mark_answered(self, msg_id: str) -> None:
        with self.lock:
            if msg_id in self.answered_set:
                return
            if self.answered.maxlen is not None and len(self.answered) >= self.answered.maxlen:
                evicted = self.answered.popleft()
                self.answered_set.discard(evicted)
            self.answered.append(msg_id)
            self.answered_set.add(msg_id)

    def _is_answered_locked(self, msg_id: str) -> bool:
        return msg_id in self.answered_set or (self.root / "done" / f"{msg_id}.json").exists()

    def _unlink_nonblocking(self, path: Path) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            threading.Thread(target=safe_unlink, args=(path,), daemon=True).start()

    def _move_spool_locked(self, msg_id: str, target_dir: str) -> None:
        """Move any spool file for msg_id from pending/ or processing/ into target_dir."""
        dst = self.root / target_dir / f"{msg_id}.json"
        for sub in ("processing", "pending"):
            src = self.root / sub / f"{msg_id}.json"
            if not src.exists():
                continue
            if not dst.exists():
                try:
                    src.replace(dst)
                    continue
                except OSError:
                    pass
            self._unlink_nonblocking(src)

    def _archive_answered_locked(self, msg_id: str) -> None:
        self._move_spool_locked(msg_id, "done")

    def _cancel_message_locked(self, msg_id: str) -> None:
        self._move_spool_locked(msg_id, "cancelled")
        self._unlink_nonblocking(self.root / "replies" / f"{msg_id}.json")
        self.changed.notify_all()

    def cancel_message(self, msg_id: str | None) -> None:
        if not msg_id or not self.valid_msg_id(msg_id):
            self.notify_changed()
            return
        with self.changed:
            self._cancel_message_locked(msg_id)

    def post(self, msg_id: str, payload: dict) -> dict:
        if not self.valid_msg_id(msg_id):
            raise AdapterError("protocol_error", f"invalid message id: {msg_id}")
        with self.changed:
            item = dict(payload)
            if not isinstance(item.get("seq"), int) or item.get("seq", 0) <= 0:
                item["seq"] = self._alloc_delivery_seq_locked(min_seq=self._seq_of(msg_id))
            else:
                self._last_seq = max(self._last_seq, int(item["seq"]))
            path = self.root / "pending" / f"{msg_id}.json"
            _atomic_write_text(path, json.dumps(item, ensure_ascii=False))
            self.changed.notify_all()
        ring_doorbell(self.root)
        return item

    def wait_reply(
        self,
        msg_id: str,
        cancel: threading.Event,
        shutdown: threading.Event | None = None,
    ) -> str | None:
        if not self.valid_msg_id(msg_id):
            raise AdapterError("protocol_error", f"invalid message id: {msg_id}")
        reply_path = self.root / "replies" / f"{msg_id}.json"
        deadline = time.monotonic() + self.reply_timeout_sec
        with self.changed:
            while True:
                if cancel.is_set() or (shutdown is not None and shutdown.is_set()):
                    self._cancel_message_locked(msg_id)
                    return None
                if reply_path.exists():
                    text = ""
                    try:
                        data = json.loads(reply_path.read_text(encoding="utf-8"))
                        text = str(data.get("text", "")).strip()
                    except (OSError, ValueError):
                        # Still being written (or briefly locked): keep waiting.
                        # Never delete a reply we could not read.
                        text = ""
                    if text:
                        self._archive_answered_locked(msg_id)
                        self._unlink_nonblocking(reply_path)
                        self._mark_answered(msg_id)
                        self.changed.notify_all()
                        return text
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._cancel_message_locked(msg_id)
                    raise AdapterError("timeout", f"no reply from muse within {int(self.reply_timeout_sec)}s")
                self.changed.wait(timeout=min(remaining, POLL_INTERVAL_SEC))

    # ----- HTTP API backing (the spool above, served over HTTP) -------------
    def reclaim_expired_claims(self) -> int:
        """Janitor for claimed spool files older than the lease: an
        answered one is archived to done/; a cancelled one is removed;
        an unanswered one (the claiming worker died mid-turn) returns to
        pending/ with a fresh delivery sequence so after=<seq> pollers
        still see it."""
        now = time.time()
        reclaimed = 0
        with self.changed:
            changed = False
            for path in sorted((self.root / "processing").glob("*.json"), key=lambda p: self._seq_of(p.stem)):
                msg_id = path.stem
                try:
                    if now - path.stat().st_mtime <= self.claim_lease_sec:
                        continue
                    if self._is_answered_locked(msg_id):
                        dst = self.root / "done" / path.name
                        if not dst.exists():
                            path.replace(dst)
                        else:
                            self._unlink_nonblocking(path)
                        changed = True
                        continue
                    if (self.root / "cancelled" / path.name).exists():
                        self._unlink_nonblocking(path)
                        changed = True
                        continue
                    payload = self._read_payload(path)
                    dst = self.root / "pending" / path.name
                    if payload is not None:
                        new_seq = self._alloc_delivery_seq_locked(min_seq=self._seq_of(msg_id))
                        payload["seq"] = new_seq
                        payload["reclaimedAt"] = now_iso()
                        _atomic_write_text(dst, json.dumps(payload, ensure_ascii=False))
                        self._unlink_nonblocking(path)
                    else:
                        path.replace(dst)
                    reclaimed += 1
                    changed = True
                except OSError:
                    pass
            if changed:
                self.changed.notify_all()
        return reclaimed

    def list_messages(self, after_seq: int) -> list:
        with self.changed:
            self.reclaim_expired_claims()
            items: list[tuple[int, int, dict]] = []
            for path in (self.root / "pending").glob("*.json"):
                payload = self._read_payload(path)
                if payload is None:
                    continue
                dseq = self._delivery_seq_of(payload, path)
                if dseq > after_seq:
                    if payload.get("seq") != dseq:
                        payload = dict(payload, seq=dseq)
                    items.append((dseq, self._seq_of(str(payload.get("id") or path.stem)), payload))
            items.sort(key=lambda row: (row[0], row[1]))
            return [row[2] for row in items]

    def wait_messages(self, after_seq: int, timeout: float) -> list:
        deadline = time.monotonic() + timeout
        with self.changed:
            while True:
                msgs = self.list_messages(after_seq)
                if msgs:
                    return msgs
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return []
                self.changed.wait(timeout=min(remaining, 5.0))

    def claim(self, msg_id: str) -> bool:
        if not self.valid_msg_id(msg_id):
            return False
        with self.changed:
            if self._is_answered_locked(msg_id) or (self.root / "cancelled" / f"{msg_id}.json").exists():
                return False
            src = self.root / "pending" / f"{msg_id}.json"
            dst = self.root / "processing" / f"{msg_id}.json"
            try:
                src.replace(dst)
            except OSError:
                return False
            try:
                os.utime(dst, None)
            except OSError:
                pass
            self.changed.notify_all()
            return True

    def post_reply(self, msg_id: str, session_id: str, text: str) -> str:
        """Write a reply for wait_reply to consume and archive the spool item.
        Returns one of "ok" | "already" | "unknown" | "session_mismatch"."""
        if not self.valid_msg_id(msg_id):
            return "unknown"
        with self.changed:
            done_path = self.root / "done" / f"{msg_id}.json"
            reply_path = self.root / "replies" / f"{msg_id}.json"
            if done_path.exists():
                if session_id:
                    done_spool = self._read_payload(done_path)
                    if done_spool is not None and str(done_spool.get("sessionId", "")) != session_id:
                        return "session_mismatch"
                return "already"
            if reply_path.exists():
                if session_id:
                    existing_reply = self._read_payload(reply_path)
                    if existing_reply is not None and str(existing_reply.get("sessionId", "")) != session_id:
                        return "session_mismatch"
                return "already"
            if msg_id in self.answered_set:
                return "already"
            spool = None
            for sub in ("processing", "pending"):
                p = self.root / sub / f"{msg_id}.json"
                if p.exists():
                    spool = self._read_payload(p)
                    break
            if spool is None:
                return "unknown"
            expected_sid = str(spool.get("sessionId", ""))
            if session_id and expected_sid != session_id:
                return "session_mismatch"
            _atomic_write_text(
                reply_path,
                json.dumps({"id": msg_id, "sessionId": expected_sid, "text": text}, ensure_ascii=False),
            )
            self._archive_answered_locked(msg_id)
            self._mark_answered(msg_id)
            self.changed.notify_all()
            return "ok"

    def counts(self) -> dict:
        with self.changed:
            self.reclaim_expired_claims()
            return {
                "pending": len(list((self.root / "pending").glob("*.json"))),
                "processing": len(list((self.root / "processing").glob("*.json"))),
            }


# ----- muse-facing HTTP API (v1) -------------------------------------------


def _is_tailnet_ipv4(ip: str) -> bool:
    parts = ip.strip().split(".")
    if len(parts) != 4 or parts[0] != "100":
        return False
    try:
        second = int(parts[1])
        third = int(parts[2])
        fourth = int(parts[3])
    except ValueError:
        return False
    return 64 <= second <= 127 and 0 <= third <= 255 and 0 <= fourth <= 255


def detect_tailnet_ipv4() -> str | None:
    candidates = []
    found = shutil.which("tailscale")
    if found:
        candidates.append(found)
    candidates += [
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
    ]
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    seen: set[str] = set()
    for exe in candidates:
        if exe in seen:
            continue
        seen.add(exe)
        for args in (["ip", "-4"], ["ip"]):
            try:
                r = subprocess.run(
                    [exe, *args],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    creationflags=flags,
                )
                for line in (r.stdout or "").splitlines():
                    ip = line.strip()
                    if _is_tailnet_ipv4(ip):
                        return ip
            except Exception:
                continue
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if _is_tailnet_ipv4(ip):
                return ip
    except Exception:
        pass
    return None


def _make_api_handler(queue: Queue, token: str):
    expected_auth = f"Bearer {token}".encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "aurqis-muse-queue/1.0"
        timeout = HTTP_SOCKET_TIMEOUT_SEC

        def setup(self) -> None:
            super().setup()
            try:
                self.connection.settimeout(HTTP_SOCKET_TIMEOUT_SEC)
            except Exception:
                pass

        def log_message(self, *_args):  # keep the adapter's stderr clean
            pass

        def _json(self, code: int, obj: dict) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authed(self) -> bool:
            got = self.headers.get("Authorization", "").encode("utf-8", errors="replace")
            return hmac.compare_digest(got, expected_auth)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            if not self._authed():
                self._json(401, {"ok": False, "error": "unauthorized"})
                return
            if parsed.path == "/v1/status":
                c = queue.counts()
                self._json(
                    200,
                    {
                        "ok": True,
                        "version": "1",
                        "pending": c["pending"],
                        "processing": c["processing"],
                    },
                )
                return
            if parsed.path in ("/v1/wait", "/v1/messages"):
                try:
                    after = int((qs.get("after") or ["0"])[0])
                except ValueError:
                    after = 0
                if parsed.path == "/v1/messages":
                    self._json(200, {"ok": True, "messages": queue.list_messages(after)})
                    return
                try:
                    timeout = float((qs.get("timeout") or ["25"])[0])
                except ValueError:
                    timeout = 25.0
                timeout = max(1.0, min(timeout, 60.0))
                msgs = queue.wait_messages(after, timeout)
                self._json(200, {"ok": True, "timeout": not msgs, "messages": msgs})
                return
            self._json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            parsed = urllib.parse.urlparse(self.path)
            if not self._authed():
                self.close_connection = True
                self._json(401, {"ok": False, "error": "unauthorized"})
                return
            te = (self.headers.get("Transfer-Encoding") or "").strip().lower()
            if te:
                self.close_connection = True
                self._json(501, {"ok": False, "error": "transfer-encoding not supported"})
                return
            cl_headers = self.headers.get_all("Content-Length") or []
            if len(cl_headers) > 1 and len({v.strip() for v in cl_headers}) > 1:
                self.close_connection = True
                self._json(400, {"ok": False, "error": "conflicting content-length"})
                return
            raw_cl = cl_headers[0].strip() if cl_headers else "0"
            try:
                length = int(raw_cl)
            except ValueError:
                self.close_connection = True
                self._json(400, {"ok": False, "error": "invalid content-length"})
                return
            if length < 0:
                self.close_connection = True
                self._json(400, {"ok": False, "error": "negative content-length"})
                return
            if length > MAX_HTTP_BODY_BYTES:
                self.close_connection = True
                self._json(413, {"ok": False, "error": "payload too large"})
                return
            try:
                raw = self.rfile.read(length) if length > 0 else b"{}"
            except (TimeoutError, OSError):
                self.close_connection = True
                return
            if len(raw) != length:
                self.close_connection = True
                self._json(400, {"ok": False, "error": "incomplete body"})
                return
            try:
                data = json.loads(raw.decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("object expected")
            except (ValueError, UnicodeDecodeError):
                self._json(400, {"ok": False, "error": "bad json"})
                return
            if parsed.path == "/v1/claim":
                msg_id = str(data.get("id", ""))
                if not queue.valid_msg_id(msg_id):
                    self._json(400, {"ok": False, "error": "invalid id"})
                    return
                if queue.claim(msg_id):
                    self._json(200, {"ok": True})
                else:
                    self._json(409, {"ok": False, "error": "not claimable"})
                return
            if parsed.path == "/v1/reply":
                msg_id = str(data.get("id", ""))
                text = str(data.get("text", ""))
                if not msg_id or not text.strip():
                    self._json(400, {"ok": False, "error": "id and text are required"})
                    return
                if not queue.valid_msg_id(msg_id):
                    self._json(400, {"ok": False, "error": "invalid id"})
                    return
                result = queue.post_reply(msg_id, str(data.get("sessionId", "")), text)
                if result in ("ok", "already"):
                    self._json(200, {"ok": True, "result": result})
                elif result == "session_mismatch":
                    self._json(409, {"ok": False, "error": "session mismatch"})
                else:
                    self._json(404, {"ok": False, "error": "unknown id"})
                return
            self._json(404, {"ok": False, "error": "not found"})

    return Handler


def resolve_api_port(existing_cfg: dict | None = None, explicit_port: int | None = None) -> int:
    """Resolve HTTP API port: explicit arg > valid AURQIS_MUSE_API_PORT env >
    valid persisted port in adapter-api.json > DEFAULT_API_PORT."""
    if explicit_port is not None:
        if 1 <= int(explicit_port) <= 65535:
            return int(explicit_port)
    env_raw = os.environ.get("AURQIS_MUSE_API_PORT")
    if env_raw is not None and env_raw.strip():
        parsed = parse_api_port(env_raw, default=None)
        if parsed is not None:
            return parsed
    if isinstance(existing_cfg, dict):
        try:
            persisted = int(existing_cfg.get("port") or 0)
            if 1 <= persisted <= 65535:
                return persisted
        except (TypeError, ValueError):
            pass
    return DEFAULT_API_PORT


class ApiServerManager:
    """Manages loopback + tailnet HTTP API servers with a 60s tailnet bind retry loop."""

    def __init__(
        self,
        queue: Queue,
        *,
        port: int | None = None,
        retry_interval_sec: float = TAILNET_RETRY_SEC,
        tailnet_detector=detect_tailnet_ipv4,
        server_cls=ThreadingHTTPServer,
    ) -> None:
        self.queue = queue
        self.retry_interval_sec = float(retry_interval_sec)
        self._detect_tailnet = tailnet_detector
        self._server_cls = server_cls
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._servers: list[ThreadingHTTPServer] = []
        self._retry_thread: threading.Thread | None = None
        self.cfg_path = queue.root / "adapter-api.json"
        self.info: dict = {
            "version": "1",
            "port": DEFAULT_API_PORT,
            "urls": [],
            "tailnet": None,
            "listening": [],
        }
        self._explicit_port = port
        self._token = ""
        self._handler = None

    def _write_cfg_locked(self) -> None:
        if not self.info["urls"]:
            sys.stderr.write(
                f"[muse-queue] HTTP API bound to 0 addresses on port {self.info['port']}; "
                f"preserving existing {self.cfg_path.name}\n"
            )
            return
        payload = dict(self.info, token=self._token)
        _atomic_write_text(
            self.cfg_path,
            json.dumps(payload, ensure_ascii=False, indent=1),
            mode=0o600,
        )

    def _try_bind_locked(self, host: str) -> bool:
        if not host or host in self.info["listening"]:
            return host in self.info["listening"]
        try:
            srv = self._server_cls((host, self.info["port"]), self._handler)
            srv.daemon_threads = True
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            self._servers.append(srv)
            self.info["urls"].append(f"http://{host}:{self.info['port']}")
            self.info["listening"].append(host)
            if host != "127.0.0.1":
                self.info["tailnet"] = host
            sys.stderr.write(f"[muse-queue] HTTP API listening on http://{host}:{self.info['port']}\n")
            return True
        except OSError as e:
            sys.stderr.write(f"[muse-queue] HTTP bind failed on {host}:{self.info['port']}: {e}\n")
            return False

    def start(self) -> dict:
        try:
            existing: dict | None = None
            try:
                raw = json.loads(self.cfg_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    existing = raw
                    self._token = str(raw.get("token") or "")
            except (OSError, ValueError):
                pass
            if not self._token:
                self._token = secrets.token_urlsafe(32)
            port = resolve_api_port(existing, self._explicit_port)
            self.info["port"] = port
            self._handler = _make_api_handler(self.queue, self._token)

            with self._lock:
                self._try_bind_locked("127.0.0.1")
                tailnet_ip = self._detect_tailnet()
                if not tailnet_ip:
                    sys.stderr.write(
                        f"[muse-queue] Tailscale IPv4 unavailable at startup; "
                        f"retrying bind every {self.retry_interval_sec:g}s\n"
                    )
                elif tailnet_ip != "127.0.0.1":
                    self._try_bind_locked(tailnet_ip)
                self._write_cfg_locked()
                need_retry = self.info["tailnet"] is None

            if need_retry and self.retry_interval_sec > 0:
                self._retry_thread = threading.Thread(
                    target=self._retry_loop, daemon=True, name="muse-tailnet-retry"
                )
                self._retry_thread.start()
        except Exception:
            traceback.print_exc(file=sys.stderr)
        with self._lock:
            return dict(self.info, token=self._token) if self.info["urls"] else dict(self.info)

    def _retry_loop(self) -> None:
        while not self._stop.wait(self.retry_interval_sec):
            try:
                tailnet_ip = self._detect_tailnet()
                with self._lock:
                    changed = False
                    if "127.0.0.1" not in self.info["listening"]:
                        if self._try_bind_locked("127.0.0.1"):
                            changed = True
                    if tailnet_ip and tailnet_ip != "127.0.0.1" and self.info["tailnet"] is None:
                        if self._try_bind_locked(tailnet_ip):
                            changed = True
                    elif not tailnet_ip:
                        sys.stderr.write(
                            f"[muse-queue] Tailscale IPv4 still unavailable; "
                            f"retrying in {self.retry_interval_sec:g}s\n"
                        )
                    if changed:
                        self._write_cfg_locked()
                    if self.info["tailnet"] is not None and "127.0.0.1" in self.info["listening"]:
                        return
            except Exception:
                traceback.print_exc(file=sys.stderr)

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            servers = list(self._servers)
            self._servers.clear()
        for srv in servers:
            try:
                srv.shutdown()
            except Exception:
                pass
            try:
                srv.server_close()
            except Exception:
                pass


def start_api_server(queue: Queue, **kwargs) -> dict:
    """Start the muse-facing HTTP API and return its info dict."""
    mgr = ApiServerManager(queue, **kwargs)
    return mgr.start()


class ActiveTurn:
    def __init__(self, turn_id: str, msg_id: str | None = None) -> None:
        self.turn_id = turn_id
        self.msg_id = msg_id
        self.cancel = threading.Event()
        self.reason: str | None = None
        self.finished = False
        self.done_event = threading.Event()


class MuseAdapter:
    def __init__(
        self,
        queue_dir: Path | None = None,
        state_path: Path | None = None,
        *,
        start_http: bool = True,
        start_outbound: bool = True,
        reply_timeout_sec: float = REPLY_TIMEOUT_SEC,
        claim_lease_sec: float = CLAIM_LEASE_SEC,
        tailnet_retry_sec: float = TAILNET_RETRY_SEC,
        janitor_interval_sec: float = JANITOR_INTERVAL_SEC,
    ) -> None:
        self.queue_dir = Path(queue_dir) if queue_dir is not None else QUEUE_DIR
        self.state_path = Path(state_path) if state_path is not None else STATE_PATH
        self.queue = Queue(
            self.queue_dir,
            reply_timeout_sec=reply_timeout_sec,
            claim_lease_sec=claim_lease_sec,
        )
        self.lock = threading.RLock()
        self.stdout_lock = threading.Lock()
        self.shutdown_event = threading.Event()
        self.state = self._load_state()
        max_spool_id = max(
            (
                self.queue._seq_of(p.stem)
                for sub in ("pending", "processing", "done", "cancelled")
                for p in (self.queue.root / sub).glob("*.json")
            ),
            default=0,
        )
        if int(self.state.get("counter", 0)) < max_spool_id:
            self.state["counter"] = max_spool_id
        self.active_turns: dict[str, ActiveTurn] = {}
        self.inflight: dict[str, tuple[concurrent.futures.Future, str]] = {}
        self._bg_threads: list[threading.Thread] = []
        self._janitor_interval_sec = float(janitor_interval_sec)

        if start_outbound:
            t_out = threading.Thread(target=self.watch_outbound, daemon=True, name="muse-outbound")
            t_out.start()
            self._bg_threads.append(t_out)

        if self._janitor_interval_sec > 0:
            t_jan = threading.Thread(target=self._janitor_loop, daemon=True, name="muse-janitor")
            t_jan.start()
            self._bg_threads.append(t_jan)

        self.api_manager: ApiServerManager | None = None
        self.api_info: dict = {}
        if start_http:
            self.api_manager = ApiServerManager(self.queue, retry_interval_sec=tailnet_retry_sec)
            self.api_info = self.api_manager.start()

    def shutdown(self) -> None:
        self.shutdown_event.set()
        with self.lock:
            turns = list(self.active_turns.values())
        for turn in turns:
            turn.cancel.set()
        self.queue.notify_changed()
        if self.api_manager is not None:
            self.api_manager.stop()

    def _janitor_loop(self) -> None:
        while not self.shutdown_event.wait(self._janitor_interval_sec):
            try:
                self.queue.reclaim_expired_claims()
            except Exception:
                pass

    # ----- proactive posts ---------------------------------------------------
    def watch_outbound(self) -> None:
        """Deliver messages dropped into the queue's outbound folder.

        Each file is {"sessionId": ..., "text": ...}. When the session is
        known and open, the text is appended to its history and emitted as a
        normal completed muse turn, so muse can speak in a thread without
        waiting to be addressed (status posts, greetings). Unknown or closed
        sessions are left in place."""
        out_dir = self.queue.root / "outbound"
        while not self.shutdown_event.is_set():
            try:
                for path in sorted(out_dir.glob("*.json")):
                    if self.shutdown_event.is_set():
                        break
                    try:
                        data = json.loads(path.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    if not isinstance(data, dict):
                        continue
                    session_id = str(data.get("sessionId", ""))
                    raw_text = str(data.get("text", "")).strip()
                    if not raw_text or not session_id:
                        continue
                    with self.lock:
                        session = self.state["sessions"].get(session_id)
                        if not session or session.get("closed") or session.get("silenced"):
                            continue
                        cwd = session.get("cwd") or ""
                    text, atts = extract_image_attachments(raw_text, cwd)
                    with self.lock:
                        session = self.state["sessions"].get(session_id)
                        if not session or session.get("closed") or session.get("silenced"):
                            continue
                        session["turnCounter"] = int(session.get("turnCounter", 0)) + 1
                        turn_id = f"t{session['turnCounter']}"
                        session.setdefault("history", []).append({"role": "muse", "text": text})
                        session["history"] = session["history"][-(HISTORY_CAP * 2):]
                        ev: dict = {
                            "type": "message.completed",
                            "sessionId": session_id,
                            "turnId": turn_id,
                            "text": text,
                        }
                        if atts:
                            ev["attachments"] = atts
                        self._emit(session, ev)
                        self._emit(
                            session,
                            {
                                "type": "turn.completed",
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "finalText": text,
                            },
                        )
                    safe_unlink(path)
            except Exception:
                pass
            self.shutdown_event.wait(2.0)

    # ----- state -----------------------------------------------------------
    def _load_state(self) -> dict:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("sessions", {})
                data.setdefault("counter", 0)
                data.setdefault("operations", {})
                return data
        except (OSError, ValueError):
            pass
        return {"sessions": {}, "counter": 0, "operations": {}}

    def _save_state(self) -> None:
        with self.lock:
            payload = json.dumps(self.state, ensure_ascii=False)
        _atomic_write_text(self.state_path, payload)

    def _session(self, session_id: str) -> dict:
        session = self.state["sessions"].get(session_id)
        if session is None:
            raise AdapterError("not_found", f"unknown session: {session_id}")
        return session

    # ----- output ----------------------------------------------------------
    def _write(self, obj: dict) -> None:
        line = json.dumps(obj, ensure_ascii=False)
        with self.stdout_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def _result(self, req_id, result) -> None:
        self._write({"jsonrpc": "2.0", "protocolVersion": PROTOCOL_VERSION, "id": req_id, "result": result})

    def _error(self, req_id, code: int, err: AdapterError) -> None:
        self._write(
            {
                "jsonrpc": "2.0",
                "protocolVersion": PROTOCOL_VERSION,
                "id": req_id,
                "error": {"code": code, "message": err.message, "data": {"errorKind": err.kind}},
            }
        )

    def _emit(self, session: dict, event: dict) -> dict | None:
        with self.lock:
            if session.get("silenced"):
                return None
            session["lastSeq"] = int(session.get("lastSeq", 0)) + 1
            ev = dict(event)
            ev.setdefault("protocolVersion", PROTOCOL_VERSION)
            ev["seq"] = session["lastSeq"]
            ev.setdefault("at", now_iso())
            events = session.setdefault("events", [])
            events.append(ev)
            if len(events) > EVENT_CAP:
                session["events"] = events[-EVENT_CAP:]
            self._save_state()
            self._write({"jsonrpc": "2.0", "protocolVersion": PROTOCOL_VERSION, "method": "event", "params": ev})
            return ev

    # ----- validation -------------------------------------------------------
    @staticmethod
    def _validate_policy(policy) -> dict:
        if not isinstance(policy, dict):
            raise _invalid("permissionPolicy must be an object")
        if policy.get("mode") not in ("read-only", "edit"):
            raise _invalid("permissionPolicy.mode must be read-only | edit")
        if policy.get("approval", "on-request") not in ("never", "on-request"):
            raise _invalid("permissionPolicy.approval must be never | on-request")
        if policy.get("exec", "none") not in ("none", "on-request", "allow"):
            raise _invalid("permissionPolicy.exec must be none | on-request | allow")
        if policy.get("detail") == "plan":
            raise _invalid("plan mode is not supported by this adapter (canPlan=false)")
        return dict(policy)

    @staticmethod
    def _validate_model_and_effort(model, effort) -> tuple[str | None, str | None]:
        if model is not None:
            if not isinstance(model, str) or not model.strip():
                raise _invalid("model must be a non-empty string")
            chosen = next((m for m in DESCRIBE_MODELS if m["id"] == model), None)
            if chosen is None:
                raise _invalid(f'model "{model}" is not in describe.models')
        else:
            chosen = next((m for m in DESCRIBE_MODELS if m.get("isDefault")), DESCRIBE_MODELS[0])

        if effort is not None:
            if not isinstance(effort, str):
                raise _invalid("effort must be a string")
            if effort == "":
                # Fixed-model adapters with efforts: [] accept empty effort cleanly per v1.10.
                effort = None
            elif effort not in chosen["efforts"]:
                raise _invalid(f'effort "{effort}" is not supported by model "{chosen["id"]}"')
        return model, effort

    def _validate_overrides(self, params: dict) -> tuple[dict | None, str | None, str | None]:
        policy = None
        if "permissionPolicy" in params and params.get("permissionPolicy") is not None:
            policy = self._validate_policy(params["permissionPolicy"])
        has_model = "model" in params and params.get("model") is not None
        has_effort = "effort" in params and params.get("effort") is not None
        model_in = params.get("model") if has_model else None
        effort_in = params.get("effort") if has_effort else None
        model, effort = self._validate_model_and_effort(model_in, effort_in)
        return policy, model, effort

    # ----- idempotency ------------------------------------------------------
    def idempotent(self, method: str, params: dict, handler) -> dict:
        has_op = "operationId" in params and params["operationId"] is not None
        if not has_op:
            return handler(params)
        operation_id = params["operationId"]
        if not isinstance(operation_id, str) or not operation_id.strip():
            raise _invalid("operationId must be a non-empty string")
        args = {k: v for k, v in params.items() if k not in ("operationId", "protocolVersion")}
        fingerprint = _digest({"method": method, **args})

        with self.lock:
            ops = self.state.setdefault("operations", {})
            previous = ops.get(operation_id)
            if previous is not None:
                if previous.get("hash") != fingerprint:
                    raise _invalid("operationId reused with different arguments")
                return dict(previous["result"])
            if operation_id in self.inflight:
                future, inflight_hash = self.inflight[operation_id]
                if inflight_hash != fingerprint:
                    raise _invalid("operationId reused with different arguments")
                waiter = future
            else:
                waiter = None
                future = concurrent.futures.Future()
                self.inflight[operation_id] = (future, fingerprint)

        if waiter is not None:
            return dict(waiter.result())

        try:
            result = handler(params)
            if not isinstance(result, dict):
                result = {"ok": True}
            with self.lock:
                ops = self.state.setdefault("operations", {})
                ops[operation_id] = {
                    "method": method,
                    "hash": fingerprint,
                    "result": result,
                    "acceptedAt": now_iso(),
                }
                while len(ops) > OPERATION_CAP:
                    ops.pop(next(iter(ops)))
                self._save_state()
                self.inflight.pop(operation_id, None)
            future.set_result(result)
            return dict(result)
        except BaseException as err:
            with self.lock:
                self.inflight.pop(operation_id, None)
            future.set_exception(err)
            raise

    # ----- RPC methods -------------------------------------------------------
    def describe(self, _params: dict) -> dict:
        ready = (self.queue_dir / "poller.json").exists()
        return {
            "protocolVersion": PROTOCOL_VERSION,
            "adapter": {"id": "muse", "name": "muse", "version": ADAPTER_VERSION},
            "agent": {"displayName": "muse"},
            "route": "relay",
            "auth": {
                "kind": "local-queue",
                "status": "ok" if ready else "missing",
                "detail": (
                    "queue bridge; muse uses the tailnet HTTP API (long-poll / claim / reply), queue files are the adapter's spool"
                    if ready
                    else "no muse-side poller configured for this machine (poller.json missing)"
                ),
            },
            "capabilities": {
                "canEdit": False,
                "canPlan": False,
                "canInterrupt": True,
                "canResume": True,
                "canStream": False,
                "runsLocally": False,
                "authKind": "local-queue",
                "models": DESCRIBE_MODELS,
            },
            "models": DESCRIBE_MODELS,
            "limits": {
                "replyTimeoutSec": self.queue.reply_timeout_sec,
                "eventRetentionSec": EVENT_RETENTION_SEC,
                "operationRetentionSec": OPERATION_RETENTION_SEC,
                "execConfinement": "none",
            },
        }

    def session_create(self, params: dict) -> dict:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        role = params.get("role", "edit")
        if role is not None and role not in VALID_ROLES:
            raise _invalid("role must be research | edit | review | verify")
        role = role or "edit"
        cwd = params.get("cwd")
        if cwd is not None and not isinstance(cwd, str):
            raise _invalid("cwd must be a string")
        policy, model, effort = self._validate_overrides(params)
        initial_prompt = params.get("initialPrompt")
        if initial_prompt is not None and not isinstance(initial_prompt, str):
            raise _invalid("initialPrompt must be a string")

        turn_to_run: tuple[ActiveTurn, str, dict] | None = None
        with self.lock:
            existing_turn = self.active_turns.get(session_id)
            if existing_turn is not None and not existing_turn.finished:
                raise AdapterError("busy", "a turn is already running for this session")
            if session_id not in self.state["sessions"]:
                self.state["sessions"][session_id] = {
                    "history": [],
                    "lastSeq": 0,
                    "events": [],
                    "cwd": str(cwd or ""),
                    "role": role,
                    "model": model or DEFAULT_MODEL_ID,
                    "effort": effort or "default",
                    "permissionPolicy": policy or {"mode": "read-only", "exec": "none", "approval": "never"},
                    "turnCounter": 0,
                    "closed": False,
                    "silenced": False,
                }
            else:
                session = self.state["sessions"][session_id]
                if cwd:
                    session["cwd"] = str(cwd)
                if policy is not None:
                    session["permissionPolicy"] = policy
                if model is not None:
                    session["model"] = model
                if effort is not None:
                    session["effort"] = effort
                session["closed"] = False
                session["silenced"] = False
            session = self.state["sessions"][session_id]
            self._save_state()
            self._emit(
                session,
                {
                    "type": "session.started",
                    "sessionId": session_id,
                    "role": role,
                    "model": session.get("model") or DEFAULT_MODEL_ID,
                    "effort": session.get("effort") or "default",
                    "effortSource": "requested-unverified",
                },
            )
            if initial_prompt and initial_prompt.strip():
                turn_to_run = self._prepare_turn_locked(session_id, session, initial_prompt)

        if turn_to_run is not None:
            turn, msg_id, payload = turn_to_run
            threading.Thread(
                target=self._run_prepared_turn,
                args=(session_id, turn, msg_id, payload),
                daemon=True,
                name=f"muse-init-turn-{turn.turn_id}",
            ).start()
        return {"ok": True}

    def session_resume(self, params: dict) -> dict:
        # Spec shape: resume reopens the session AND delivers the given text
        # as the next turn (session.send is for live sessions). Sessions live
        # in the on-disk state, so reopening is a state update + turn run.
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        cwd = params.get("cwd")
        if cwd is not None and not isinstance(cwd, str):
            raise _invalid("cwd must be a string")
        raw_text = params.get("text", "")
        if raw_text is not None and not isinstance(raw_text, str):
            raise _invalid("text must be a string")
        text = str(raw_text or "")
        policy, model, effort = self._validate_overrides(params)

        turn_to_run: tuple[ActiveTurn, str, dict] | None = None
        with self.lock:
            session = self._session(session_id)
            existing_turn = self.active_turns.get(session_id)
            if existing_turn is not None and not existing_turn.finished:
                raise AdapterError("busy", "a turn is already running for this session")
            was_closed = bool(session.get("closed"))
            if cwd:
                session["cwd"] = str(cwd)
            if policy is not None:
                session["permissionPolicy"] = policy
            if model is not None:
                session["model"] = model
            if effort is not None:
                session["effort"] = effort
            session["closed"] = False
            session["silenced"] = False
            self._save_state()
            if text or was_closed:
                self._emit(
                    session,
                    {
                        "type": "session.started",
                        "sessionId": session_id,
                        "resumed": True,
                        "model": session.get("model") or DEFAULT_MODEL_ID,
                        "effort": session.get("effort") or "default",
                        "effortSource": "requested-unverified",
                    },
                )
            if text:
                turn_to_run = self._prepare_turn_locked(session_id, session, text)

        if turn_to_run is not None:
            turn, msg_id, payload = turn_to_run
            self._run_prepared_turn(session_id, turn, msg_id, payload)
        return {"ok": True}

    def session_replay(self, params: dict) -> dict:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        from_seq = params.get("fromSeq", 0)
        if not isinstance(from_seq, int) or isinstance(from_seq, bool) or from_seq < 0:
            raise _invalid("fromSeq must be a non-negative integer")
        with self.lock:
            session = self._session(session_id)
            retained = list(session.get("events", []))
            last_seq = int(session.get("lastSeq", 0))
            if last_seq > len(retained) and retained:
                min_retained_seq = int(retained[0].get("seq", 1))
                if from_seq < min_retained_seq - 1:
                    raise AdapterError("not_found", f"events before seq {min_retained_seq} are no longer retained")
            events = [dict(e) for e in retained if int(e.get("seq", 0)) > from_seq]
            return {
                "protocolVersion": PROTOCOL_VERSION,
                "events": events,
                "closed": bool(session.get("closed", False)),
            }

    def _prepare_turn_locked(self, session_id: str, session: dict, text: str) -> tuple[ActiveTurn, str, dict]:
        existing = self.active_turns.get(session_id)
        if existing is not None and not existing.finished:
            raise AdapterError("busy", "a turn is already running for this session")
        session["turnCounter"] = int(session.get("turnCounter", 0)) + 1
        turn_id = f"t{session['turnCounter']}"
        self.state["counter"] = int(self.state.get("counter", 0)) + 1
        msg_id = f"q-{self.state['counter']:06d}"
        history = list(session.get("history", []))[-HISTORY_CAP:]
        session.setdefault("history", []).append({"role": "user", "text": text})
        session["history"] = session["history"][-(HISTORY_CAP * 2):]
        turn = ActiveTurn(turn_id=turn_id, msg_id=msg_id)
        self.active_turns[session_id] = turn
        self._save_state()
        payload = {
            "id": msg_id,
            "sessionId": session_id,
            "turnId": turn_id,
            "text": text,
            "history": history,
            "at": now_iso(),
            # Which project/thread this conversation belongs to, so
            # the answering side can keep projects strictly apart.
            "cwd": session.get("cwd", ""),
            "userMarker": "[[user]]",
            "userMarkerMeaning": "When a post or transcript attributes a message to [[user]], that author is the owner (the human user operating this app).",
        }
        return turn, msg_id, payload

    def _finish_turn_failed_locked(self, session_id: str, session: dict, turn: ActiveTurn,
                                   error_kind: str, detail: str) -> bool:
        if turn.finished:
            return False
        turn.finished = True
        if self.active_turns.get(session_id) is turn:
            self.active_turns.pop(session_id, None)
        self._emit(
            session,
            {
                "type": "turn.failed",
                "sessionId": session_id,
                "turnId": turn.turn_id,
                "errorKind": error_kind,
                "detail": detail,
                "message": detail,
            },
        )
        return True

    def _run_prepared_turn(self, session_id: str, turn: ActiveTurn, msg_id: str, payload: dict) -> None:
        try:
            self.queue.post(msg_id, payload)
            try:
                reply = self.queue.wait_reply(msg_id, turn.cancel, shutdown=self.shutdown_event)
            except AdapterError as err:
                if err.kind == "timeout":
                    with self.lock:
                        session = self.state["sessions"].get(session_id)
                        if session is not None:
                            self._finish_turn_failed_locked(session_id, session, turn, "timeout", err.message)
                    return
                raise
            if reply is None:
                with self.lock:
                    session = self.state["sessions"].get(session_id)
                    if session is not None:
                        self._finish_turn_failed_locked(
                            session_id,
                            session,
                            turn,
                            "interrupted",
                            "interrupted before muse replied",
                        )
                return

            with self.lock:
                session = self.state["sessions"].get(session_id)
                cwd = session.get("cwd") or "" if session else ""
            cleaned_reply, atts = extract_image_attachments(reply, cwd)

            with self.lock:
                session = self.state["sessions"].get(session_id)
                if session is None or turn.finished or session.get("closed") or session.get("silenced"):
                    return
                turn.finished = True
                if self.active_turns.get(session_id) is turn:
                    self.active_turns.pop(session_id, None)
                session.setdefault("history", []).append({"role": "muse", "text": cleaned_reply})
                session["history"] = session["history"][-(HISTORY_CAP * 2):]
                ev: dict = {
                    "type": "message.completed",
                    "sessionId": session_id,
                    "turnId": turn.turn_id,
                    "text": cleaned_reply,
                }
                if atts:
                    ev["attachments"] = atts
                self._emit(session, ev)
                self._emit(
                    session,
                    {
                        "type": "turn.completed",
                        "sessionId": session_id,
                        "turnId": turn.turn_id,
                        "finalText": cleaned_reply,
                    },
                )
        finally:
            with self.lock:
                turn.finished = True
                if self.active_turns.get(session_id) is turn:
                    self.active_turns.pop(session_id, None)
            turn.done_event.set()

    def session_send(self, params: dict) -> dict:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        raw_text = params.get("text")
        if not isinstance(raw_text, str) or not raw_text:
            raise _invalid("text is required")
        text = raw_text
        policy, model, effort = self._validate_overrides(params)

        with self.lock:
            session = self._session(session_id)
            if session.get("closed"):
                raise AdapterError("protocol_error", "session is closed; use session.resume")
            if policy is not None:
                session["permissionPolicy"] = policy
            if model is not None:
                session["model"] = model
            if effort is not None:
                session["effort"] = effort
            turn, msg_id, payload = self._prepare_turn_locked(session_id, session, text)

        self._run_prepared_turn(session_id, turn, msg_id, payload)
        return {"ok": True}

    def session_interrupt(self, params: dict) -> dict:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        turn_msg_id: str | None = None
        with self.lock:
            self._session(session_id)
            turn = self.active_turns.get(session_id)
            if turn is not None and not turn.finished:
                turn.reason = "interrupt"
                turn.cancel.set()
                turn_msg_id = turn.msg_id
        if turn_msg_id is not None:
            self.queue.cancel_message(turn_msg_id)
        else:
            self.queue.notify_changed()
        return {"ok": True}

    def session_stop(self, params: dict) -> dict:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise _invalid("sessionId is required")
        turn_msg_id: str | None = None
        with self.lock:
            session = self._session(session_id)
            if session.get("closed"):
                return {"ok": True}
            session["closed"] = True
            turn = self.active_turns.get(session_id)
            if turn is not None:
                turn.reason = "stop"
                turn.cancel.set()
                turn_msg_id = turn.msg_id
                if not turn.finished:
                    self._finish_turn_failed_locked(
                        session_id,
                        session,
                        turn,
                        "interrupted",
                        "session stopped by host",
                    )
            self._emit(session, {"type": "session.completed", "sessionId": session_id})
            session["silenced"] = True
            self._save_state()
        if turn_msg_id is not None:
            self.queue.cancel_message(turn_msg_id)
        else:
            self.queue.notify_changed()
        return {"ok": True}

    # ----- main loop ---------------------------------------------------------
    def request(self, method: str, params: dict) -> dict:
        if not isinstance(params, dict):
            raise _invalid("params must be an object")
        if method == "describe":
            return self.describe(params)
        if method == "session.replay":
            return self.session_replay(params)
        handlers = {
            "session.create": self.session_create,
            "session.resume": self.session_resume,
            "session.send": self.session_send,
            "session.interrupt": self.session_interrupt,
            "session.stop": self.session_stop,
        }
        handler = handlers.get(method)
        if handler is None:
            raise AdapterError("unknown", f"method not found: {method}", -32601)
        return self.idempotent(method, params, handler)

    def handle(self, req: dict) -> None:
        req_id = req.get("id")
        method = req.get("method", "")
        params = req.get("params")
        if params is None:
            params = {}
        try:
            result = self.request(method, params)
            if req_id is not None:
                self._result(req_id, result)
        except AdapterError as err:
            if req_id is not None:
                if err.rpc_code is not None:
                    code = err.rpc_code
                elif err.kind == "not_found":
                    code = -32004
                else:
                    code = -32000
                self._error(req_id, code, err)
        except Exception as err:  # noqa: BLE001 - report, never crash the loop
            traceback.print_exc(file=sys.stderr)
            if req_id is not None:
                self._error(req_id, -32000, AdapterError("internal", str(err)))

    def run(self) -> None:
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=16)
        control_pool = concurrent.futures.ThreadPoolExecutor(max_workers=8)
        control_methods = {"describe", "session.stop", "session.interrupt", "session.replay"}
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    req = json.loads(line)
                except ValueError:
                    self._error(None, -32700, AdapterError("protocol_error", "parse error"))
                    continue
                if not isinstance(req, dict) or not isinstance(req.get("method"), str):
                    if isinstance(req, dict) and "id" in req:
                        self._error(req.get("id"), -32600, AdapterError("protocol_error", "invalid request"))
                    continue
                if "protocolVersion" in req and req.get("protocolVersion") != PROTOCOL_VERSION:
                    if "id" in req:
                        self._error(
                            req.get("id"),
                            -32602,
                            AdapterError("protocol_error", 'protocolVersion must be "1"'),
                        )
                    continue
                if "params" in req and req["params"] is not None and not isinstance(req["params"], dict):
                    if "id" in req:
                        self._error(
                            req.get("id"),
                            -32602,
                            AdapterError("protocol_error", "params must be an object"),
                        )
                    continue
                executor = control_pool if req.get("method") in control_methods else pool
                executor.submit(self.handle, req)
        finally:
            control_pool.shutdown(wait=False, cancel_futures=True)
            pool.shutdown(wait=False, cancel_futures=True)
            self.shutdown()


def main() -> None:
    # The host speaks UTF-8 NDJSON. On Japanese Windows, Python's stdio
    # defaults to cp932, which would corrupt Japanese text on the wire:
    # pin stdin/stdout to UTF-8 with bare \n line endings.
    for stream in (sys.stdin, sys.stdout):
        try:
            stream.reconfigure(encoding="utf-8", newline="\n")  # type: ignore[attr-defined]
        except (AttributeError, ValueError):
            pass
    MuseAdapter().run()


if __name__ == "__main__":
    main()
