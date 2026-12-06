"""Explicit local execution binding. IDs select a PC; they never grant permissions."""
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess


class BindingError(ValueError):
    pass


def load_binding(filename, observed_environment_id=None):
    """Read existing configuration only; never provision or repair identities implicitly."""
    path = Path(filename).resolve(strict=True)
    raw = json.loads(path.read_text(encoding='utf-8'))
    keys = {'version', 'sourceDeviceId', 'environmentId', 'hostname', 'identityFile', 'identityValue', 'allowedRoots', 'databaseFile'}
    optional = {'hostWorktreeRegistry', 'hostWorktreeRoot'}
    if not isinstance(raw, dict) or not keys <= set(raw) or set(raw) - keys - optional or raw['version'] != 1:
        raise BindingError('Invalid device binding')
    if bool(set(raw) & optional) and not optional <= set(raw):
        raise BindingError('Worktree registry and root must be configured together')
    if not isinstance(raw['sourceDeviceId'], str) or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,120}', raw['sourceDeviceId']):
        raise BindingError('Invalid source device ID')
    for key in ('environmentId', 'hostname', 'identityFile', 'identityValue', 'databaseFile'):
        if not isinstance(raw[key], str) or not raw[key].strip():
            raise BindingError('Missing device identity field')
    if raw['hostname'].casefold() != platform.node().casefold():
        raise BindingError('Host identity mismatch; do not select another PC')
    if observed_environment_id is not None and observed_environment_id != raw['environmentId']:
        raise BindingError('Registered environment mismatch; do not select another PC')
    identity = Path(raw['identityFile'])
    if not identity.is_absolute() or identity.resolve(strict=True).read_text(encoding='utf-8').strip() != raw['identityValue']:
        raise BindingError('Local installation identity mismatch')
    roots = raw['allowedRoots']
    if not isinstance(roots, list) or not roots or any(not isinstance(r, str) or not Path(r).is_absolute() or not Path(r).is_dir() for r in roots):
        raise BindingError('Allowed roots must be existing absolute directories')
    db = Path(raw['databaseFile'])
    if not db.is_absolute() or not db.parent.is_dir():
        raise BindingError('Database parent must already exist')
    if optional <= set(raw):
        for key in optional:
            if not isinstance(raw[key], str) or not Path(raw[key]).is_absolute():
                raise BindingError('Trusted worktree paths must be absolute')
        registry, worktrees = Path(raw['hostWorktreeRegistry']), Path(raw['hostWorktreeRoot'])
        if not registry.parent.is_dir() or registry.resolve(strict=False).parent != worktrees.resolve(strict=False).parent:
            raise BindingError('Worktree registry and root must share an existing host data directory')
        if registry.exists() and not registry.is_file() or worktrees.exists() and not worktrees.is_dir():
            raise BindingError('Invalid worktree registry or root type')
    raw['_path'] = str(path)
    return raw


def _within(path, root):
    try:
        return os.path.normcase(os.path.commonpath([str(path), str(root)])) == os.path.normcase(str(root))
    except ValueError:
        return False


