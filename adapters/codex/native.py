"""Connection to one `codex app-server` child process (newline-delimited JSON-RPC over stdio).

Handles three message shapes coming from the app-server:
  * responses to our requests            {"id", "result" | "error"}
  * notifications                        {"method", "params"}
  * server -> client requests (approvals) {"id", "method", "params"}  -> answered with respond()
"""
from __future__ import annotations

import concurrent.futures
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import threading


class NativeError(Exception):
    def __init__(self, kind, detail, code=None):
        super().__init__(detail)
        self.kind = kind
        self.detail = detail
        self.code = code


def app_server_args(cli, env):
    """Launch args for the codex app-server child. The user's plugins
    stay disabled unless the host injected AURQIS2_PLUGINS_ENABLED=1
    (the adapter-level plugin toggle in Settings; individual plugins
    are reconciled through config.toml, see sync_plugin_config);
    host MCP servers,
    hooks, host skill discovery and multi-agent stay off either way."""
    args = [cli, 'app-server', '--stdio', '-c', 'mcp_servers={}', '--disable', 'apps']
    if (env or {}).get('AURQIS2_PLUGINS_ENABLED') != '1':
        args += ['--disable', 'plugins']
    args += ['--disable', 'hooks', '--enable', 'skip_host_skill_discovery', '--disable', 'multi_agent']
    return args


def disabled_plugins(env):
    """Per-plugin disable list injected by the host (comma-joined
    "name@marketplace" ids) while the adapter plugin toggle is on."""
    raw = (env or {}).get('AURQIS2_DISABLED_PLUGINS') or ''
    return [part.strip() for part in raw.split(',') if part.strip()]


_PLUGIN_SECTION_RE = re.compile(r'(?ms)^\[plugins\."([^"]+)"\][ \t]*\n(.*?)(?=^\[|\Z)')
_ENABLED_LINE_RE = re.compile(r'(?m)^enabled[ \t]*=[ \t]*(true|false)[ \t]*$')


def _find_plugin_section(text, plugin_id):
    for m in _PLUGIN_SECTION_RE.finditer(text):
        if m.group(1) == plugin_id:
            return m
    return None


def _set_plugin_enabled(text, plugin_id, enabled):
    """Return config.toml text with [plugins."<id>"] enabled set to
    the given value, adding the section when missing."""
    line = f'enabled = {"true" if enabled else "false"}'
    m = _find_plugin_section(text, plugin_id)
    if m is None:
        sep = '' if text.endswith('\n') or not text else '\n'
        return f'{text}{sep}[plugins."{plugin_id}"]\n{line}\n'
    body = m.group(2)
    if _ENABLED_LINE_RE.search(body):
        body = _ENABLED_LINE_RE.sub(line, body, count=1)
    else:
        body = line + '\n' + body
    return text[:m.start(2)] + body + text[m.end(2):]


def sync_plugin_config(codex_home, disabled, state_file):
    """Reconcile config.toml in codex_home with AURQIS's per-plugin
    disable list. Codex resolves plugin enablement only from
    config.toml (a -c override does not change it; verified
    2026-11-24 via skills/list), so AURQIS-imposed disables are
    written there — the same place the Codex app itself writes.
    The original text of every touched section is recorded in
    state_file and restored verbatim as soon as the id leaves the
    list (the caller passes an empty list when the master toggle
    is off, which restores everything)."""
    config_path = Path(codex_home) / 'config.toml'
    records = {}
    if state_file and Path(state_file).exists():
        try:
            loaded = json.loads(Path(state_file).read_text(encoding='utf-8'))
            if isinstance(loaded, dict):
                records = loaded
        except Exception:
            records = {}
    text = config_path.read_text(encoding='utf-8') if config_path.exists() else ''
    changed = False
    wanted = set(disabled)
    for plugin_id in list(records):
        if plugin_id in wanted:
            continue
        original = records.pop(plugin_id)
        m = _find_plugin_section(text, plugin_id)
        if original is None:
            if m is not None:
                text = text[:m.start()] + text[m.end():]
        elif m is not None:
            text = text[:m.start()] + original + text[m.end():]
        else:
            sep = '' if text.endswith('\n') or not text else '\n'
            text = f'{text}{sep}{original}'
        changed = True
    for plugin_id in sorted(wanted):
        if plugin_id in records:
            continue
        m = _find_plugin_section(text, plugin_id)
        records[plugin_id] = m.group(0) if m is not None else None
        text = _set_plugin_enabled(text, plugin_id, False)
        changed = True
    if changed:
        tmp = config_path.with_suffix('.toml.tmp')
        tmp.write_text(text, encoding='utf-8')
        os.replace(tmp, config_path)
    if state_file:
        Path(state_file).write_text(json.dumps(records, ensure_ascii=False, indent=1), encoding='utf-8')
    return records


