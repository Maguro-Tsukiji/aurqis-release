import sys
from pathlib import Path

_here = Path(__file__).resolve().parent
sys.path.insert(0, str(_here))
sys.path.insert(0, str(_here.parent))

from native import app_server_args, disabled_plugins, sync_plugin_config

LEGACY = ['codex', 'app-server', '--stdio', '-c', 'mcp_servers={}',
          '--disable', 'apps', '--disable', 'plugins', '--disable', 'hooks',
          '--enable', 'skip_host_skill_discovery', '--disable', 'multi_agent']


def main():
    off = app_server_args('codex', {})
    assert off == LEGACY, off
    none_env = app_server_args('codex', None)
    assert none_env == LEGACY, none_env
    other = app_server_args('codex', {'AURQIS2_PLUGINS_ENABLED': '0'})
    assert other == LEGACY, other
    on = app_server_args('codex', {'AURQIS2_PLUGINS_ENABLED': '1'})
    assert 'plugins' not in on, on
    stripped = list(LEGACY)
    i = stripped.index('plugins')
    del stripped[i - 1:i + 1]
    assert on == stripped, on
    print('PASS test_plugins (app_server_args toggle)')

    # Per-plugin disable list parsing.
    assert disabled_plugins({}) == []
    assert disabled_plugins(None) == []
    assert disabled_plugins({'AURQIS2_DISABLED_PLUGINS': 'a@x, b@y'}) == ['a@x', 'b@y']
    print('PASS test_plugins (disabled_plugins parse)')

    # config.toml sync: disable flips/appends, restore is verbatim.
    import tempfile
    original = (
        'model = "gpt-5"\n'
        '\n'
        '[plugins."a@x"]\n'
        'enabled = true\n'
        '\n'
        '[plugins."c@z"]\n'
        'enabled = false\n'
    )
    with tempfile.TemporaryDirectory() as td:
        home = Path(td)
        cfg = home / 'config.toml'
        cfg.write_text(original, encoding='utf-8')
        state = home / 'sync.json'
        sync_plugin_config(home, ['a@x', 'b@y'], state)
        text = cfg.read_text(encoding='utf-8')
        assert '[plugins."a@x"]\nenabled = false' in text, text
        assert '[plugins."b@y"]\nenabled = false' in text, text
        assert '[plugins."c@z"]\nenabled = false' in text, text
        # Idempotent: a second sync with the same list changes nothing.
        sync_plugin_config(home, ['a@x', 'b@y'], state)
        assert cfg.read_text(encoding='utf-8') == text
        # Restoring the full list returns the file byte-for-byte.
        sync_plugin_config(home, [], state)
        assert cfg.read_text(encoding='utf-8') == original, cfg.read_text(encoding='utf-8')
    print('PASS test_plugins (sync_plugin_config)')


if __name__ == '__main__':
    main()