def _git(cwd, *args):
    # Only callers below provide fixed read-only commands. Ignore ambient Git overrides.
    executable = shutil.which('git')
    if not executable:
        raise BindingError('Git unavailable for worktree identity verification')
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith('GIT_')}
    # Keep the owner's normal global/system configuration (including existing
    # safe.directory approvals). Removing it would change the security decision.
    # Ambient GIT_* overrides are still removed; we never add a safe.directory.
    env.update(GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0')
    try:
        result = subprocess.run([executable, '--no-pager', '-C', str(cwd), '-c', 'core.fsmonitor=false', *args],
                                env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=10,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        if result.returncode:
            raise BindingError('Git worktree identity could not be verified (exit=' + str(result.returncode) + ')')
        if len(result.stdout) > 1048576:
            raise BindingError('Git worktree identity unavailable (output-limit)')
        return result.stdout.decode('utf-8', errors='strict')
    except subprocess.TimeoutExpired:
        raise BindingError('Git worktree identity unavailable (timeout)') from None
    except UnicodeError:
        raise BindingError('Git worktree identity unavailable (invalid-utf8)') from None
    except OSError as error:
        # Numeric OS codes only: never expose environment, paths or raw process output.
        code = getattr(error, 'winerror', None) or error.errno
        suffix = str(code) if isinstance(code, int) else 'unknown'
        raise BindingError('Git worktree identity unavailable (os-error=' + suffix + ')') from None


def _git_path(cwd, option):
    value = _git(cwd, 'rev-parse', option).strip()
    if not value or '\n' in value or '\r' in value:
        raise BindingError('Invalid Git identity path')
    path = Path(value)
    return (path if path.is_absolute() else cwd / path).resolve(strict=True)


def _check_host_worktree(binding, request, resolved):
    registry_name, root_name = binding.get('hostWorktreeRegistry'), binding.get('hostWorktreeRoot')
    if not registry_name or not root_name:
        raise BindingError('Request cwd is outside the configured roots')
    sid = request.get('sessionId')
    if not isinstance(sid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,160}', sid):
        raise BindingError('Invalid host worktree session ID')
    root = Path(root_name).resolve(strict=True)
    expected = (root / sid).resolve(strict=True)
    # No sibling session or arbitrary nested path may be substituted for the host-created cwd.
    if resolved != expected or expected.parent != root or expected.name != sid or not _within(resolved, root) or not resolved.is_dir():
        raise BindingError('Cwd does not match the trusted host worktree location')
    registry = Path(registry_name)
    if registry.stat().st_size > 1048576:
        raise BindingError('Worktree registry too large')
    records = json.loads(registry.read_text(encoding='utf-8-sig'))
    record = records.get(sid) if isinstance(records, dict) else None
    if not isinstance(record, dict) or any(not isinstance(record.get(k), str) for k in ('path', 'repo', 'branch')):
        raise BindingError('Host has no matching worktree record')
    if not Path(record['path']).is_absolute() or Path(record['path']).resolve(strict=True) != resolved or record['branch'] != 'aurqis2/' + sid:
        raise BindingError('Host worktree path or branch mismatch')
    repo = Path(record['repo'])
    if not repo.is_absolute() or not repo.is_dir():
        raise BindingError('Host worktree repository is missing')
    repo = repo.resolve(strict=True)
    approved_roots = [Path(p).resolve(strict=True) for p in binding['allowedRoots']]
    approved = [p for p in approved_roots if _within(repo, p)]
    if not approved:
        raise BindingError('Host worktree repo is outside approved roots')
    common = _git_path(repo, '--git-common-dir')
    repo_top = _git_path(repo, '--show-toplevel')
    if not any(_git_path(p, '--git-common-dir') == common and _git_path(p, '--show-toplevel') == repo_top for p in approved):
        raise BindingError('Host repo is not the approved Git repository')
    if _git_path(resolved, '--git-common-dir') != common or _git_path(resolved, '--show-toplevel') != resolved:
        raise BindingError('Worktree Git identity differs from the approved repository')
    branch = _git(resolved, 'symbolic-ref', '--quiet', 'HEAD').strip()
    if branch != 'refs/heads/' + record['branch']:
        raise BindingError('Worktree checked-out branch mismatch')
    listing = _git(repo, 'worktree', 'list', '--porcelain', '-z')
    matches = []
    for entry in listing.split('\0\0'):
        fields = {}
        for field in entry.split('\0'):
            key, _, value = field.partition(' ')
            if key:
                if key in fields:
                    raise BindingError('Ambiguous Git worktree record')
                fields[key] = value
        if 'worktree' in fields:
            path = Path(fields['worktree'])
            if path.is_absolute() and path.resolve(strict=False) == resolved:
                matches.append(fields)
    if len(matches) != 1 or matches[0].get('branch') != branch or 'bare' in matches[0] or 'prunable' in matches[0]:
        raise BindingError('Worktree is not registered in the approved Git repository')
    return str(resolved)


def check_request(binding, request, require_existing=True, allow_terminal_history=False):
    if request.get('sourceDeviceId') != binding['sourceDeviceId']:
        raise BindingError('Request belongs to another device')
    cwd = request.get('context', {}).get('cwd')
    if not isinstance(cwd, str) or not Path(cwd).is_absolute():
        raise BindingError('Request needs an absolute cwd')
    resolved = Path(cwd).resolve(strict=require_existing)
    if require_existing and not resolved.is_dir():
        raise BindingError('Request cwd must be an existing directory')
    for root in binding['allowedRoots']:
        try:
            if os.path.commonpath([str(resolved), str(Path(root).resolve(strict=True))]).casefold() == str(Path(root).resolve(strict=True)).casefold():
                return str(resolved)
        except ValueError:
            pass
    # Only the caller's get/list path may opt in. This returns stored metadata,
    # never authorization to access files or claim/approve/complete old work.
    if allow_terminal_history and not require_existing and request.get('status') in ('completed', 'failed', 'cancelled'):
        root_name, registry_name, sid = binding.get('hostWorktreeRoot'), binding.get('hostWorktreeRegistry'), request.get('sessionId')
        if root_name and registry_name and isinstance(sid, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,160}', sid):
            root = Path(root_name).resolve(strict=False)
            expected = (root / sid).resolve(strict=False)
            if resolved == expected and expected.parent == root and expected.name == sid:
                return str(resolved)
    try:
        return _check_host_worktree(binding, request, resolved)
    except (OSError, ValueError, TypeError) as error:
        if isinstance(error, BindingError):
            raise
        raise BindingError('Host worktree identity could not be verified') from None