class AppServer:
    def __init__(self, cli, env, cwd, on_message, trace):
        """on_message(message) is called on a single dispatcher thread for notifications and server requests.
        A synthetic {"method": "__exit__"} is delivered when the process goes away unexpectedly."""
        self.on_message = on_message
        self.trace = trace
        self.lock = threading.Lock()
        self.pending = {}
        self.next_id = 0
        self.closing = False
        self.alive = True
        self.inbox = queue.Queue()
        flags = subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
        try:
            self.process = subprocess.Popen(
                app_server_args(cli, env),
                cwd=cwd, env=env,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding='utf-8', errors='replace', creationflags=flags,
            )
        except OSError as error:
            raise NativeError('not_found', f'codex CLI could not be started ({type(error).__name__})') from None
        self.stderr_lines = 0
        threading.Thread(target=self._read, daemon=True, name='codex-read').start()
        threading.Thread(target=self._dispatch, daemon=True, name='codex-dispatch').start()
        threading.Thread(target=self._stderr, daemon=True, name='codex-stderr').start()

    @property
    def pid(self):
        return self.process.pid

    def _stderr(self):
        # Native stderr can contain credentials or prompt text: count lines only.
        for _ in self.process.stderr:
            self.stderr_lines += 1

    def _read(self):
        try:
            for line in self.process.stdout:
                if not line.strip():
                    continue
                try:
                    message = json.loads(line)
                except ValueError:
                    self.trace({'nativeUnparsable': True})
                    continue
                if 'id' in message and 'method' not in message:
                    with self.lock:
                        future = self.pending.pop(message['id'], None)
                    if future is None:
                        continue
                    if 'error' in message:
                        err = message['error'] or {}
                        future.set_exception(NativeError('protocol_error', str(err.get('message', 'native RPC error'))[:300], err.get('code')))
                    else:
                        future.set_result(message.get('result'))
                else:
                    self.inbox.put(message)
        except Exception as error:  # stream closed / decode problem
            self.trace({'nativeReadError': type(error).__name__})
        finally:
            self.alive = False
            with self.lock:
                pending = list(self.pending.values())
                self.pending.clear()
            for future in pending:
                if not future.done():
                    future.set_exception(NativeError('crashed', 'codex app-server disconnected'))
            if not self.closing:
                self.inbox.put({'method': '__exit__', 'params': {}})
            self.inbox.put(None)

    def _dispatch(self):
        while True:
            message = self.inbox.get()
            if message is None:
                return
            try:
                self.on_message(message)
            except Exception as error:
                self.trace({'translationError': type(error).__name__})

    def _write(self, message):
        data = json.dumps(message, ensure_ascii=False) + '\n'
        with self.lock:
            if not self.alive:
                raise NativeError('crashed', 'codex app-server is not running')
            try:
                self.process.stdin.write(data)
                self.process.stdin.flush()
            except OSError:
                raise NativeError('crashed', 'codex app-server stdin closed') from None

    def call_async(self, method, params):
        """Send a JSON-RPC request immediately over stdin and return its Future without waiting."""
        with self.lock:
            self.next_id += 1
            identifier = self.next_id
            future = concurrent.futures.Future()
            self.pending[identifier] = future
        self.trace({'request': method})
        try:
            self._write({'id': identifier, 'method': method, 'params': params})
        except BaseException:
            with self.lock:
                self.pending.pop(identifier, None)
            raise
        return identifier, future

    def call(self, method, params, timeout=120):
        identifier, future = self.call_async(method, params)
        try:
            return future.result(timeout=timeout)
        except concurrent.futures.TimeoutError:
            with self.lock:
                self.pending.pop(identifier, None)
            raise NativeError('timeout', f'native {method} timed out') from None

    def fire_request(self, method, params, timeout=10):
        """Write a JSON-RPC request synchronously and clean up its pending slot in the background."""
        identifier, future = self.call_async(method, params)

        def cleanup():
            try:
                future.result(timeout=timeout)
            except BaseException:
                with self.lock:
                    self.pending.pop(identifier, None)

        threading.Thread(target=cleanup, daemon=True).start()

    def notify(self, method, params):
        self._write({'method': method, 'params': params})

    def respond(self, request_id, result=None, error=None):
        message = {'id': request_id}
        if error is not None:
            message['error'] = error
        else:
            message['result'] = result
        self._write(message)

    def kill(self):
        # On Windows `codex` on PATH is usually a launcher shim; Popen.kill() stops only the shim while the real
        # app-server (a grandchild) keeps the stdout pipe open and keeps running. Kill the whole tree instead.
        if os.name == 'nt' and self.process.poll() is None:
            try:
                subprocess.run(['taskkill', '/T', '/F', '/PID', str(self.process.pid)], capture_output=True,
                               timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
            except (OSError, subprocess.SubprocessError):
                pass
        try:
            self.process.kill()
        except OSError:
            pass

    def close(self, timeout=10):
        self.closing = True
        if self.process.poll() is None:
            try:
                self.process.stdin.close()
            except OSError:
                pass
            try:
                self.process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self.kill()
