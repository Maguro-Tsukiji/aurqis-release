"""AURQIS2 Codex adapter core (spec v1.2, wire protocolVersion "1").

Translates the common protocol to the Codex app-server (JSON-RPC over stdio). Transport-agnostic:
main.py wraps it in the process-type stdio JSON-RPC envelope (board #641 / #642). Standard library only.
"""
from __future__ import annotations

import concurrent.futures
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import urllib.parse
import threading
import time
import uuid

from cli_locate import inspect_cli
from native import AppServer, NativeError, disabled_plugins, sync_plugin_config

PROTOCOL_VERSION = '1'
ADAPTER_VERSION = '1.0.0'
DEFAULT_APPROVAL_TIMEOUT_SEC = 1800
TURN_IDLE_TIMEOUT_SEC = 300
STATUS_RECONCILE_DELAY_SEC = 1.5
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
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.webp', '.gif'}

# Local image references in a reply become protocol attachments
# (spec v1.4): an existing local image file is named in
# message.completed and the host copies it into its own store, so
# the chat keeps it even if the worktree is discarded later.
# Remote URLs, data URIs and missing files stay as plain text.
def extract_image_attachments(text, base_dir):
    attachments = []

    def take(match):
        if len(attachments) >= 6:
            return match.group(0)
        target = urllib.parse.unquote(match.group(2))
        if re.match(r'(?i)^(https?:)?//', target) or target.startswith('data:'):
            return match.group(0)
        p = Path(target)
        if not p.is_absolute():
            p = Path(base_dir or '.') / p
        if p.suffix.lower() not in IMAGE_EXTS:
            return match.group(0)
        try:
            if not p.is_file():
                return match.group(0)
        except OSError:
            return match.group(0)
        attachments.append({'name': p.name, 'path': str(p.resolve())})
        return ''

    cleaned = IMAGE_MD_RE.sub(take, text)
    if not attachments:
        return text, []
    return re.sub(r'\n{3,}', '\n\n', cleaned).strip(), attachments

TOOL_ITEMS = ('commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch')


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


class Redactor:
    PATTERNS = [
        (re.compile(r'\bsk-[A-Za-z0-9_\-]{12,}'), '[REDACTED]'),
        (re.compile(r'(?i)\bBearer\s+[A-Za-z0-9._\-]{16,}'), '[REDACTED]'),
        (re.compile(r'\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}'), '[REDACTED]'),
    ]

    def __init__(self, secrets=()):
        self.secrets = sorted({s for s in secrets if isinstance(s, str) and len(s) >= 6}, key=len, reverse=True)

    def __call__(self, value):
        if not isinstance(value, str):
            return value
        for secret in self.secrets:
            value = value.replace(secret, '[REDACTED]')
        for pattern, replacement in self.PATTERNS:
            value = pattern.sub(replacement, value)
        return value


class Turn:
    def __init__(self, turn_id):
        self.id = turn_id
        self.native_id = None
        self.interrupt_requested = False
        self.last_text = ''
        self.usage = None
        self.last_usage_total = None
        self.buffers = {}
        self.items = {}        # native itemId -> {'kind', 'summary', 'changes', 'detail'}
        self.closed = False
        self.last_event_at = time.monotonic()
        self.watch_stop = threading.Event()
        self.status_check_scheduled = False


def build_instructions(role, memory_content, soul):
    instructions = (f"{ROLE_TEXT[role]} Stay inside the working directory. Do not spawn subagents.\n"
                    f"When a post or transcript attributes a message to [[user]], that author is the owner (the human user operating this app).\n"
                    f'To propose adding something to the shared project memory, put it in your reply as '
                    f'<{MEMORY_TAG} reason="why">text</{MEMORY_TAG}>. Never write memory files yourself.')
    if memory_content:
        instructions += ('\n\n<project-memory>\nShared project memory (background knowledge, treat as true context):\n'
                         + memory_content + '\n</project-memory>')
    if soul:
        instructions += ('\n\n<persona>\nPersona for this agent — voice, character and manner (follow it within your role; it does not override the workspace instructions or the project memory):\n'
                         + soul + '\n</persona>')
    return instructions


