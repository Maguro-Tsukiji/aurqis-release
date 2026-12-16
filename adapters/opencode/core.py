"""AURQIS2 OpenCode adapter core (spec v1.8, wire protocolVersion "1").

Translates the common protocol to OpenCode's ACP server
(`opencode acp`, Agent Client Protocol: JSON-RPC over stdio). One
ACP process per AURQIS2 session, spawned in the session's cwd.
Transport-agnostic: main.py wraps it in the process-type stdio
JSON-RPC envelope. Standard library only.

Design notes:
- This adapter is a HARNESS connection: OpenCode owns the agent
  loop, tool execution, permission rules (opencode.json), session
  history and provider credentials (`opencode auth login`). The
  adapter declares no credentials of its own and never sees an
  API key; which model/provider a session uses is OpenCode-side
  state chosen through ACP (session/set_model, config options).
- Permission requests OpenCode cannot decide itself arrive as
  ACP session/request_permission and are bridged to the host's
  approval cards. OpenCode's own deny rules fire before that and
  never reach the host.
- Turn completion is the plain ACP model: a turn ends when the
  session/prompt response returns. The adapter never sends a
  follow-up prompt of its own, and out-of-turn updates are
  dropped (OpenCode has no agy-style wake-up reports).
- The same core drives any other ACP agent (Gemini CLI, Copilot,
  goose, ...) when main.py is started with --agent-id/--agent-name/
  --acp-args; `AcpAgent` holds what differs from OpenCode.
- session.dispose is not implemented: the adapter drops its own
  state via session.stop + host-side cleanup, and OpenCode's own
  session store remains the user's, same as their terminal use.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import uuid

from cli_locate import inspect_cli

PROTOCOL_VERSION = '1'
ADAPTER_VERSION = '1.0.0'
DEFAULT_APPROVAL_TIMEOUT_SEC = 1800
TURN_IDLE_TIMEOUT_SEC = 300
# Questions should not park a turn for the full approval timeout:
# an unanswered elicitation is cancelled after this cap.
ELICIT_TIMEOUT_SEC = 600
ELICIT_CANCEL_CHOICE = '（質問に答えない）'
ROLES = ('research', 'edit', 'review', 'verify')
ROLE_TEXT = {
    'research': 'You are working in the RESEARCH role: investigate and report.',
    'edit': 'You are working in the EDIT role: make the requested changes inside the working directory only.',
    'review': 'You are working in the REVIEW role: review and report findings.',
    'verify': 'You are working in the VERIFY role: check facts and behaviour and report.',
}
MEMORY_TAG = 'memory-proposal'
MEMORY_RE = re.compile(r'<%s(?:\s+reason="([^"]*)")?>([\s\S]*?)</%s>' % (MEMORY_TAG, MEMORY_TAG))

IMAGE_MD_RE = re.compile(r'!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)')
LINK_MD_RE = re.compile(r'\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)')
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.webp', '.gif'}

FALLBACK_MODELS = []
# OpenCode's session-wide thought levels (the `effort` config
# option, category thought_level). 'default' is the absence of an
# explicit choice, not a level of its own.
EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']


def _local_image_path(target, base_dir):
    """Resolve a markdown target to an existing local image file,
    or None. file:// URLs are unwrapped first; remote URLs and
    data URIs are not local files."""
    t = urllib.parse.unquote(target)
    if re.match(r'(?i)^(https?:)?//', t) or t.startswith('data:'):
        return None
    if t.lower().startswith('file://'):
        t = t[7:]
        if t.lower().startswith('localhost/'):
            t = t[len('localhost'):]
        if re.match(r'^/[A-Za-z]:[/\\]', t):
            t = t[1:]
    p = Path(t)
    if not p.is_absolute():
        p = Path(base_dir or '.') / p
    if p.suffix.lower() not in IMAGE_EXTS:
        return None
    try:
        if not p.is_file():
            return None
    except OSError:
        return None
    return p


# Local image references in a reply become protocol attachments
# (spec v1.4): an existing local image file is named in
# message.completed and the host copies it into its own store.
# Remote URLs, data URIs and missing files stay as plain text.
def extract_image_attachments(text, base_dir):
    attachments = []
    seen = set()

    def attach(p):
        key = str(p)
        if key in seen:
            return True
        if len(attachments) >= 6:
            return False
        seen.add(key)
        attachments.append({'name': p.name, 'path': key})
        return True

    def take_image(match):
        p = _local_image_path(match.group(2), base_dir)
        if p is None:
            return match.group(0)
        return '' if attach(p) else match.group(0)

    def take_link(match):
        p = _local_image_path(match.group(2), base_dir)
        if p is None:
            return match.group(0)
        label = (match.group(1) or '').strip()
        if label != p.name and not label.lower().endswith(tuple(IMAGE_EXTS)):
            return match.group(0)
        return '' if attach(p) else match.group(0)

    cleaned = IMAGE_MD_RE.sub(take_image, text)
    cleaned = LINK_MD_RE.sub(take_link, cleaned)
    if attachments:
        # A line that held only a label for a converted link
        # (e.g. "ファイルリンク:") is dropped together with it.
        cleaned = re.sub(r'(?m)^[^\n:：]{0,24}[:：]\s*$', '', cleaned)
        cleaned = re.sub(r'\n{3,}', '\n\n', cleaned).strip()
    return cleaned, attachments


class AdapterError(Exception):
    def __init__(self, kind, detail, rpc_code=-32000):
        super().__init__(detail)
        self.kind = kind
        self.detail = detail
        self.rpc_code = rpc_code


def invalid(detail):
    return AdapterError('protocol_error', detail, -32602)


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


class AcpError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


# JSON-RPC error code ACP reserves for "sign in first".
AUTH_REQUIRED = -32000
# Names under which agents offer a mode that does not change files.
READ_ONLY_MODES = ('plan', 'read-only', 'readonly', 'read_only', 'ask')


class AcpAgent:
    """Which ACP agent this process drives. The defaults are OpenCode."""

    def __init__(self, agent_id='opencode', name='OpenCode', acp_args=('acp',)):
        self.id = agent_id
        self.name = name
        self.acp_args = list(acp_args)
        self.is_opencode = agent_id == 'opencode'

    def wanted_mode(self, read_only, option, initial):
        """The mode value for a permission policy, or None to leave it."""
        if self.is_opencode:
            return 'plan' if read_only else 'build'
        if not read_only:
            return initial
        for wanted in READ_ONLY_MODES:
            for o in (option or {}).get('options') or []:
                # Some agents use URIs whose fragment names the mode.
                if str(o.get('value') or '').lower().rsplit('#', 1)[-1] == wanted:
                    return o['value']
        return None


def session_options(result):
    """The model / thought_level / mode selectors of a session, by
    category. Agents that predate config options report `models` and
    `modes` instead and are set through their own methods."""
    options = {}
    for o in result.get('configOptions') or []:
        key = o.get('category') or {'effort': 'thought_level'}.get(o.get('id'), o.get('id'))
        flat = []
        for item in o.get('options') or []:
            flat.extend(item['options'] if isinstance(item.get('options'), list) else [item])
        options.setdefault(key, {**o, 'options': flat})
    models = result.get('models') or {}
    if 'model' not in options and models.get('availableModels'):
        options['model'] = {
            'id': 'model', 'setter': ('session/set_model', 'modelId'), 'currentValue': models.get('currentModelId'),
            'options': [{'value': m.get('modelId'), 'name': m.get('name')} for m in models['availableModels']]}
    modes = result.get('modes') or {}
    if 'mode' not in options and modes.get('availableModes'):
        options['mode'] = {
            'id': 'mode', 'setter': ('session/set_mode', 'modeId'), 'currentValue': modes.get('currentModeId'),
            'options': [{'value': m.get('id'), 'name': m.get('name')} for m in modes['availableModes']]}
    return options


class AcpProcess:
    """One `opencode acp` subprocess and its JSON-RPC plumbing.

    Callbacks (set by the owning session):
    - on_update(update: dict): session/update notifications.
    - on_permission(params: dict) -> dict: session/request_permission;
      must return the ACP outcome object (blocks until decided).
    """

    def __init__(self, cli, cwd, state_dir, tag, agent=None):
        self.cli = cli
        self.agent = agent or AcpAgent()
        self.capabilities = {}
        self.auth_methods = []
        self.cwd = cwd
        self.on_update = None
        self.on_permission = None
        self.on_elicitation = None
        self._next_id = 0
        self._pending = {}
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._dead = threading.Event()
        err_path = Path(state_dir) / f'acp-stderr-{tag}.log'
        self._err_file = err_path.open('a', encoding='utf-8')
        self.proc = subprocess.Popen(
            [cli, *self.agent.acp_args], cwd=cwd,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._err_file,
            text=True, encoding='utf-8', bufsize=1,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def alive(self):
        return not self._dead.is_set() and self.proc.poll() is None

    def _send(self, obj):
        line = json.dumps(obj, ensure_ascii=False)
        with self._write_lock:
            self.proc.stdin.write(line + '\n')
            self.proc.stdin.flush()

    def request(self, method, params, timeout=None):
        with self._lock:
            self._next_id += 1
            rid = self._next_id
        event = threading.Event()
        slot = {}
        self._pending[rid] = (event, slot)
        try:
            self._send({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params})
        except (BrokenPipeError, OSError) as e:
            self._pending.pop(rid, None)
            raise AcpError(f'write failed: {e}')
        # No hard timeout for long calls (session/prompt): poll for
        # process death instead so a crashed process cannot hang a turn.
        deadline = None if timeout is None else time.monotonic() + timeout
        while not event.wait(2):
            if not self.alive():
                self._pending.pop(rid, None)
                raise AcpError(f'{self.agent.name} process exited')
            if deadline is not None and time.monotonic() > deadline:
                self._pending.pop(rid, None)
                raise AcpError(f'timeout waiting for {method}')
        if 'error' in slot:
            err = slot['error'] or {}
            raise AcpError(str(err.get('message') or 'acp error'), err.get('code'))
        return slot.get('result') or {}

    def initialize(self, timeout):
        result = self.request('initialize', {
            'protocolVersion': 1,
            'clientCapabilities': {'fs': {'readTextFile': False, 'writeTextFile': False}, 'terminal': False,
                                   'elicitation': {'form': {}}},
            'clientInfo': {'name': f'aurqis2-{self.agent.id}-adapter', 'version': ADAPTER_VERSION},
        }, timeout=timeout)
        self.capabilities = result.get('agentCapabilities') or {}
        self.auth_methods = [m for m in result.get('authMethods') or [] if isinstance(m, dict) and m.get('id')]

    def open_session(self, method, params, timeout, interactive):
        """session/new or session/load. Some agents want an explicit
        `authenticate` even when their CLI is signed in; one that may
        open a browser is used only when the user is waiting for it."""
        try:
            return self.request(method, params, timeout=timeout)
        except AcpError as error:
            needs_auth = error.code == AUTH_REQUIRED or 'authenticat' in str(error).lower()
            if self.agent.is_opencode or not needs_auth:
                raise
            stored = [m for m in self.auth_methods if 'cached' in m['id']]
            login = [m for m in self.auth_methods if m.get('type') in (None, 'agent')] if interactive else []
            method_id = next((m['id'] for m in stored + login), None)
            if method_id is None:
                raise AcpError(f'authentication required: {error}', error.code)
            try:
                self.request('authenticate', {'methodId': method_id}, timeout=180)
            except AcpError as failed:
                raise AcpError(f'authentication required: {failed}', AUTH_REQUIRED)
            return self.request(method, params, timeout=timeout)

    def notify(self, method, params):
        try:
            self._send({'jsonrpc': '2.0', 'method': method, 'params': params})
        except (BrokenPipeError, OSError):
            pass

    def _read_loop(self):
        try:
            for line in self.proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if 'id' in msg and ('result' in msg or 'error' in msg):
                    entry = self._pending.get(msg['id'])
                    if entry:
                        entry[1].update(msg)
                        entry[0].set()
                elif msg.get('method') == 'session/update':
                    update = (msg.get('params') or {}).get('update') or {}
                    if self.on_update:
                        try:
                            self.on_update(update)
                        except Exception:
                            pass
                elif msg.get('method') == 'session/request_permission' and 'id' in msg:
                    outcome = {'outcome': 'cancelled'}
                    if self.on_permission:
                        try:
                            outcome = self.on_permission(msg.get('params') or {}) or outcome
                        except Exception:
                            traceback.print_exc(file=sys.stderr)
                            outcome = {'outcome': 'cancelled'}
                    try:
                        self._send({'jsonrpc': '2.0', 'id': msg['id'], 'result': {'outcome': outcome}})
                    except (BrokenPipeError, OSError):
                        pass
                elif msg.get('method') == 'elicitation/create' and 'id' in msg:
                    outcome = {'action': 'cancel'}
                    if self.on_elicitation:
                        try:
                            outcome = self.on_elicitation(msg.get('params') or {}) or outcome
                        except Exception:
                            traceback.print_exc(file=sys.stderr)
                            outcome = {'action': 'cancel'}
                    try:
                        self._send({'jsonrpc': '2.0', 'id': msg['id'], 'result': outcome})
                    except (BrokenPipeError, OSError):
                        pass
                elif 'method' in msg and 'id' in msg:
                    # Any other server->client request (fs/terminal were
                    # declared unsupported at initialize): refuse.
                    try:
                        self._send({'jsonrpc': '2.0', 'id': msg['id'],
                                    'error': {'code': -32601, 'message': 'not supported by this client'}})
                    except (BrokenPipeError, OSError):
                        pass
        except Exception:
            pass
        finally:
            self._dead.set()
            for event, _slot in list(self._pending.values()):
                event.set()

    def close(self):
        try:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
        except Exception:
            pass
        try:
            self._err_file.close()
        except Exception:
            pass


class TurnState:
    def __init__(self, turn_id):
        self.turn_id = turn_id
        self.parts = []
        self.tools = {}
        self.finished = False
        self.cancel_requested = False
        self.last_event_at = time.monotonic()
        self.stop_watch = threading.Event()
        self.lock = threading.Lock()


class OpencodeAdapter:
    def __init__(self, state_dir, cli='opencode', approval_timeout_sec=DEFAULT_APPROVAL_TIMEOUT_SEC, turn_idle_timeout_sec=None, emit=None, agent=None):
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / 'events').mkdir(exist_ok=True)
        self.cli = cli
        self.agent = agent or AcpAgent()
        self.approval_timeout_sec = approval_timeout_sec
        self.turn_idle_timeout_sec = turn_idle_timeout_sec
        self._emit_cb = emit or (lambda event: None)
        self._lock = threading.RLock()
        self.sessions = {}
        self.ops = {}
        self._models = None
        self._models_at = 0.0
        self._auth = 'unknown'
        self._stop_event = threading.Event()
        self._load_state()

    def _turn_idle_timeout(self):
        if self.turn_idle_timeout_sec is not None:
            return float(self.turn_idle_timeout_sec)
        for key in ('AURQIS2_OPENCODE_TURN_IDLE_TIMEOUT_SEC', 'AURQIS2_TURN_IDLE_TIMEOUT_SEC'):
            raw = os.environ.get(key)
            if raw is not None:
                try:
                    val = float(raw)
                    if val > 0:
                        return val
                except ValueError:
                    pass
        return float(TURN_IDLE_TIMEOUT_SEC)

    # ---------- state ----------

    def _state_path(self):
        return self.state_dir / 'state.json'

    def _load_state(self):
        try:
            data = json.loads(self._state_path().read_text(encoding='utf-8'))
        except Exception:
            return
        self.ops = data.get('ops') or {}
        for sid, rec in (data.get('sessions') or {}).items():
            # 'id' is not persisted (see save()); restore it from the
            # map key or every post-restart _spawn dies with KeyError.
            rec['id'] = sid
            rec['proc'] = None
            rec['turn'] = None
            rec['pending_approvals'] = {}
            rec['loading'] = False
            rec['config_options'] = {}
            rec['silenced'] = False
            self.sessions[sid] = rec

    def save(self):
        with self._lock:
            data = {
                'ops': self.ops,
                'sessions': {
                    sid: {k: v for k, v in rec.items()
                          if k in ('acp_id', 'cwd', 'role', 'policy', 'model', 'effort', 'seq', 'ended', 'prefix', 'initial_mode')}
                    for sid, rec in self.sessions.items()
                },
            }
            tmp = self._state_path().with_suffix('.tmp')
            tmp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
            tmp.replace(self._state_path())

    def events_path(self, session_id):
        safe = re.sub(r'[^A-Za-z0-9._-]', '_', session_id)
        return self.state_dir / 'events' / f'{safe}.jsonl'

    # ---------- events ----------

    def emit(self, session_id, event_type, turn_id=None, **fields):
        rec = self.sessions.get(session_id)
        if rec is None or rec.get('silenced'):
            return
        with self._lock:
            rec['seq'] = int(rec.get('seq') or 0) + 1
            event = {'type': event_type, 'sessionId': session_id, 'seq': rec['seq'],
                     'protocolVersion': PROTOCOL_VERSION, 'at': now(), **fields}
            if turn_id:
                event['turnId'] = turn_id
            try:
                with self.events_path(session_id).open('a', encoding='utf-8') as f:
                    f.write(json.dumps(event, ensure_ascii=False) + '\n')
            except OSError:
                pass
            self.save()
        self._emit_cb(event)

    def replay(self, params):
        session_id = params.get('sessionId')
        from_seq = int(params.get('fromSeq') or 0)
        path = self.events_path(session_id) if session_id else None
        if not path or not path.is_file():
            raise AdapterError('not_found', f'no retained events for session {session_id}')
        events = []
        first = None
        for line in path.read_text(encoding='utf-8').splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if first is None:
                first = ev.get('seq')
            if int(ev.get('seq') or 0) > from_seq:
                events.append(ev)
        if from_seq > 0 and first is not None and int(first) > from_seq + 1:
            raise AdapterError('not_found', 'retained events start after fromSeq')
        return {'protocolVersion': PROTOCOL_VERSION, 'events': events}

    # ---------- models / auth ----------

    def _models_cache_path(self):
        return self.state_dir / 'models-cache.json'

    def list_models(self):
        if self._models is not None and time.time() - self._models_at < 300:
            return self._models
        try:
            cache = json.loads(self._models_cache_path().read_text(encoding='utf-8'))
            if time.time() - float(cache.get("at") or 0) < 300 and cache.get('models'):
                self._models = cache['models']
                self._models_at = float(cache['at'])
                self._auth = cache.get('auth') or 'unknown'
                return self._models
        except Exception:
            pass
        probed = self._probe_models()
        if probed is None and self._auth != 'missing':
            # A cold first spawn can exceed even the generous probe
            # timeouts (first-run setup); one retry on a warm
            # process is cheap and usually decisive.
            probed = self._probe_models()
        if probed is not None:
            self._models, self._auth = probed, 'ok'
            self._models_at = time.time()
            try:
                self._models_cache_path().write_text(
                    json.dumps({'at': self._models_at, 'auth': self._auth, 'models': self._models},
                               ensure_ascii=False), encoding='utf-8')
            except OSError:
                pass
            return self._models
        if self._models is None:
            self._models = FALLBACK_MODELS
            self._models_at = time.time()
        return self._models

    def _probe_models(self):
        """One throwaway ACP session/new to read the live model list.
        Starts no turn, so it consumes no quota."""
        probe_cwd = self.state_dir / 'probe-cwd'
        probe_cwd.mkdir(exist_ok=True)
        proc = None
        try:
            proc = AcpProcess(self.cli, str(probe_cwd), str(self.state_dir), 'probe', self.agent)
            proc.initialize(60)
            result = proc.open_session('session/new', {'cwd': str(probe_cwd), 'mcpServers': []}, 120, interactive=False)
            models = _models_from_new(result)
            try:
                proc.request('session/close', {'sessionId': result.get('sessionId')}, timeout=10)
            except Exception:
                pass
            return models
        except FileNotFoundError:
            self._auth = 'missing'
            return None
        except Exception as e:
            if 'auth' in str(e).lower():
                self._auth = 'missing'
            return None
        finally:
            if proc is not None:
                proc.close()

    def auth_status(self):
        if self._models is None:
            self.list_models()
        name = self.agent.name
        detail = {
            'ok': f'{name} is ready.',
            'missing': f'{name} is not installed, or not signed in. Start it once in a terminal and sign in there.',
            'unknown': f'{name} has not been checked yet.',
        }.get(self._auth, '') if not self.agent.is_opencode else {
            'ok': 'opencode is usable (a provider is connected, or free models are available).',
            'missing': 'opencode is not installed, or no provider is connected (run `opencode auth login`).',
            'unknown': 'opencode sign-in state has not been probed yet.',
        }.get(self._auth, '')
        return {'kind': 'cli-login', 'status': self._auth, 'detail': detail}

    # ---------- describe ----------

    def describe(self):
        return {
            'protocolVersion': PROTOCOL_VERSION,
            'adapter': {'id': self.agent.id, 'name': self.agent.name, 'version': ADAPTER_VERSION},
            'agent': {'displayName': 'opencode' if self.agent.is_opencode else self.agent.name},
            'capabilities': {
                'canEdit': True,
                'canPlan': True,
                'canInterrupt': True,
                'canResume': True,
                'canStream': True,
                'runsLocally': True,
                'authKind': 'cli-login',
                'models': self.list_models(),
            },
            'route': 'direct',
            'auth': self.auth_status(),
            'limits': {
                'execConfinement': 'none',
                'approvalTimeoutSec': int(self.approval_timeout_sec),
                'operationRetentionSec': 86400,
            },
            'cli': inspect_cli(self.cli),
        }

    # ---------- request dispatch / idempotency ----------

    def request(self, method, params):
        handlers = {
            'describe': lambda p: self.describe(),
            'session.create': lambda p: self.idempotent(method, p, self.op_create),
            'session.send': lambda p: self.idempotent(method, p, self.op_send),
            'session.resume': lambda p: self.idempotent(method, p, self.op_resume),
            'session.interrupt': lambda p: self.idempotent(method, p, self.op_interrupt),
            'session.cancel_wait': lambda p: self.idempotent(method, p, self.op_cancel_wait),
            'session.stop': lambda p: self.idempotent(method, p, self.op_stop),
            'session.replay': lambda p: self.replay(p),
            'approval.respond': lambda p: self.idempotent(method, p, self.op_respond),
        }
        handler = handlers.get(method)
        if handler is None:
            raise AdapterError('protocol_error', f'unknown method: {method}', -32601)
        return handler(params)

    def idempotent(self, method, params, handler):
        op_id = params.get('operationId')
        if not op_id:
            return handler(params)
        key = str(op_id)
        with self._lock:
            prev = self.ops.get(key)
            if prev is not None:
                if prev.get('method') != method or prev.get('hash') != digest(
                        {k: v for k, v in params.items() if k != 'operationId'}):
                    raise invalid('operationId reused with different params')
                return prev.get('result')
        result = handler(params)
        with self._lock:
            self.ops[key] = {'method': method,
                             'hash': digest({k: v for k, v in params.items() if k != 'operationId'}),
                             'result': result}
            while len(self.ops) > 500:
                self.ops.pop(next(iter(self.ops)))
            self.save()
        return result

    # ---------- policy / options ----------

    def _validate_model(self, model, effort):
        if effort is not None and effort not in EFFORT_LEVELS:
            raise invalid(f'unknown effort: {effort}')
        if model is None:
            return
        known = {m['id'] for m in self.list_models()}
        # An empty list means the probe failed (CLI missing or not
        # connected): pass the model through and let OpenCode
        # itself reject it, instead of refusing on stale knowledge.
        if known and model not in known:
            raise invalid(f'unknown model: {model}')

    # ---------- ACP session lifecycle ----------

    def _spawn(self, rec):
        proc = AcpProcess(self.cli, rec['cwd'], str(self.state_dir), re.sub(r'[^A-Za-z0-9._-]', '_', rec['id']), self.agent)
        sid = rec['id']
        proc.on_update = lambda update: self._on_update(sid, update)
        proc.on_permission = lambda params: self._on_permission(sid, params)
        proc.on_elicitation = lambda params: self._on_elicitation(sid, params)
        try:
            proc.initialize(30 if self.agent.is_opencode else 60)
        except AcpError:
            proc.close()
            raise
        rec['proc'] = proc
        return proc

    def _apply_options(self, rec, result):
        """Apply requested model/effort/mode over ACP config options.
        Returns (applied_model, applied_effort) as OpenCode reports
        them. OpenCode v2 exposes everything as config options on
        the session/new (or session/load) result: `model` (category
        model), `effort` (category thought_level) and `mode`
        (category mode: build/plan)."""
        options = session_options(result)
        rec['config_options'] = options
        if 'initial_mode' not in rec:
            rec['initial_mode'] = (options.get('mode') or {}).get('currentValue')
        return self._sync_acp_options(rec, options)

    def _sync_acp_options(self, rec, options=None):
        proc = rec.get('proc')
        if proc is None:
            return rec.get('applied_model') or rec.get('model'), rec.get('applied_effort') or rec.get('effort')
        if options is None:
            options = rec.get('config_options') or {}
        want = {}
        if rec.get('model'):
            want['model'] = rec['model']
        if rec.get('effort'):
            want['thought_level'] = rec['effort']
        else:
            tl_opts = [o.get('value') for o in ((options.get('thought_level') or {}).get('options') or [])]
            if 'default' in tl_opts and (options.get('thought_level') or {}).get('currentValue') != 'default':
                want['thought_level'] = 'default'
        # Mode follows the permission policy deterministically:
        # read-only -> plan, edit -> build.
        read_only = (rec.get('policy') or {}).get('mode') == 'read-only'
        mode = self.agent.wanted_mode(read_only, options.get('mode'), rec.get('initial_mode'))
        if mode:
            want['mode'] = mode
        elif read_only:
            self.emit(rec['id'], 'session.activity',
                      text=f'{self.agent.name} には読み取り専用モードがありません。許可を求める操作はすべて拒否しますが、'
                           '許可を求めずに行う変更は止められません。')
        skipped = []
        for category, value in want.items():
            current = options.get(category)
            if current is None or current.get('currentValue') == value:
                continue
            offered = [o.get('value') for o in (current.get('options') or [])]
            if offered and value not in offered:
                # The session does not offer this value for the
                # selected model (e.g. an effort level the model does
                # not support). Sending it would be rejected, and the
                # rejection must not fail the whole session start:
                # keep the session default instead.
                skipped.append(f'{category}={value}')
                continue
            try:
                if current.get('setter'):
                    method, field = current['setter']
                    proc.request(method, {'sessionId': rec['acp_id'], field: value}, timeout=30)
                    current['currentValue'] = value
                    continue
                updated = proc.request('session/set_config_option', {
                    'sessionId': rec['acp_id'], 'configId': current.get('id') or category, 'value': value,
                }, timeout=30)
            except AcpError as e:
                skipped.append(f'{category}={value} ({e})')
                continue
            options.update(session_options(updated))
        rec['config_options'] = options
        if skipped:
            self.emit(rec['id'], 'session.activity',
                      text='指定された設定をこのセッションでは適用できなかったため、既定値で開始しました: '
                           + ', '.join(skipped))
        applied_model = (options.get('model') or {}).get('currentValue') or rec.get('model')
        effort = (options.get('thought_level') or {}).get('currentValue')
        applied_effort = effort if effort in EFFORT_LEVELS else None
        return applied_model, applied_effort

    def op_create(self, args):
        session_id = args.get('sessionId')
        if not session_id:
            raise invalid('sessionId is required')
        if session_id in self.sessions and not self.sessions[session_id].get('ended'):
            raise invalid(f'session already exists: {session_id}')
        cwd = args.get('cwd') or ''
        if not cwd or not Path(cwd).is_dir():
            raise AdapterError('not_found', f'cwd does not exist: {cwd}')
        role = args.get('role') or 'edit'
        if role not in ROLES:
            raise invalid(f'unknown role: {role}')
        policy = args.get('permissionPolicy') or {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'}
        if policy.get('mode') not in ('read-only', 'edit'):
            raise invalid(f"unknown permissionPolicy.mode: {policy.get('mode')}")
        model = args.get('model')
        effort = args.get('effort')
        self._validate_model(model, effort)
        rec = {
            'id': session_id, 'acp_id': None, 'cwd': cwd, 'role': role, 'policy': policy,
            'model': model, 'effort': effort, 'seq': 0, 'ended': False, 'silenced': False,
            'proc': None, 'turn': None, 'pending_approvals': {}, 'loading': False,
            'config_options': {}, 'turn_seq': 0, 'first_prefix': self._first_prefix(args),
        }
        if not self.agent.is_opencode:
            rec['prefix'] = rec['first_prefix']
        self.sessions[session_id] = rec
        try:
            proc = self._spawn(rec)
            result = proc.open_session('session/new', {'cwd': cwd, 'mcpServers': []}, 60, interactive=True)
        except FileNotFoundError:
            self.sessions.pop(session_id, None)
            raise AdapterError('not_found', f'{self.agent.name} executable not found: {self.cli}')
        except AcpError as e:
            if rec.get('proc') is not None:
                rec['proc'].close()
            self.sessions.pop(session_id, None)
            raise AdapterError(self._classify(str(e)), f'{self.agent.name} session start failed: {e}')
        rec['acp_id'] = result.get('sessionId')
        rec['applied_model'], rec['applied_effort'] = self._apply_options(rec, result)
        self.save()
        self.emit(session_id, 'session.started', model=rec['applied_model'],
                  effort=rec['applied_effort'], effortSource='applied')
        if args.get('initialPrompt'):
            self._start_turn(rec, str(args['initialPrompt']))
        return {'ok': True}

    def _first_prefix(self, args):
        parts = [
            ROLE_TEXT.get(args.get('role') or 'edit', ''),
            'When a post or transcript attributes a message to [[user]], that author is the owner (the human user operating this app).',
        ]
        memory = args.get('projectMemory')
        if isinstance(memory, dict):
            memory = memory.get('content') or memory.get('text')
        if isinstance(memory, str) and memory.strip():
            parts.append('[Project shared memory]\n' + memory.strip())
        return '\n\n'.join(p for p in parts if p)

    def _ensure_live(self, rec, resumed):
        """(Re)spawn the ACP process and (re)attach the session."""
        if rec.get('proc') is not None and rec['proc'].alive() and rec.get('acp_id'):
            return False
        if rec.get('proc') is not None:
            rec['proc'].close()
            rec['proc'] = None
        proc = self._spawn(rec)
        if rec.get('acp_id') and not self.agent.is_opencode and not proc.capabilities.get('loadSession'):
            # The agent cannot reopen a conversation: start over, and say so.
            rec['acp_id'] = None
            rec['first_prefix'] = rec.get('prefix') or ''
            self.emit(rec['id'], 'session.activity',
                      text=f'{self.agent.name} は会話の再開に対応していないため、新しい会話として続けます。')
        if rec.get('acp_id'):
            rec['loading'] = True
            try:
                result = proc.open_session('session/load', {
                    'sessionId': rec['acp_id'], 'cwd': rec['cwd'], 'mcpServers': [],
                }, 60, interactive=True)
            finally:
                rec['loading'] = False
            # A loaded session comes back with OpenCode's default
            # options: re-apply model/mode, or the session silently
            # runs with different settings than the host asked for.
            rec['applied_model'], rec['applied_effort'] = self._apply_options(rec, result)
        else:
            result = proc.open_session('session/new', {'cwd': rec['cwd'], 'mcpServers': []}, 60, interactive=True)
            rec['acp_id'] = result.get('sessionId')
            rec['applied_model'], rec['applied_effort'] = self._apply_options(rec, result)
        rec['ended'] = False
        rec['silenced'] = False
        self.save()
        self.emit(rec['id'], 'session.started', model=rec.get('applied_model') or rec.get('model'),
                  effort=rec.get('applied_effort') or rec.get('effort'),
                  effortSource='applied', resumed=True if resumed else None)
        return True

    def _live_session(self, session_id):
        rec = self.sessions.get(session_id)
        if rec is None:
            raise AdapterError('not_found', f'unknown session: {session_id}')
        return rec

    def _validate_policy_override(self, policy):
        if not isinstance(policy, dict):
            raise invalid('permissionPolicy must be an object')
        if policy.get('mode') not in ('read-only', 'edit'):
            raise invalid(f"unknown permissionPolicy.mode: {policy.get('mode')}")
        if policy.get('approval', 'on-request') not in ('never', 'on-request'):
            raise invalid(f"unknown permissionPolicy.approval: {policy.get('approval')}")
        if policy.get('exec', 'none') not in ('none', 'on-request', 'allow'):
            raise invalid(f"unknown permissionPolicy.exec: {policy.get('exec')}")

    def _validate_and_prepare_overrides(self, args, rec):
        policy = args.get('permissionPolicy')
        if policy is not None:
            self._validate_policy_override(policy)
        has_model = 'model' in args and args.get('model') is not None
        has_effort = 'effort' in args and args.get('effort') is not None
        model = args.get('model') if has_model else None
        effort = args.get('effort') if has_effort else None
        if has_model and (not isinstance(model, str) or not model.strip()):
            raise invalid('model must be a non-empty string')
        if has_effort and (not isinstance(effort, str) or not effort.strip()):
            raise invalid('effort must be a non-empty string')
        has_effort_update = has_effort
        effort_update = effort
        if has_model or has_effort:
            eff_model = model if has_model else rec.get('model')
            if has_model and not has_effort:
                self._validate_model(eff_model, None)
                prev_effort = rec.get('effort')
                if prev_effort is not None:
                    chosen = next((m for m in self.list_models() if m['id'] == eff_model), None)
                    if chosen is not None:
                        efforts = chosen.get('efforts') or []
                        if prev_effort not in efforts:
                            default_eff = chosen.get('defaultEffort')
                            effort_update = default_eff if default_eff in efforts else None
                            has_effort_update = True
            else:
                eff_effort = effort if has_effort else rec.get('effort')
                self._validate_model(eff_model, eff_effort)
        return policy, model, (has_effort_update, effort_update)

    def _apply_turn_overrides(self, rec, policy, model, effort_spec):
        has_effort_update, effort_val = effort_spec
        changed = False
        with self._lock:
            if policy is not None:
                rec['policy'] = policy
                changed = True
            if model is not None:
                rec['model'] = model
                changed = True
            if has_effort_update:
                if rec.get('effort') != effort_val:
                    changed = True
                rec['effort'] = effort_val
            if changed:
                self.save()
        return changed

    def op_send(self, args):
        rec = self._live_session(args.get('sessionId'))
        text = args.get('text')
        if text is None:
            raise invalid('text is required')
        if rec.get('turn') is not None:
            raise AdapterError('busy', 'a turn is already running for this session')
        policy, model, effort = self._validate_and_prepare_overrides(args, rec)
        changed = self._apply_turn_overrides(rec, policy, model, effort)
        spawned = self._ensure_live(rec, resumed=bool(rec.get('ended')))
        if changed and not spawned and rec.get('proc') is not None and rec.get('acp_id'):
            rec['applied_model'], rec['applied_effort'] = self._sync_acp_options(rec)
            self.save()
        self._start_turn(rec, str(text))
        return {'ok': True}

    def op_resume(self, args):
        rec = self._live_session(args.get('sessionId'))
        text = args.get('text')
        if text is None:
            raise invalid('text is required')
        if rec.get('turn') is not None:
            raise AdapterError('busy', 'a turn is already running for this session')
        policy, model, effort = self._validate_and_prepare_overrides(args, rec)
        changed = self._apply_turn_overrides(rec, policy, model, effort)
        spawned = self._ensure_live(rec, resumed=True)
        if changed and not spawned and rec.get('proc') is not None and rec.get('acp_id'):
            rec['applied_model'], rec['applied_effort'] = self._sync_acp_options(rec)
            self.save()
        self._start_turn(rec, str(text))
        return {'ok': True}

    def op_cancel_wait(self, args):
        # There are no continuation waits in this adapter, so there
        # is never a wait to cancel. Kept as a no-op so a host call
        # is answered, not errored.
        self._live_session(args.get('sessionId'))
        return {'ok': True, 'cancelled': False}

    def op_interrupt(self, args):
        rec = self._live_session(args.get('sessionId'))
        turn = rec.get('turn')
        if turn is not None and rec.get('proc') is not None:
            turn.cancel_requested = True
            rec['proc'].notify('session/cancel', {'sessionId': rec['acp_id']})
            threading.Thread(target=self._cancel_watchdog, args=(rec, turn), daemon=True).start()
        return {'ok': True}

    def _cancel_watchdog(self, rec, turn):
        # If OpenCode does not wind the prompt down after
        # session/cancel, close the turn from the adapter side so
        # the host is not stuck; a late prompt result is ignored
        # via turn.finished.
        for _ in range(30):
            if turn.finished:
                return
            time.sleep(0.5)
        self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='cancelled')

    def op_stop(self, args):
        rec = self._live_session(args.get('sessionId'))
        turn = rec.get('turn')
        proc = rec.get('proc')
        if turn is not None:
            turn.cancel_requested = True
            if proc is not None and rec.get('acp_id'):
                proc.notify('session/cancel', {'sessionId': rec['acp_id']})
            self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='stopped')
        self._settle_approvals(rec, 'session_end')
        rec['ended'] = True
        self.save()
        self.emit(rec['id'], 'session.completed')
        rec['silenced'] = True
        if proc is not None:
            rec['proc'] = None
            threading.Thread(target=proc.close, daemon=True).start()
        return {'ok': True}

    # ---------- turns ----------

    def _start_turn_watchdog(self, rec, turn):
        def watch():
            while not turn.finished and not self._stop_event.is_set():
                timeout = self._turn_idle_timeout()
                if timeout <= 0:
                    return
                if rec.get('pending_approvals'):
                    turn.last_event_at = time.monotonic()
                    remaining = timeout
                else:
                    remaining = timeout - (time.monotonic() - turn.last_event_at)
                if remaining <= 0:
                    proc = rec.get('proc')
                    if proc is not None and rec.get('acp_id'):
                        proc.notify('session/cancel', {'sessionId': rec['acp_id']})
                    self._finish_turn(rec, turn, 'failed', error_kind='timeout',
                                      detail=f'no native events for {timeout:g}s')
                    if proc is not None and rec.get('proc') is proc:
                        rec['proc'] = None
                        threading.Thread(target=proc.close, daemon=True).start()
                    return
                if turn.stop_watch.wait(min(remaining, 1.0)):
                    return

        threading.Thread(target=watch, daemon=True).start()

    def _start_turn(self, rec, text):
        rec['turn_seq'] = int(rec.get('turn_seq') or 0) + 1
        turn = TurnState(f"{rec['id']}-t{rec['turn_seq']}")
        rec['turn'] = turn
        if rec.get('first_prefix'):
            text = rec['first_prefix'] + '\n\n' + text
            rec['first_prefix'] = ''
        self._start_turn_watchdog(rec, turn)
        threading.Thread(target=self._run_turn, args=(rec, turn, text), daemon=True).start()

    def _run_turn(self, rec, turn, text):
        # Exactly one prompt per host turn. When the prompt
        # response returns, the turn ends with this segment's own
        # text -- the adapter never sends a follow-up prompt.
        proc = rec['proc']
        try:
            result = proc.request('session/prompt', {
                'sessionId': rec['acp_id'],
                'prompt': [{'type': 'text', 'text': text}],
            }, timeout=None)
        except AcpError as e:
            if turn.cancel_requested:
                self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='cancelled')
            elif not proc.alive():
                self._finish_turn(rec, turn, 'failed', error_kind='crashed', detail=f'{self.agent.name} exited: {e}')
            else:
                self._finish_turn(rec, turn, 'failed', error_kind=self._classify(str(e)), detail=str(e)[:300])
            return
        stop = result.get('stopReason') or 'end_turn'
        if stop == 'cancelled':
            self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='cancelled')
            return
        if stop in ('end_turn', 'max_tokens'):
            usage = result.get('usage') or (result.get('_meta') or {}).get('usage')
            self._finish_turn(rec, turn, 'completed', usage=usage)
            return
        self._finish_turn(rec, turn, 'failed', error_kind='unknown', detail=f'stopReason: {stop}')
        return

    def _finish_turn(self, rec, turn, status, error_kind=None, detail=None, usage=None):
        with turn.lock:
            if turn.finished:
                return
            turn.finished = True
            turn.stop_watch.set()
        if rec.get('turn') is turn:
            rec['turn'] = None
        self._settle_approvals(rec, 'session_end', turn_id=turn.turn_id)
        text = ''.join(turn.parts)
        for match in MEMORY_RE.finditer(text):
            self.emit(rec['id'], 'memory.proposed', turn_id=turn.turn_id,
                      text=match.group(2).strip(), reason=match.group(1) or None)
        text = MEMORY_RE.sub('', text).strip()
        cleaned, attachments = extract_image_attachments(text, rec['cwd'])
        if status == 'completed':
            if cleaned or attachments:
                fields = {'text': cleaned}
                if attachments:
                    fields['attachments'] = attachments
                self.emit(rec['id'], 'message.completed', turn_id=turn.turn_id, **fields)
            if usage:
                self.emit(rec['id'], 'usage', turn_id=turn.turn_id,
                          inputTokens=int(usage.get('inputTokens') or 0),
                          outputTokens=int(usage.get('outputTokens') or 0) + int(usage.get('thoughtTokens') or 0),
                          cacheReadTokens=int(usage.get('cachedReadTokens') or 0),
                          cacheCreateTokens=int(usage.get('cachedWriteTokens') or 0))
            self.emit(rec['id'], 'turn.completed', turn_id=turn.turn_id, finalText=cleaned)
        else:
            self.emit(rec['id'], 'turn.failed', turn_id=turn.turn_id,
                      errorKind=error_kind or 'unknown', detail=detail or '')

    def _on_update(self, session_id, update):
        rec = self.sessions.get(session_id)
        if rec is None or rec.get('loading'):
            return
        turn = rec.get('turn')
        if turn is None or turn.finished:
            # No wake turns: OpenCode reports inside the prompt
            # turn it was given. Anything outside a turn is dropped.
            return
        turn.last_event_at = time.monotonic()
        kind = update.get('sessionUpdate')
        if kind == 'agent_message_chunk':
            content = update.get('content') or {}
            if content.get('type') == 'text' and content.get('text'):
                turn.parts.append(content['text'])
                self.emit(session_id, 'message.delta', turn_id=turn.turn_id, text=content['text'])
        elif kind == 'tool_call':
            tool_id = update.get('toolCallId') or ''
            turn.tools[tool_id] = {
                'kind': update.get('kind') or 'other',
                'paths': [loc.get('path') for loc in (update.get('locations') or []) if loc.get('path')],
            }
            self.emit(session_id, 'tool.activity', turn_id=turn.turn_id,
                      kind=update.get('kind') or 'other',
                      summary=update.get('title') or update.get('name') or 'tool',
                      status='requested')
        elif kind == 'tool_call_update':
            tool_id = update.get('toolCallId') or ''
            info = turn.tools.get(tool_id) or {
                'kind': update.get('kind') or 'other',
                'paths': [loc.get('path') for loc in (update.get('locations') or []) if loc.get('path')],
            }
            status = update.get('status')
            if status == 'completed':
                fields = {'kind': info['kind'], 'summary': update.get('title') or 'tool', 'status': 'done'}
                if info['kind'] == 'edit' and info['paths']:
                    fields['changedFiles'] = info['paths']
                self.emit(session_id, 'tool.activity', turn_id=turn.turn_id, **fields)
            elif status == 'failed':
                self.emit(session_id, 'tool.activity', turn_id=turn.turn_id,
                          kind=info['kind'], summary=update.get('title') or 'tool',
                          status='failed_or_denied')

    # ---------- approvals (ACP session/request_permission) ----------

    def _on_permission(self, session_id, params):
        rec = self.sessions.get(session_id)
        if rec is None:
            return {'outcome': 'cancelled'}
        tool_call = params.get('toolCall') or {}
        options = params.get('options') or []

        def pick(kind_prefix, fallback_prefix=None):
            for o in options:
                if str(o.get('kind') or '').startswith(kind_prefix):
                    return o.get('optionId')
            if fallback_prefix:
                for o in options:
                    if str(o.get('kind') or '').startswith(fallback_prefix):
                        return o.get('optionId')
            return None

        # A read-only (plan-mode) session never gets host approvals:
        # the policy itself is the refusal.
        if (rec.get('policy') or {}).get('mode') == 'read-only':
            reject = pick('reject')
            return {'outcome': 'selected', 'optionId': reject} if reject else {'outcome': 'cancelled'}
        turn = rec.get('turn')
        approval_id = f"{session_id}:{tool_call.get('toolCallId') or uuid.uuid4().hex[:8]}"
        entry = {'event': threading.Event(), 'decision': None}
        rec['pending_approvals'][approval_id] = entry
        detail = ''
        try:
            detail = json.dumps(tool_call.get('rawInput') or {}, ensure_ascii=False)[:9000]
        except Exception:
            detail = ''
        self.emit(session_id, 'approval.requested', turn_id=turn.turn_id if turn else None,
                  approvalId=approval_id, kind='tool',
                  summary=tool_call.get('title') or tool_call.get('name') or 'ツール実行の承認',
                  detail=detail, choices=['allow', 'deny'])
        entry['event'].wait(self.approval_timeout_sec)
        rec['pending_approvals'].pop(approval_id, None)
        if turn is not None and not turn.finished:
            turn.last_event_at = time.monotonic()
        if entry['decision'] is None:
            self.emit(session_id, 'approval.resolved', turn_id=turn.turn_id if turn else None,
                      approvalId=approval_id, decision='deny', by='timeout')
            return {'outcome': 'cancelled'}
        if entry['decision'] == 'allow':
            allow = pick('allow_once', 'allow')
            return {'outcome': 'selected', 'optionId': allow} if allow else {'outcome': 'cancelled'}
        reject = pick('reject_once', 'reject')
        return {'outcome': 'selected', 'optionId': reject} if reject else {'outcome': 'cancelled'}


    # ---------- questions (ACP elicitation/create) ----------

    def _log_elicitation(self, params):
        try:
            line = json.dumps(params, ensure_ascii=False)[:4000]
            with (self.state_dir / 'elicitation.log').open('a', encoding='utf-8') as f:
                f.write(line + '\n')
        except Exception:
            pass

    def _on_elicitation(self, session_id, params):
        """Bridge one ACP elicitation/create (form mode) to the host's
        approval channel as a kind='question' card. Enum properties are
        asked one card each (in schema order); the picked label becomes
        the field's value. Anything unanswerable degrades to the
        field's default, and a question with no answerable field (or a
        timeout / the cancel choice) returns {'action': 'cancel'} so
        the agent proceeds without the answer -- visibly, this time.
        """
        self._log_elicitation(params)
        rec = self.sessions.get(session_id)
        if rec is None or params.get('mode') != 'form':
            return {'action': 'cancel'}
        schema = params.get('requestedSchema') or {}
        props = schema.get('properties') or {}
        message = str(params.get('message') or '')
        turn = rec.get('turn')
        turn_id = turn.turn_id if turn else None
        content = {}
        asked = 0
        for field, spec in props.items():
            if not isinstance(spec, dict):
                continue
            enum = spec.get('enum')
            if not (isinstance(enum, list) and enum and all(isinstance(v, str) for v in enum)):
                if 'default' in spec:
                    content[field] = spec['default']
                continue
            asked += 1
            approval_id = f"{session_id}:elic-{uuid.uuid4().hex[:8]}"
            entry = {'event': threading.Event(), 'decision': None}
            rec['pending_approvals'][approval_id] = entry
            summary = message if asked == 1 else ''
            if not summary:
                summary = str(spec.get('title') or spec.get('description') or field)
            detail = None
            if asked == 1 and len(props) > 1:
                detail = 'この質問には続きがあります。'
            elif spec.get('description') and spec.get('description') != summary:
                detail = str(spec['description'])
            self.emit(session_id, 'approval.requested', turn_id=turn_id,
                      approvalId=approval_id, kind='question',
                      summary=summary or '質問', detail=detail,
                      choices=[str(v) for v in enum] + [ELICIT_CANCEL_CHOICE])
            entry['event'].wait(min(self.approval_timeout_sec, ELICIT_TIMEOUT_SEC))
            rec['pending_approvals'].pop(approval_id, None)
            if turn is not None and not turn.finished:
                turn.last_event_at = time.monotonic()
            decision = entry['decision']
            if decision is None:
                self.emit(session_id, 'approval.resolved', turn_id=turn_id,
                          approvalId=approval_id, decision='cancel', by='timeout')
                return {'action': 'cancel'}
            if decision == ELICIT_CANCEL_CHOICE:
                return {'action': 'cancel'}
            content[field] = decision
        if not asked:
            self.emit(session_id, 'session.activity', turn_id=turn_id,
                      text='エージェントからの質問を表示できる形式にできなかったため、質問なしで続行します')
            return {'action': 'cancel'}
        return {'action': 'accept', 'content': content}

    def op_respond(self, args):
        approval_id = args.get('approvalId')
        decision = args.get('decision')
        for rec in self.sessions.values():
            entry = rec['pending_approvals'].get(approval_id)
            if entry is not None:
                entry['decision'] = decision
                self.emit(rec['id'], 'approval.resolved',
                          approvalId=approval_id, decision=decision, by='host')
                entry['event'].set()
                return {'ok': True}
        raise AdapterError('not_found', f'unknown or expired approval: {approval_id}')

    def _settle_approvals(self, rec, by, turn_id=None):
        for approval_id, entry in list(rec.get('pending_approvals', {}).items()):
            if entry['decision'] is None:
                entry['decision'] = 'deny'
                self.emit(rec['id'], 'approval.resolved', turn_id=turn_id,
                          approvalId=approval_id, decision='deny', by=by)
            entry['event'].set()

    # ---------- errors ----------

    @staticmethod
    def _classify(message):
        low = message.lower()
        if 'auth' in low:
            return 'auth_expired'
        if '429' in low or 'rate' in low or 'quota' in low:
            return 'rate_limited'
        if 'not found' in low or 'no such' in low:
            return 'not_found'
        if 'timeout' in low or 'timed out' in low:
            return 'timeout'
        return 'unknown'

    def shutdown(self):
        self._stop_event.set()
        for rec in self.sessions.values():
            turn = rec.get('turn')
            if turn is not None:
                turn.stop_watch.set()
            if rec.get('proc') is not None:
                rec['proc'].close()
                rec['proc'] = None


def _models_from_new(result):
    """Build the AURQIS2 models list from an ACP session/new result.
    OpenCode v2 reports everything as config options: the `model`
    option (category model) carries the model list, and the
    session-wide `effort` option (category thought_level) carries
    the levels every model accepts ('default' = no explicit
    effort, reported as defaultEffort None)."""
    options = session_options(result)
    effort_opt = options.get('thought_level') or {}
    levels = [o.get('value') for o in (effort_opt.get('options') or [])
              if o.get('value') in EFFORT_LEVELS]
    current_effort = effort_opt.get('currentValue')
    default_effort = current_effort if current_effort in levels else None
    model_opt = options.get('model') or {}
    current = model_opt.get('currentValue')
    models = []
    for o in (model_opt.get('options') or []):
        value = o.get('value')
        if not value:
            continue
        models.append({'id': value, 'label': o.get('name') or value,
                       'efforts': levels, 'defaultEffort': default_effort,
                       'isDefault': value == current})
    return models