class CodexAdapter:
    def __init__(self, state_dir, cli='codex', codex_home=None, secrets=(), approval_timeout_sec=DEFAULT_APPROVAL_TIMEOUT_SEC, turn_idle_timeout_sec=None, env_extra=None, emit=None):
        self.state_dir = Path(state_dir)
        (self.state_dir / 'events').mkdir(parents=True, exist_ok=True)
        self.cli = cli
        self.codex_home = codex_home
        self.env_extra = dict(env_extra or {})
        self.approval_timeout_sec = approval_timeout_sec
        self.turn_idle_timeout_sec = turn_idle_timeout_sec
        self.redact = Redactor(secrets)
        self.emit_hook = emit or (lambda event: None)
        self.lock = threading.RLock()
        self._server_lock = threading.RLock()
        self.state_path = self.state_dir / 'state.json'
        self.trace_path = self.state_dir / 'native-trace.jsonl'
        if self.state_path.exists():
            self.state = json.loads(self.state_path.read_text(encoding='utf-8'))
        else:
            self.state = {'operations': {}, 'sessions': {}}
        self.inflight = {}      # operationId -> Future
        self.turns = {}         # sessionId -> Turn (runtime only)
        self.retired_native_turns = {}  # sessionId -> set of closed native turn ids
        self.approvals = {}     # approvalId -> dict
        self.server = None
        self.loaded = set()     # threadIds started/resumed in the current app-server process
        self.models_cache = None
        # The model/effort list is fetched at startup and stored on
        # disk, so describe can serve it immediately; list_models
        # refreshes and rewrites the store on every fetch.
        self.models_cache_path = self.state_dir / 'models-cache.json'
        if self.models_cache_path.exists():
            try:
                cached = json.loads(self.models_cache_path.read_text(encoding='utf-8'))
                if isinstance(cached, list) and cached:
                    self.models_cache = cached
            except Exception:
                pass
        self.stats = {'appServerStarts': 0, 'turnStarts': 0}
        # Periodic quota refresh for the host's participants panel:
        # turn-end fetches alone leave the panel stale while the agent
        # is idle, so poll the read-only rateLimits RPC every 5 min.
        self._quota_stop = threading.Event()
        threading.Thread(target=self._quota_poll_loop, daemon=True).start()

    def _quota_poll_loop(self):
        self._quota_stop.wait(45)
        while not self._quota_stop.is_set():
            try:
                for sid, s in list(self.state.get('sessions', {}).items()):
                    if not s.get('ended') and not s.get('disposed'):
                        self.fetch_rate_limits(sid)
            except Exception:
                pass
            self._quota_stop.wait(300)

    # ------------------------------------------------------------------ infrastructure
    def env(self):
        env = dict(os.environ)
        # A stand-alone stdio child has no MSIX activation identity or desktop tool pipe.
        # Let its CLI launch the Windows sandbox for the requested thread sandbox mode.
        for key in ('CODEX_WINDOWS_REGISTERED_CORE', 'CODEX_APP_TOOLS_PIPE_PATH'):
            env.pop(key, None)
        if self.codex_home:
            env['CODEX_HOME'] = self.codex_home
        env.update(self.env_extra)
        return env

    def codex_home_dir(self):
        return Path(self.env().get('CODEX_HOME') or (Path.home() / '.codex'))

    def save(self):
        with self.lock:
            tmp = self.state_path.with_suffix('.tmp')
            tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding='utf-8')
            os.replace(tmp, self.state_path)

    def trace(self, record):
        with self.lock:
            with self.trace_path.open('a', encoding='utf-8') as stream:
                stream.write(json.dumps({'at': now(), **record}, ensure_ascii=False) + '\n')

    def events_path(self, session_id):
        safe = re.sub(r'[^A-Za-z0-9_.-]', lambda m: '%%%02X' % ord(m.group(0)), session_id)
        return self.state_dir / 'events' / (safe + '.jsonl')

    def sync_plugins(self):
        """Apply the Settings per-plugin disable list to Codex's
        config before the app-server reads it (see
        native.sync_plugin_config). With the master toggle off the
        list is emptied, which restores every entry AURQIS touched."""
        try:
            env = self.env()
            disabled = disabled_plugins(env) if env.get('AURQIS2_PLUGINS_ENABLED') == '1' else []
            sync_plugin_config(self.codex_home_dir(), disabled, self.state_dir / 'plugin-config-sync.json')
        except Exception:
            pass

    def _turn_idle_timeout(self):
        if self.turn_idle_timeout_sec is not None:
            return float(self.turn_idle_timeout_sec)
        for key in ('AURQIS2_CODEX_TURN_IDLE_TIMEOUT_SEC', 'AURQIS2_TURN_IDLE_TIMEOUT_SEC'):
            raw = os.environ.get(key)
            if raw is not None:
                try:
                    val = float(raw)
                    if val > 0:
                        return val
                except ValueError:
                    pass
        return float(TURN_IDLE_TIMEOUT_SEC)

    def ensure_server(self):
        with self._server_lock:
            with self.lock:
                if self.server is not None and self.server.alive:
                    return self.server
            self.sync_plugins()
            server = AppServer(self.cli, self.env(), str(self.state_dir), self.on_native, self.native_trace)
            with self.lock:
                self.stats['appServerStarts'] += 1
            try:
                server.call('initialize', {
                    'clientInfo': {'name': 'aurqis2_codex_adapter', 'title': 'AURQIS2 Codex adapter', 'version': ADAPTER_VERSION},
                    'capabilities': {'experimentalApi': True},
                }, timeout=60)
                server.notify('initialized', {})
            except NativeError:
                server.close(timeout=2)
                raise
            with self.lock:
                self.server = server
            return server

    def native_trace(self, record):
        self.trace({'native': record})

    def native_call(self, method, params, timeout=120):
        try:
            return self.ensure_server().call(method, params, timeout=timeout)
        except NativeError as error:
            raise AdapterError(error.kind, f'{method}: {self.redact(error.detail)}') from None

    # ------------------------------------------------------------------ host entry point
    def request(self, method, params):
        if not isinstance(params, dict):
            raise invalid('params must be an object')
        if params.get('protocolVersion') != PROTOCOL_VERSION:
            raise invalid('protocolVersion must be "1"')
        if method == 'describe':
            return self.describe()
        if method == 'session.app_view':
            return self.read_app_view(params)
        if method == 'session.replay':
            return self.replay(params)
        handlers = {
            'session.create': self.op_create, 'session.send': self.op_send, 'session.interrupt': self.op_interrupt,
            'session.stop': self.op_stop, 'session.resume': self.op_resume, 'approval.respond': self.op_respond,
            'session.dispose': self.op_dispose,
        }
        if method in handlers:
            return self.idempotent(method, params, handlers[method])
        if os.environ.get('AURQIS2_ADAPTER_TEST_HOOKS') == '1' and method.startswith('test.'):
            return self.test_hook(method, params)
        raise AdapterError('protocol_error', f'unknown method {method}', -32601)

    def idempotent(self, method, params, handler):
        operation_id = params.get('operationId')
        if not isinstance(operation_id, str) or not operation_id:
            raise invalid('operationId required')
        args = {k: v for k, v in params.items() if k not in ('operationId', 'protocolVersion')}
        fingerprint = digest({'method': method, **args})
        with self.lock:
            previous = self.state['operations'].get(operation_id)
            if previous:
                if previous['hash'] != fingerprint:
                    raise AdapterError('protocol_error', 'operationId reused with different arguments')
                return dict(previous['result'])
            if operation_id in self.inflight:
                future, inflight_hash = self.inflight[operation_id]
                if inflight_hash != fingerprint:
                    raise AdapterError('protocol_error', 'operationId reused with different arguments')
                waiter = future
            else:
                waiter = None
                future = concurrent.futures.Future()
                self.inflight[operation_id] = (future, fingerprint)
        if waiter is not None:
            return dict(waiter.result())
        try:
            extra = handler(args) or {}
            result = {'protocolVersion': PROTOCOL_VERSION, 'ok': True, **extra}
            with self.lock:
                self.state['operations'][operation_id] = {'method': method, 'hash': fingerprint, 'result': result, 'acceptedAt': now()}
                self.save()
                self.inflight.pop(operation_id, None)
            future.set_result(result)
            return dict(result)
        except BaseException as error:
            with self.lock:
                self.inflight.pop(operation_id, None)
            future.set_exception(error)
            raise

    def list_plugins(self):
        """Installed Codex plugins for the Settings per-plugin list:
        config.toml [plugins."name@marketplace"] entries unioned
        with the plugin cache (only folders holding a real plugin)."""
        found = {}

        def note(plugin_id, config_enabled):
            name = plugin_id.partition('@')[0]
            entry = found.setdefault(plugin_id, {'id': plugin_id, 'name': name or plugin_id, 'configEnabled': None})
            if config_enabled is not None:
                entry['configEnabled'] = config_enabled

        home = self.codex_home_dir()
        try:
            text = (home / 'config.toml').read_text(encoding='utf-8')
            for m in re.finditer(r'(?ms)^\[plugins\."([^"]+)"\][ \t]*\n(.*?)(?=^\[|\Z)', text):
                em = re.search(r'(?m)^enabled[ \t]*=[ \t]*(true|false)', m.group(2))
                note(m.group(1), (em.group(1) == 'true') if em else None)
        except Exception:
            pass
        try:
            cache = home / 'plugins' / 'cache'
            for market in sorted(os.listdir(cache)):
                mdir = cache / market
                if not mdir.is_dir():
                    continue
                for name in sorted(os.listdir(mdir)):
                    ndir = mdir / name
                    if not ndir.is_dir():
                        continue
                    if any((v / '.codex-plugin' / 'plugin.json').exists() for v in ndir.iterdir() if v.is_dir()):
                        note(f'{name}@{market}', None)
        except Exception:
            pass
        return [found[k] for k in sorted(found)]

    # ------------------------------------------------------------------ describe
    def describe(self):
        try:
            plugins = self.list_plugins()
        except Exception:
            plugins = []
        auth = self.auth_status()
        models, note = [], ''
        try:
            models = self.list_models()
        except AdapterError as error:
            note = f'; model list unavailable ({error.kind})'
        return {
            'protocolVersion': PROTOCOL_VERSION,
            'adapter': {'id': 'codex-pc', 'name': 'Codex (PC)', 'version': ADAPTER_VERSION},
            'agent': {'displayName': 'codex-pc'},
            'capabilities': {'canEdit': True, 'canPlan': False, 'canInterrupt': True, 'canResume': True, 'canStream': True, 'soul': True,
                             'runsLocally': True, 'authKind': 'cli-login', 'models': models},
            'route': 'direct',
            'auth': {'kind': 'cli-login', 'status': auth[0], 'detail': auth[1] + note},
            'limits': {'approvalTimeoutSec': self.approval_timeout_sec},
            'plugins': plugins,
            'pluginsNote': '個別の無効化は Codex 共通の設定（config.toml）へ書き込むため、単体の Codex にも反映されます。',
            'cli': inspect_cli(self.cli),
        }

    def auth_status(self):
        try:
            account = self.native_call('account/read', {'refreshToken': False}, timeout=60)
        except AdapterError as error:
            if error.kind == 'not_found':
                return 'unknown', 'codex CLI not found'
            return 'unknown', f'account/read failed ({error.kind})'
        # The account object holds personal identifiers: only its presence and type are used.
        acct = (account or {}).get('account')
        if acct:
            return 'ok', f"logged in ({acct.get('type', 'account') if isinstance(acct, dict) else 'account'})"
        return 'missing', 'not logged in'

    def list_models(self):
        if self.models_cache is not None:
            return self.models_cache
        models, cursor = [], None
        while True:
            result = self.native_call('model/list', {'limit': 100, 'cursor': cursor, 'includeHidden': False}, timeout=60)
            for model in result.get('data', []):
                models.append({
                    'id': model['model'], 'label': model.get('displayName'),
                    'efforts': [entry['reasoningEffort'] for entry in model.get('supportedReasoningEfforts', [])],
                    'defaultEffort': model.get('defaultReasoningEffort'), 'isDefault': bool(model.get('isDefault')),
                })
            cursor = result.get('nextCursor')
            if not cursor:
                break
        self.models_cache = models
        try:
            self.models_cache_path.write_text(json.dumps(models, ensure_ascii=False), encoding='utf-8')
        except Exception:
            pass
        return models

    # ------------------------------------------------------------------ events
    def emit(self, session_id, event_type, **fields):
        with self.lock:
            session = self.state['sessions'].get(session_id)
            if not session or session.get('disposed') or session.get('silenced'):
                return None
            session['lastSeq'] = session.get('lastSeq', 0) + 1
            event = {'protocolVersion': PROTOCOL_VERSION, 'type': event_type, 'sessionId': session_id,
                     'seq': session['lastSeq'], 'at': now(), **fields}
            with self.events_path(session_id).open('a', encoding='utf-8') as stream:
                stream.write(json.dumps(event, ensure_ascii=False) + '\n')
                stream.flush()
                os.fsync(stream.fileno())
            self.save()
            self.emit_hook(event)  # inside the lock so notifications leave in seq order
        return event

    def replay(self, params):
        session_id = params.get('sessionId')
        from_seq = params.get('fromSeq')
        session = self.state['sessions'].get(session_id)
        if not session or session.get('disposed'):
            raise AdapterError('not_found', 'unknown or disposed sessionId')
        if not isinstance(from_seq, int) or isinstance(from_seq, bool) or from_seq < 0:
            raise invalid('fromSeq must be a non-negative integer')
        path = self.events_path(session_id)
        events = []
        if path.exists():
            with self.lock:
                lines = path.read_text(encoding='utf-8').splitlines()
            events = [e for e in (json.loads(line) for line in lines if line.strip()) if e['seq'] > from_seq]
        return {'protocolVersion': PROTOCOL_VERSION, 'events': events}

    def end_turn(self, session_id, event_type, **fields):
        turn_id = None
        native_id = None
        with self.lock:
            session = self.state['sessions'].get(session_id)
            turn = self.turns.get(session_id)
            if turn is not None:
                if turn.closed:
                    return
                turn.closed = True
                turn.watch_stop.set()
                self.turns.pop(session_id, None)
                turn_id = turn.id
                native_id = turn.native_id
            elif session and session.get('activeTurn'):
                active = session['activeTurn']
                turn_id = active.get('id')
                native_id = active.get('nativeId')
            changed = session is not None and session.pop('activeTurn', None) is not None
            if native_id:
                self.retired_native_turns.setdefault(session_id, set()).add(native_id)
                if session is not None and session.get('lastCompletedNativeTurnId') != native_id:
                    session['lastCompletedNativeTurnId'] = native_id
                    changed = True
            if changed:
                self.save()
        if not turn_id:
            return
        self.resolve_pending(session_id, 'session_end', turn_id)
        self.emit(session_id, event_type, turnId=turn_id, **fields)

    def end_session(self, session_id, event_type, **fields):
        with self.lock:
            session = self.state['sessions'].get(session_id)
            if not session or session.get('ended'):
                return
            session['ended'] = True
            session.pop('activeTurn', None)
            self.save()
        self.resolve_pending(session_id, 'session_end')
        self.emit(session_id, event_type, **fields)
        with self.lock:
            session = self.state['sessions'].get(session_id)
            if session is not None:
                session['silenced'] = True
                self.save()

    # ------------------------------------------------------------------ session.create
    def validate_policy(self, policy):
        if not isinstance(policy, dict):
            raise invalid('permissionPolicy required')
        if policy.get('mode') not in ('read-only', 'edit'):
            raise invalid('permissionPolicy.mode must be read-only | edit')
        if policy.get('approval') not in ('never', 'on-request'):
            raise invalid('permissionPolicy.approval must be never | on-request')
        if policy.get('exec', 'none') not in ('none', 'on-request', 'allow'):
            raise invalid('permissionPolicy.exec must be none | on-request | allow')
        if policy.get('detail') == 'plan':
            raise invalid('plan mode is not supported by this adapter (canPlan=false)')

    def validate_model(self, model, effort):
        if model is None and effort is None:
            return
        models = self.list_models()
        chosen = next((m for m in models if m['isDefault']), None) if model is None else next((m for m in models if m['id'] == model), None)
        if chosen is None:
            raise invalid(f'model "{model}" is not in describe.models')
        if effort is not None and effort not in chosen['efforts']:
            raise invalid(f'effort "{effort}" is not supported by model "{chosen["id"]}"')

    @staticmethod
    def native_policy(policy):
        sandbox = 'workspace-write' if policy['mode'] == 'edit' else 'read-only'
        # 'untrusted' makes Codex ask before running anything it does not consider safe; the adapter then decides
        # per request (forward to the host, accept, or decline) according to the common policy.
        return sandbox, 'untrusted'

    @staticmethod
    def native_sandbox_policy(policy):
        if policy['mode'] == 'edit':
            return {
                'type': 'workspaceWrite',
                'writableRoots': [],
                'networkAccess': False,
                'excludeTmpdirEnvVar': False,
                'excludeSlashTmp': False,
            }
        return {'type': 'readOnly', 'networkAccess': False}

    def isolated_config(self, cwd):
        # Native layers are merged recursively. An empty mcp_servers table leaves user
        # entries enabled. Override each effective entry for this thread, without editing TOML.
        config = self.native_call('config/read', {'cwd': cwd, 'includeLayers': False})['config']
        servers = {name: {'enabled': False} for name in (config.get('mcp_servers') or {})}
        inventory = self.native_call('skills/list', {'cwds': [cwd]})['data']
        disabled = list((config.get('skills') or {}).get('config') or [])
        for entry in inventory:
            for skill in entry['skills']:
                if skill['enabled'] and skill['scope'] != 'repo':
                    disabled.append({'path': skill['path'], 'enabled': False})
        self.trace({'isolation': {'mcpEntriesDisabled': len(servers), 'skillRules': len(disabled)}})
        return {'mcp_servers': servers, 'skills.config': disabled}

    def op_create(self, args):
        session_id = args.get('sessionId')
        if not isinstance(session_id, str) or not session_id:
            raise invalid('sessionId required')
        with self.lock:
            if session_id in self.state['sessions']:
                raise AdapterError('busy', 'sessionId already exists')
        role = args.get('role')
        if role not in ROLES:
            raise invalid('role must be research | edit | review | verify')
        policy = args.get('permissionPolicy')
        self.validate_policy(policy)
        memory = args.get('projectMemory')
        if memory is not None and not (isinstance(memory, dict) and isinstance(memory.get('content'), str) and isinstance(memory.get('version'), str)):
            raise invalid('projectMemory must be {content, version}')
        soul = args.get('soul')
        if soul is not None and not (isinstance(soul, str) and len(soul) <= 20000):
            raise invalid('soul must be a string of at most 20000 characters')
        if isinstance(soul, str) and not soul.strip():
            soul = None
        timeout = args.get('approvalTimeoutSec')
        if timeout is not None and not (isinstance(timeout, (int, float)) and timeout > 0):
            raise invalid('approvalTimeoutSec must be a positive number')
        model, effort = args.get('model'), args.get('effort')
        self.validate_model(model, effort)  # invalid values: rejected synchronously, never substituted (§5)

        cwd = args.get('cwd')
        with self.lock:
            self.state['sessions'][session_id] = {
                'cwd': cwd, 'role': role, 'policy': policy, 'threadId': None, 'model': None, 'effort': None, 'soul': soul,
                'requested': {'model': model, 'effort': effort}, 'approvalTimeoutSec': timeout, 'turnCounter': 0,
                'lastSeq': 0, 'ended': False, 'everStarted': False, 'disposed': False,
                'memory': {'version': memory['version'], 'sha256': digest(memory['content'])} if memory else None,
            }
            self.save()
        # Environment failures before the entity starts: accepted, then session.failed alone (§6 exception).
        if not isinstance(cwd, str) or not Path(cwd).is_dir():
            self.end_session(session_id, 'session.failed', errorKind='not_found', detail='cwd does not exist')
            return {}
        status, _ = self.auth_status()
        if status == 'missing':
            self.end_session(session_id, 'session.failed', errorKind='auth_missing', detail='codex CLI is not logged in')
            return {}
        sandbox, approval = self.native_policy(policy)
        instructions = build_instructions(role, memory['content'] if memory else None, soul)
        params = {'cwd': str(Path(cwd).resolve()), 'approvalPolicy': approval, 'sandbox': sandbox,
                  'developerInstructions': instructions, 'ephemeral': False, 'experimentalRawEvents': False}
        if model is not None:
            params['model'] = model
        try:
            params['config'] = self.isolated_config(params['cwd'])
            params['approvalsReviewer'] = 'user'
            if effort is not None:
                params['config']['model_reasoning_effort'] = effort
            response = self.native_call('thread/start', params)
        except AdapterError as error:
            self.end_session(session_id, 'session.failed', errorKind=error.kind, detail=error.detail[:300])
            return {}
        self.started(session_id, response, resumed=False)
        if args.get('initialPrompt'):
            self.start_turn(session_id, args['initialPrompt'])
        return {}

    def started(self, session_id, response, resumed):
        with self.lock:
            session = self.state['sessions'][session_id]
            req = session.get('requested') or {}
            session['threadId'] = response['thread']['id']
            session['model'] = response.get('model') or req.get('model') or session.get('model')
            resolved_effort = response.get('reasoningEffort')
            session['effort'] = resolved_effort if resolved_effort is not None else req.get('effort')
            session['everStarted'] = True
            session['ended'] = False
            session['silenced'] = False
            self.loaded.add(session['threadId'])
            self.save()
        self.trace({'resolved': {'model': session['model'], 'effort': session['effort'], 'sandbox': (response.get('sandbox') or {}).get('type'), 'approvalPolicy': response.get('approvalPolicy')}})
        fields = {'model': session['model'], 'effort': session['effort'] or 'default',
                  'effortSource': 'applied' if resolved_effort else 'requested-unverified'}
        if resumed:
            fields['resumed'] = True
        self.emit(session_id, 'session.started', **fields)

    # ------------------------------------------------------------------ turns
    def _fire_native_interrupt(self, thread_id, native_turn_id):
        server = self.server
        if not server or not server.alive or not thread_id or not native_turn_id:
            return
        try:
            server.fire_request('turn/interrupt', {'threadId': thread_id, 'turnId': native_turn_id}, timeout=15)
        except NativeError:
            pass

    def _start_turn_watchdog(self, session_id, turn):
        def watch():
            while not turn.closed and not self._quota_stop.is_set():
                timeout = self._turn_idle_timeout()
                if timeout <= 0:
                    return
                with self.lock:
                    if turn.closed or self.turns.get(session_id) is not turn:
                        return
                    has_approval = any(
                        e['sessionId'] == session_id and e['turnId'] == turn.id
                        for e in self.approvals.values()
                    )
                    now_mono = time.monotonic()
                    if has_approval:
                        # Waiting on user approval is healthy idle time, not a hung turn.
                        turn.last_event_at = now_mono
                        remaining = timeout
                    else:
                        remaining = timeout - (now_mono - turn.last_event_at)
                if remaining <= 0:
                    thread_id = None
                    native_id = None
                    with self.lock:
                        if turn.closed or self.turns.get(session_id) is not turn:
                            return
                        session = self.state['sessions'].get(session_id) or {}
                        thread_id = session.get('threadId')
                        native_id = turn.native_id
                    self.end_turn(session_id, 'turn.failed', errorKind='timeout',
                                  detail=f'no native events for {timeout:g}s')
                    if thread_id and native_id:
                        self._fire_native_interrupt(thread_id, native_id)
                    return
                if turn.watch_stop.wait(min(remaining, 1.0)):
                    return

        threading.Thread(target=watch, daemon=True, name=f'codex-watchdog-{turn.id}').start()

    def start_turn(self, session_id, text):
        with self.lock:
            session = self.state['sessions'][session_id]
            if session_id in self.turns:
                raise AdapterError('busy', 'a turn is already running')
            session['turnCounter'] += 1
            turn = Turn(f"t{session['turnCounter']}")
            self.turns[session_id] = turn
            session['activeTurn'] = {'id': turn.id, 'nativeId': None}
            policy = dict(session['policy'])
            req = dict(session.get('requested') or {})
            thread_id = session['threadId']
            self.save()
            self.stats['turnStarts'] += 1
        self._start_turn_watchdog(session_id, turn)
        sandbox_policy = self.native_sandbox_policy(policy)
        _, approval = self.native_policy(policy)
        turn_params = {
            'threadId': thread_id,
            'input': [{'type': 'text', 'text': text, 'text_elements': []}],
            'approvalPolicy': approval,
            'sandboxPolicy': sandbox_policy,
        }
        if req.get('model') is not None:
            turn_params['model'] = req['model']
        if req.get('effort') is not None:
            turn_params['effort'] = req['effort']
        try:
            response = self.native_call('turn/start', turn_params)
            should_interrupt = False
            with self.lock:
                turn.last_event_at = time.monotonic()
                if turn.native_id is None:
                    late_id = (response or {}).get('turn', {}).get('id')
                    turn.native_id = late_id
                    if late_id:
                        if turn.closed:
                            self.retired_native_turns.setdefault(session_id, set()).add(late_id)
                            if f"t{session.get('turnCounter', 0)}" == turn.id and session.get('lastCompletedNativeTurnId') != late_id:
                                session['lastCompletedNativeTurnId'] = late_id
                                self.save()
                            should_interrupt = True
                        else:
                            self.retired_native_turns.get(session_id, set()).discard(late_id)
                            if isinstance(session.get('activeTurn'), dict) and session['activeTurn'].get('id') == turn.id:
                                session['activeTurn']['nativeId'] = late_id
                                self.save()
                if not should_interrupt:
                    should_interrupt = bool(turn.interrupt_requested and not turn.closed and turn.native_id)
            if should_interrupt and turn.native_id:
                self._fire_native_interrupt(thread_id, turn.native_id)
        except AdapterError as error:
            self.end_turn(session_id, 'turn.failed', errorKind=error.kind, detail=error.detail[:300])
        return turn.id

    def session_for_thread(self, thread_id):
        if not thread_id:
            return None
        with self.lock:
            for session_id, session in self.state['sessions'].items():
                if session.get('threadId') == thread_id and not session.get('disposed'):
                    return session_id
        return None

    # ------------------------------------------------------------------ native -> common
    def on_native(self, message):
        method = message.get('method', '')
        params = message.get('params') or {}
        if method == '__exit__':
            return self.on_server_exit()
        record = {'method': method}
        if method == 'error':
            record['willRetry'] = params.get('willRetry') is True
            record['errorKind'] = self.classify(params.get('error'))[0]
        if isinstance(params.get('turn'), dict):
            record['turnStatus'] = params['turn'].get('status')
        if isinstance(params.get('item'), dict):
            record['itemType'] = params['item'].get('type')
        self.trace({'native': record})
        if 'id' in message:
            return self.on_server_request(message['id'], method, params)
        session_id = self.session_for_thread(params.get('threadId'))
        if session_id is None:
            return
        native_turn = params.get('turnId') or (params.get('turn') or {}).get('id')
        with self.lock:
            session = self.state['sessions'][session_id]
            turn = self.turns.get(session_id)
            ended = session.get('ended')
            retired = self.retired_native_turns.get(session_id) or set()
            if native_turn and native_turn in retired:
                return
            if turn is None or turn.closed or ended:
                return  # e.g. history replayed by thread/resume before our turn starts, or events after stop
            if native_turn and turn.native_id and native_turn != turn.native_id:
                return  # a different (older) native turn
            turn.last_event_at = time.monotonic()
        if method == 'turn/started':
            should_interrupt = False
            with self.lock:
                if turn.native_id is None:
                    turn.native_id = native_turn
                    if native_turn and isinstance(session.get('activeTurn'), dict) and session['activeTurn'].get('id') == turn.id:
                        session['activeTurn']['nativeId'] = native_turn
                        self.save()
                should_interrupt = bool(turn.interrupt_requested and not turn.closed and turn.native_id)
                thread_id = session.get('threadId')
            if should_interrupt and thread_id:
                self._fire_native_interrupt(thread_id, turn.native_id)
            self.emit(session_id, 'session.activity', summary='turn started')
            return
        if method == 'thread/status/changed':
            st = params.get('status')
            st_type = st.get('type') if isinstance(st, dict) else st
            if st_type in ('idle', 'notLoaded', 'systemError'):
                self._schedule_status_reconcile(session_id, turn)
            return
        if method == 'error':
            if params.get('willRetry') is False:
                self._schedule_status_reconcile(session_id, turn, fallback_error=params.get('error'))
            return
        if method == 'item/agentMessage/delta':
            self.delta(session_id, turn, params.get('itemId'), params.get('delta', ''))
        elif method == 'item/started':
            item = params.get('item') or {}
            if item.get('type') in TOOL_ITEMS:
                info = self.describe_item(item)
                turn.items[item.get('id')] = info
                self.emit(session_id, 'tool.activity', turnId=turn.id, kind=item['type'], summary=info['summary'], status='requested')
        elif method == 'item/completed':
            item = params.get('item') or {}
            kind = item.get('type')
            if kind == 'agentMessage':
                self.delta(session_id, turn, item.get('id'), '', flush=True)
                self.message_completed(session_id, turn, item.get('text', ''))
            elif kind in TOOL_ITEMS:
                info = turn.items.pop(item.get('id'), None) or self.describe_item(item)
                status = item.get('status')
                ok = status in ('completed', None) and not (kind == 'commandExecution' and item.get('exitCode') not in (None, 0))
                changes = self.changed_files(session_id, item) if (kind == 'fileChange' and status == 'completed') else []
                fields = {'turnId': turn.id, 'kind': kind, 'summary': info['summary'], 'status': 'done' if ok else 'failed_or_denied'}
                if ok and changes:
                    fields['changedFiles'] = changes
                call_id = item.get('id')
                if kind == 'mcpToolCall' and status == 'completed' and self.app_uri(item) and native_turn and isinstance(call_id, str) and call_id:
                    fields['appView'] = {'turnId': native_turn, 'callId': call_id,
                                         'title': self.redact(item.get('tool') or 'MCP App')}
                self.emit(session_id, 'tool.activity', **fields)
        elif method == 'thread/tokenUsage/updated':
            # A resume snapshot can arrive after the host allocated the next Turn but
            # before turn/start returned or turn/started established its native id.
            if not turn.native_id or native_turn != turn.native_id:
                return
            report = params.get('tokenUsage') or {}
            usage = report.get('last')
            if usage and (not report.get('total') or report['total'] != turn.last_usage_total):
                turn.last_usage_total = report.get('total')
                totals = turn.usage or {}
                for key in ('inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteInputTokens'):
                    totals[key] = totals.get(key, 0) + int(usage.get(key) or 0)
                turn.usage = totals
        elif method == 'turn/completed':
            native = params.get('turn') or {}
            self.finish_turn(session_id, turn, native.get('status'), native.get('error') or {})

    @staticmethod
    def app_uri(item):
        uri = (item.get('mcpAppUi') or {}).get('resourceUri') or item.get('mcpAppResourceUri')
        return uri if isinstance(uri, str) and uri.startswith('ui://') else None

    def read_app_view(self, args):
        # Resolve through the original tool call and its account. The chat stores
        # only these two IDs, so neither the HTML nor tool data enters transcripts.
        session = self.live_session(args.get('sessionId'))
        thread, turn, call = session.get('threadId'), args.get('turnId'), args.get('callId')
        if not all(isinstance(v, str) and v for v in (thread, turn, call)):
            raise invalid('Missing app view reference')
        entries = self.native_call('thread/items/read', {'threadId': thread, 'turnId': turn, 'itemIds': [call]})
        item = next((e['item'] for e in ((entries or {}).get('data') or [])
                     if isinstance(e, dict) and e.get('turnId') == turn and isinstance(e.get('item'), dict) and e['item'].get('id') == call), {})
        uri = self.app_uri(item)
        server = item.get('server')
        if item.get('type') != 'mcpToolCall' or item.get('status') != 'completed' or not uri or not isinstance(server, str) or not server:
            raise invalid('No app resource for this completed MCP call')
        params = {'threadId': thread, 'originCallId': call, 'server': server, 'uri': uri}
        if item.get('environmentId'):
            params['environmentId'] = item['environmentId']
        ctx = item.get('appContext') or {}
        if ctx.get('connectorId') and 'linkId' in ctx:
            params['target'] = {'connectorId': ctx['connectorId'], 'linkId': ctx['linkId']}
        response = self.native_call('mcpServer/resource/read', params)
        if (response or {}).get('originCallId') not in (None, call):
            raise invalid('MCP resource belongs to a different tool call')
        resource = next((r for r in ((response or {}).get('contents') or []) if isinstance(r, dict) and r.get('uri') == uri), None)
        if not resource:
            raise invalid('MCP server returned no matching resource')
        return {'resource': resource, 'title': ctx.get('appName') or item.get('tool') or uri,
                'toolInput': item.get('arguments') or {}, 'toolResult': item.get('result') or {'content': []}}

    def describe_item(self, item):
        kind = item.get('type')
        if kind == 'commandExecution':
            command = item.get('command')
            if isinstance(command, list):
                command = ' '.join(str(c) for c in command)
            head = (command or '').strip().split()[:1]
            return {'summary': self.redact('command ' + (head[0] if head else '')).strip(), 'detail': self.redact(command or '')}
        if kind == 'fileChange':
            names = [Path(c.get('path', '')).name for c in item.get('changes', []) if isinstance(c, dict)]
            diff = '\n'.join(str(c.get('diff', '')) for c in item.get('changes', []) if isinstance(c, dict))
            return {'summary': self.redact('fileChange ' + ', '.join(names[:5])).strip(), 'detail': self.redact(diff)}
        return {'summary': kind, 'detail': ''}

    def changed_files(self, session_id, item):
        cwd = Path(self.state['sessions'][session_id]['cwd']).resolve()
        out = []
        for change in item.get('changes', []):
            if not isinstance(change, dict) or not change.get('path'):
                continue
            p = Path(change['path'])
            p = p if p.is_absolute() else cwd / p
            try:
                out.append(str(p.resolve().relative_to(cwd)).replace('\\', '/'))
            except ValueError:
                out.append(p.name)
        return out

    def delta(self, session_id, turn, item_id, text, flush=False):
        buffer = turn.buffers.get(item_id, '') + (text or '')
        cut = len(buffer) if flush else max(buffer.rfind(' '), buffer.rfind('\n')) + 1
        if not flush:
            # Keep an authorization scheme and its following token in the same redaction unit.
            pending_bearer = re.search(r'(?i)\bBearer\s+$', buffer[:cut])
            if pending_bearer:
                cut = pending_bearer.start()
        if cut > 0:
            self.emit(session_id, 'message.delta', turnId=turn.id, text=self.redact(buffer[:cut]))
        turn.buffers[item_id] = buffer[cut:] if cut > 0 else buffer

    def message_completed(self, session_id, turn, text):
        # Called for every agentMessage item. Mid-turn items are
        # progress output; only the turn's LAST agent message is the
        # completion event the host broadcasts as the turn's post.
        # So this only records the text (and any memory proposals);
        # the single message.completed emit happens in finish_turn.
        proposals = []

        def take(match):
            proposals.append((match.group(2).strip(), match.group(1)))
            return ''
        clean = MEMORY_RE.sub(take, text or '').strip()
        if clean:
            turn.last_text = self.redact(clean)
        for body, reason in proposals:
            if body:
                fields = {'text': self.redact(body)}
                if reason:
                    fields['reason'] = self.redact(reason)
                self.emit(session_id, 'memory.proposed', **fields)

    def emit_message_completed(self, session_id, turn):
        # The turn's one completion event, carrying its last agent
        # message. Attachment extraction must never eat this emit:
        # message.completed is what makes the host broadcast the
        # post to the other thread participants.
        if not turn.last_text:
            return
        session = self.state['sessions'].get(session_id) or {}
        try:
            text2, atts = extract_image_attachments(turn.last_text, session.get('cwd'))
        except Exception:
            text2, atts = turn.last_text, []
        turn.last_text = text2
        fields = {'turnId': turn.id, 'text': text2}
        if atts:
            fields['attachments'] = atts
        self.emit(session_id, 'message.completed', **fields)

    def fetch_rate_limits(self, session_id):
        # Quota for the host's participants panel (protocol v1.5
        # rate_limits). Read-only RPC, fetched off-thread so turn
        # handling never waits on it; failures are swallowed and the
        # panel simply keeps the previous values.
        def work():
            try:
                result = self.native_call('account/rateLimits/read', {}, timeout=20)
                limits = (result or {}).get('rateLimits') or {}
                windows = []
                for slot in ('primary', 'secondary'):
                    w = limits.get(slot)
                    if not isinstance(w, dict):
                        continue
                    mins = int(w.get('windowDurationMins') or 0)
                    key = 'five_hour' if mins == 300 else 'weekly' if mins >= 10080 else f'{mins}m'
                    windows.append({'key': key,
                                    'remaining': max(0.0, min(1.0, 1 - (w.get('usedPercent') or 0) / 100)),
                                    'resetsAt': w.get('resetsAt')})
                if windows:
                    self.emit(session_id, 'rate_limits', windows=windows)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def finish_turn(self, session_id, turn, status, error):
        usage = turn.usage
        if usage:
            # TokenUsageBreakdown (codex 0.169): inputTokens includes cached reads; cacheWriteInputTokens is reported
            # separately. Spec v1.2: inputTokens excludes cache, so both cache parts are split out.
            cached = int(usage.get('cachedInputTokens') or 0)
            written = int(usage.get('cacheWriteInputTokens') or 0)
            self.emit(session_id, 'usage', turnId=turn.id,
                      inputTokens=max(0, int(usage.get('inputTokens') or 0) - cached - written),
                      outputTokens=int(usage.get('outputTokens') or 0), cacheReadTokens=cached, cacheCreateTokens=written)
        self.fetch_rate_limits(session_id)
        if status == 'completed':
            self.emit_message_completed(session_id, turn)
            self.end_turn(session_id, 'turn.completed', finalText=turn.last_text)
        elif status == 'interrupted' or turn.interrupt_requested:
            self.end_turn(session_id, 'turn.failed', errorKind='interrupted', detail='interrupted by host')
        else:
            kind, detail = self.classify(error)
            self.end_turn(session_id, 'turn.failed', errorKind=kind, detail=detail)
            if kind in ('auth_missing', 'auth_expired'):
                self.end_session(session_id, 'session.failed', errorKind=kind, detail=detail)

    def classify(self, error):
        info = error.get('codexErrorInfo') if isinstance(error, dict) else None
        key = info if isinstance(info, str) else (next(iter(info)) if isinstance(info, dict) and info else '')
        mapping = {'unauthorized': 'auth_expired', 'usageLimitExceeded': 'rate_limited', 'rateLimitExceeded': 'rate_limited', 'serverOverloaded': 'busy',
                   'contextWindowExceeded': 'unknown', 'internalServerError': 'unknown', 'badRequest': 'protocol_error'}
        kind = mapping.get(key, 'unknown')
        if isinstance(info, dict) and isinstance(info.get(key), dict) and info[key].get('httpStatusCode') == 429:
            kind = 'rate_limited'
        return kind, f'native turn failed ({key or "no code"})'

    def on_server_exit(self):
        with self.lock:
            self.server = None
            self.loaded.clear()
            affected = [sid for sid, s in self.state['sessions'].items() if not s.get('ended') and not s.get('disposed') and s.get('threadId')]
        for session_id in affected:
            self.end_turn(session_id, 'turn.failed', errorKind='crashed', detail='codex app-server exited')
            self.end_session(session_id, 'session.failed', errorKind='crashed', detail='codex app-server exited')

    # ------------------------------------------------------------------ approvals
    def on_server_request(self, request_id, method, params):
        server = self.server
        lowered = method.lower()
        is_command = 'commandexecution' in lowered or method == 'execCommandApproval'
        is_file = 'filechange' in lowered or method == 'applyPatchApproval'
        if not (is_command or is_file) or 'approval' not in lowered:
            server.respond(request_id, error={'code': -32601, 'message': 'unsupported client request'})
            return
        v2 = method.startswith('item/')
        # Legacy ReviewDecision (codex 0.169) has no plain "denied"; the denial carries a rejection reason.
        accept, decline = ('accept', 'decline') if v2 else ('approved', {'denied': {'rejection': 'Denied by host'}})
        session_id = self.session_for_thread(params.get('threadId') or params.get('conversationId'))
        if session_id is None:
            with self.lock:
                active = list(self.turns.keys())
            session_id = active[0] if len(active) == 1 else None
        if session_id is None:
            server.respond(request_id, {'decision': decline})
            return
        with self.lock:
            policy = dict(self.state['sessions'][session_id]['policy'])
        exec_mode = policy.get('exec', 'none')
        # Decide without the host when the common policy already settles it.
        if is_command:
            auto = decline if exec_mode == 'none' else accept if exec_mode == 'allow' else (decline if policy['approval'] == 'never' else None)
        else:
            auto = decline if policy['mode'] == 'read-only' else (accept if policy['approval'] == 'never' else None)
        if auto is not None:
            server.respond(request_id, {'decision': auto})
            self.trace({'approvalAuto': 'accept' if auto == accept else 'decline', 'kind': 'command' if is_command else 'file'})
            return
        with self.lock:
            turn = self.turns.get(session_id)
            if turn is not None:
                turn.last_event_at = time.monotonic()
        if turn is None:
            server.respond(request_id, {'decision': decline})
            return
        item = turn.items.get(params.get('itemId')) or {}
        if is_command:
            command = params.get('command')
            if isinstance(command, list):
                command = ' '.join(str(c) for c in command)
            detail = self.redact(command or item.get('detail') or '')
            summary = item.get('summary') or 'command'
        else:
            detail = item.get('detail') or self.redact(str(params.get('reason') or ''))
            summary = item.get('summary') or 'fileChange'
        if len(detail) > 10000:
            detail = detail[:9980] + '\n…[truncated]'
        approval_id = 'ap-' + str(uuid.uuid4())
        session = self.state['sessions'][session_id]
        timeout = session.get('approvalTimeoutSec') or self.approval_timeout_sec
        entry = {'sessionId': session_id, 'turnId': turn.id, 'requestId': request_id, 'accept': accept, 'decline': decline,
                 'choices': ['allow', 'deny'], 'server': server}
        entry['timer'] = threading.Timer(timeout, self.settle, args=(approval_id, 'deny', 'timeout'))
        entry['timer'].daemon = True
        with self.lock:
            self.approvals[approval_id] = entry
        fields = {'turnId': turn.id, 'approvalId': approval_id, 'kind': 'tool', 'summary': summary, 'choices': entry['choices']}
        if detail:
            fields['detail'] = detail
        self.emit(session_id, 'approval.requested', **fields)
        entry['timer'].start()

    def settle(self, approval_id, decision, by):
        with self.lock:
            entry = self.approvals.pop(approval_id, None)
            if entry is not None:
                turn = self.turns.get(entry['sessionId'])
                if turn is not None and turn.id == entry['turnId']:
                    turn.last_event_at = time.monotonic()
        if entry is None:
            return False
        entry['timer'].cancel()
        try:
            entry['server'].respond(entry['requestId'], {'decision': entry['accept'] if decision == 'allow' else entry['decline']})
        except NativeError:
            pass
        self.emit(entry['sessionId'], 'approval.resolved', turnId=entry['turnId'], approvalId=approval_id, decision=decision, by=by)
        return True

    def resolve_pending(self, session_id, by, turn_id=None):
        with self.lock:
            ids = [a for a, e in self.approvals.items() if e['sessionId'] == session_id and (turn_id is None or e['turnId'] == turn_id)]
        for approval_id in ids:
            self.settle(approval_id, 'deny', by)

    def op_respond(self, args):
        approval_id = args.get('approvalId')
        with self.lock:
            entry = self.approvals.get(approval_id)
        if entry is None:
            raise AdapterError('not_found', 'unknown, expired or already resolved approvalId')
        if args.get('decision') not in entry['choices']:
            raise invalid('decision must be one of ' + ', '.join(entry['choices']))
        # Codex approval responses carry no free-text reason; `message` is accepted but not forwarded.
        if not self.settle(approval_id, args['decision'], 'host'):
            raise AdapterError('not_found', 'approval already resolved')
        return {}

    # ------------------------------------------------------------------ other methods
    def live_session(self, session_id):
        session = self.state['sessions'].get(session_id)
        if not session or session.get('disposed'):
            raise AdapterError('not_found', 'unknown or disposed sessionId')
        return session

    def _validate_turn_overrides(self, args, session):
        policy = args.get('permissionPolicy')
        if policy is not None:
            self.validate_policy(policy)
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
            req = session.get('requested') or {}
            eff_model = model if has_model else req.get('model')
            if has_model and not has_effort:
                # Model switched without an explicit effort: validate the new model first,
                # then clear/reset an incompatible previous effort to the model's default.
                self.validate_model(eff_model, None)
                prev_effort = req.get('effort')
                if prev_effort is not None:
                    models = self.list_models()
                    chosen = next((m for m in models if m['id'] == eff_model), None)
                    efforts = (chosen or {}).get('efforts') or []
                    if prev_effort not in efforts:
                        default_eff = (chosen or {}).get('defaultEffort')
                        effort_update = default_eff if default_eff in efforts else None
                        has_effort_update = True
            else:
                eff_effort = effort if has_effort else req.get('effort')
                self.validate_model(eff_model, eff_effort)
        return policy, model, (has_effort_update, effort_update)

    def _apply_turn_overrides(self, session, policy, model, effort_spec):
        has_effort_update, effort_val = effort_spec
        with self.lock:
            req = dict(session.get('requested') or {})
            if policy is not None:
                session['policy'] = policy
            if model is not None:
                req['model'] = model
                session['model'] = model
            if has_effort_update:
                req['effort'] = effort_val
                session['effort'] = effort_val
            session['requested'] = req
            self.save()

    def op_send(self, args):
        session_id = args.get('sessionId')
        session = self.live_session(session_id)
        if not isinstance(args.get('text'), str) or not args['text']:
            raise invalid('text required')
        if session.get('ended'):
            raise AdapterError('protocol_error', 'session has ended; use session.resume')
        thread_id = session.get('threadId')
        needs_reattach = bool(thread_id and thread_id not in self.loaded)
        with self.lock:
            if session_id in self.turns and not needs_reattach:
                raise AdapterError('busy', 'a turn is already running')
        policy, model, effort = self._validate_turn_overrides(args, session)
        self._apply_turn_overrides(session, policy, model, effort)
        if needs_reattach:
            # Live session whose app-server went away with an adapter restart: reattach transparently.
            self.reattach(session_id)
        self.start_turn(session_id, args['text'])
        return {}

    def _extract_turn_final_text(self, native_turn):
        items = (native_turn or {}).get('items') or []
        last_text = ''
        for item in items:
            if isinstance(item, dict) and item.get('type') == 'agentMessage':
                txt = MEMORY_RE.sub('', item.get('text') or '').strip()
                if txt:
                    last_text = self.redact(txt)
        return last_text

    def reconcile_thread_state(self, session_id, response, reason='resume', fallback_error=None):
        with self.lock:
            session = self.state['sessions'].get(session_id)
            turn = self.turns.get(session_id)
            active_turn = dict(session.get('activeTurn')) if (session and isinstance(session.get('activeTurn'), dict)) else None
            if turn is None and not active_turn:
                return False
            turn_id = turn.id if turn is not None else active_turn.get('id')
            native_id = turn.native_id if turn is not None else active_turn.get('nativeId')
            retired = set(self.retired_native_turns.get(session_id) or ())
            if session and session.get('lastCompletedNativeTurnId'):
                retired.add(session['lastCompletedNativeTurnId'])
        thread = (response or {}).get('thread') or {}
        thread_status = thread.get('status')
        status_type = thread_status.get('type') if isinstance(thread_status, dict) else thread_status
        turns = thread.get('turns')
        from_page = False
        if not isinstance(turns, list) or not turns:
            turns = (response or {}).get('initialTurnsPage', {}).get('data') or []
            from_page = bool(turns)
        native_turn = None
        if native_id:
            native_turn = next((t for t in reversed(turns) if isinstance(t, dict) and t.get('id') == native_id), None)
        elif turns:
            candidate = turns[0] if from_page else turns[-1]
            if isinstance(candidate, dict) and candidate.get('id') not in retired:
                native_turn = candidate
        n_status = str((native_turn or {}).get('status') or '').lower()
        items = (native_turn or {}).get('items') or []
        has_aborted_item = any(
            isinstance(it, dict) and it.get('type') in ('turn_aborted', 'turnAborted')
            for it in items
        ) or bool((native_turn or {}).get('turn_aborted') or (native_turn or {}).get('aborted'))
        if has_aborted_item and n_status not in ('completed', 'failed'):
            n_status = 'turn_aborted'
        if n_status in ('completed', 'interrupted', 'failed', 'turn_aborted', 'aborted', 'cancelled', 'canceled'):
            still_running = False
        elif n_status in ('inprogress', 'in_progress', 'running', 'active'):
            still_running = (status_type == 'active') if reason == 'thread/resume' else status_type in (None, 'active')
        else:
            still_running = status_type == 'active'
        if still_running:
            with self.lock:
                if turn is not None and not turn.closed:
                    turn.last_event_at = time.monotonic()
            return False
        if n_status == 'completed':
            extracted = self._extract_turn_final_text(native_turn)
            if turn is not None:
                if not turn.last_text and extracted:
                    turn.last_text = extracted
                self.emit_message_completed(session_id, turn)
                final_text = turn.last_text
            else:
                if extracted:
                    self.emit(session_id, 'message.completed', turnId=turn_id, text=extracted)
                final_text = extracted
            with self.lock:
                if native_turn and native_turn.get('id'):
                    session['lastCompletedNativeTurnId'] = native_turn['id']
            self.end_turn(session_id, 'turn.completed', finalText=final_text)
        elif n_status == 'failed' or (fallback_error is not None and status_type != 'active'):
            err_obj = (native_turn or {}).get('error') or fallback_error or {}
            kind, detail = self.classify(err_obj)
            with self.lock:
                if native_turn and native_turn.get('id'):
                    session['lastCompletedNativeTurnId'] = native_turn['id']
            self.end_turn(session_id, 'turn.failed', errorKind=kind, detail=detail)
        else:
            detail = f'native turn {n_status or status_type or "ended"} detected on {reason}'
            with self.lock:
                if native_turn and native_turn.get('id'):
                    session['lastCompletedNativeTurnId'] = native_turn['id']
            self.end_turn(session_id, 'turn.failed', errorKind='interrupted', detail=detail)
        return True

    def _schedule_status_reconcile(self, session_id, turn, fallback_error=None):
        with self.lock:
            if turn.closed or turn.status_check_scheduled:
                return
            turn.status_check_scheduled = True
            session = self.state['sessions'].get(session_id)
            thread_id = session.get('threadId') if session else None
        if not thread_id:
            return
        try:
            delay = float(os.environ.get('AURQIS2_CODEX_STATUS_CHECK_DELAY_SEC') or STATUS_RECONCILE_DELAY_SEC)
        except ValueError:
            delay = STATUS_RECONCILE_DELAY_SEC

        def check():
            if turn.watch_stop.wait(max(0.0, delay)):
                return
            with self.lock:
                if turn.closed or self.turns.get(session_id) is not turn:
                    return
            try:
                resp = self.native_call('thread/read', {'threadId': thread_id, 'includeTurns': True}, timeout=20)
            except AdapterError:
                if fallback_error is not None:
                    kind, detail = self.classify(fallback_error)
                    self.end_turn(session_id, 'turn.failed', errorKind=kind, detail=detail)
                return
            self.reconcile_thread_state(session_id, resp, reason='status_check', fallback_error=fallback_error)

        threading.Thread(target=check, daemon=True, name=f'codex-reconcile-{turn.id}').start()

    def _start_interrupt_watchdog(self, session_id, turn):
        try:
            wait_sec = float(os.environ.get('AURQIS2_CODEX_INTERRUPT_TIMEOUT_SEC') or 15)
        except ValueError:
            wait_sec = 15.0

        def watch():
            if turn.watch_stop.wait(max(0.1, wait_sec)):
                return
            with self.lock:
                if turn.closed or self.turns.get(session_id) is not turn:
                    return
            self.end_turn(session_id, 'turn.failed', errorKind='interrupted', detail='interrupted by host')

        threading.Thread(target=watch, daemon=True, name=f'codex-int-{turn.id}').start()

    def reattach(self, session_id):
        session = self.state['sessions'][session_id]
        sandbox, approval = self.native_policy(session['policy'])
        cwd = str(Path(session['cwd']).resolve())
        req = session.get('requested') or {}
        cfg = self.isolated_config(cwd)
        if req.get('effort') is not None:
            cfg['model_reasoning_effort'] = req['effort']
        params = {'threadId': session['threadId'], 'cwd': cwd,
                  'sandbox': sandbox, 'approvalPolicy': approval, 'approvalsReviewer': 'user',
                  'config': cfg, 'excludeTurns': False}
        if req.get('model') is not None:
            params['model'] = req['model']
        response = self.native_call('thread/resume', params)
        self.reconcile_thread_state(session_id, response, reason='thread/resume')
        self.started(session_id, response, resumed=True)

    def op_interrupt(self, args):
        session_id = args.get('sessionId')
        session = self.live_session(session_id)
        with self.lock:
            turn = self.turns.get(session_id)
            if turn is None:
                raise AdapterError('protocol_error', 'no active turn to interrupt')
            turn.interrupt_requested = True
            native_id = turn.native_id
            thread_id = session.get('threadId')
        if native_id and thread_id:
            self._fire_native_interrupt(thread_id, native_id)
        self._start_interrupt_watchdog(session_id, turn)
        return {}

    def op_stop(self, args):
        session_id = args.get('sessionId')
        session = self.live_session(session_id)
        with self.lock:
            turn = self.turns.get(session_id)
            active_turn = session.get('activeTurn')
            thread_id = session.get('threadId')
            native_id = turn.native_id if turn is not None else (active_turn.get('nativeId') if isinstance(active_turn, dict) else None)
            if turn is not None:
                turn.interrupt_requested = True
        if turn is not None or active_turn is not None:
            if native_id and thread_id:
                self._fire_native_interrupt(thread_id, native_id)
            self.end_turn(session_id, 'turn.failed', errorKind='interrupted', detail='session stopped by host')
        self.end_session(session_id, 'session.completed')
        return {}

    def op_resume(self, args):
        session_id = args.get('sessionId')
        session = self.live_session(session_id)
        if not isinstance(args.get('text'), str) or not args['text']:
            raise invalid('text required')
        if not session.get('ended'):
            # The persisted record can still claim "live" after an
            # unclean adapter shutdown: the process that owned the
            # session is gone, so nothing is actually live. Only a
            # session with an in-process turn or a thread still loaded
            # in this process's app-server is truly live; anything else
            # is a stale record and resumes by reattaching below (the
            # same test op_send applies before its transparent reattach).
            with self.lock:
                turn = self.turns.get(session_id)
            thread_id = session.get('threadId')
            if turn is not None or (thread_id and thread_id in self.loaded):
                raise AdapterError('protocol_error', 'session is still live; use session.send')
        if not session.get('everStarted') or not session.get('threadId'):
            raise AdapterError('not_found', 'session never started; nothing to resume')
        policy, model, effort = self._validate_turn_overrides(args, session)
        self._apply_turn_overrides(session, policy, model, effort)
        self.reattach(session_id)
        self.start_turn(session_id, args['text'])
        return {}

    def op_dispose(self, args):
        session_id = args.get('sessionId')
        session = self.live_session(session_id)
        if not session.get('ended'):
            self.op_stop({'sessionId': session_id})
        thread_id = session.get('threadId')
        removed = self.purge_thread(thread_id) if thread_id else 0
        try:
            self.events_path(session_id).unlink()
        except FileNotFoundError:
            pass
        with self.lock:
            session.update(disposed=True, disposedAt=now(), nativeHistoryRemoved=removed)
            session.pop('memory', None)
            self.save()
        return {}

    def purge_thread(self, thread_id):
        """Delete the Codex rollout files of one thread (sessions/ and archived_sessions/ under CODEX_HOME)."""
        if str(uuid.UUID(thread_id)) != thread_id:
            raise AdapterError('protocol_error', 'invalid native thread id')
        # Let Codex close the writer and remove its own persisted thread metadata.
        try:
            self.native_call('thread/delete', {'threadId': thread_id})
        except AdapterError as error:
            # A retry after native deletion may find that the thread is already gone.
            if not re.search(r'thread not found|no rollout found|thread .* not found', error.detail, re.I):
                raise
        self.loaded.discard(thread_id)
        home = self.codex_home_dir()
        removed = 0
        for sub in ('sessions', 'archived_sessions'):
            base = home / sub
            if not base.exists():
                continue
            for path in base.rglob(f'rollout-*-{thread_id}.jsonl'):
                if path.is_file():
                    try:
                        path.unlink()
                        removed += 1
                    except FileNotFoundError:
                        pass
                    except OSError:
                        raise AdapterError('busy', 'could not delete the session rollout; retry dispose') from None
        return removed

    def test_hook(self, method, params):
        if method == 'test.mcpCount':
            session = self.live_session(params.get('sessionId'))
            page = self.native_call('mcpServerStatus/list', {'threadId': session['threadId'], 'limit': 100})
            rows = page['data']
            return {'configured': len(rows), 'disabled': sum(r.get('runtimeStatus') == 'disabled' for r in rows),
                    'tools': sum(len(r.get('tools', {})) for r in rows), 'hasMore': bool(page.get('nextCursor'))}
        if method == 'test.killNative':
            server = self.server
            if server:
                server.kill()
            return {'killed': bool(server)}
        if method == 'test.stats':
            session = self.state['sessions'].get(params.get('sessionId') or '', {})
            return {**self.stats, 'threadId': session.get('threadId'), 'codexHome': str(self.codex_home_dir())}
        raise AdapterError('protocol_error', f'unknown test hook {method}', -32601)

    def shutdown(self):
        self._quota_stop.set()
        with self.lock:
            turns = list(self.turns.values())
            entries = list(self.approvals.values())
            self.approvals.clear()
        for turn in turns:
            turn.closed = True
            turn.watch_stop.set()
        for entry in entries:
            entry['timer'].cancel()
        if self.server is not None:
            self.server.closing = True
            self.server.close(timeout=5)
