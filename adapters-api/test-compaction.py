"""Unit tests for decision-adapter history compaction (item 77).

Runs compact_history from each variant's core.py against a fake
judge. No network. Usage: python test-compaction.py [adapter-dir...]
"""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TARGETS = sys.argv[1:] or ['gemini-api', 'openai-api', 'anthropic-api']
failures = []


def load_core(name):
    path = os.path.join(HERE, name, 'core.py')
    spec = importlib.util.spec_from_file_location(f'core_{name}', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def entry_user(text):
    return {'role': 'user', 'text': text}


def entry_call(call_id, name='read_file', text=None, blocks=False):
    e = {'role': 'assistant', 'tool_calls': [
        {'callId': call_id, 'providerId': None, 'name': name,
         'args': {'path': f'/x/{call_id}'}, 'sig': None}]}
    if text:
        e['text'] = text
    if blocks:
        e['blocks'] = [{'type': 'thinking', 'thinking': '...'}]
    return e


def entry_result(call_id, output='x' * 1000, name='read_file'):
    return {'role': 'tool', 'results': [
        {'callId': call_id, 'providerId': None, 'name': name,
         'ok': True, 'output': output, 'error': None}]}


def base_history(mod):
    # 0: first user (pinned), 1-2: old call pair (candidates),
    # 3: blocked call pair (skipped), 4..: recent tail (pinned)
    h = [entry_user('最初の依頼')]
    h.append(entry_call('c1'))
    h.append(entry_result('c1'))
    h.append(entry_call('c2', blocks=True))
    h.append(entry_result('c2'))
    for i in range(mod.COMPACT_PIN_RECENT):
        h.append(entry_user(f'最近 {i}'))
    return h


def check(name, cond, detail=''):
    if cond:
        print(f'  ok: {name}')
    else:
        failures.append(f'{name} {detail}')
        print(f'  FAIL: {name} {detail}')


def run(mod, label):
    print(f'== {label} ==')
    # A: judge drops the only candidate -> call and result vanish,
    #    blocked pair and pinned entries untouched.
    def ask_drop(state, questions):
        assert any('t0' in q for _, q in questions), 'candidate labelled in questions'
        return {'kc0': 0.1, 'kr0': 0.1}
    h = base_history(mod)
    new, stats = mod.compact_history(h, ask=ask_drop)
    ids = [c['callId'] for m in new for c in m.get('tool_calls') or []]
    rids = [r['callId'] for m in new for r in m.get('results') or []]
    check('A drop removes call', 'c1' not in ids and 'c2' in ids, str(ids))
    check('A drop removes result', 'c1' not in rids and 'c2' in rids, str(rids))
    check('A stats', stats['dropped'] == 1, str(stats))
    check('A first entry kept', new[0]['text'] == '最初の依頼')
    check('A recent kept', len([m for m in new if m.get('text', '').startswith('最近')]) == mod.COMPACT_PIN_RECENT)

    # B: keep call, drop result -> result truncated with note.
    def ask_trunc(state, questions):
        return {'kc0': 0.9, 'kr0': 0.2}
    h = base_history(mod)
    new, stats = mod.compact_history(h, ask=ask_trunc)
    outs = [r['output'] for m in new for r in m.get('results') or [] if r['callId'] == 'c1']
    check('B call kept', any(c['callId'] == 'c1' for m in new for c in m.get('tool_calls') or []))
    check('B result truncated', len(outs) == 1 and len(outs[0]) < 1000 and '省略' in outs[0], str(outs)[:80])
    check('B stats', stats['truncated'] == 1, str(stats))

    # C: keep both -> identical object back.
    def ask_keep(state, questions):
        return {'kc0': 0.9, 'kr0': 0.9}
    h = base_history(mod)
    new, stats = mod.compact_history(h, ask=ask_keep)
    check('C unchanged object', new is h)
    check('C stats zero', stats['dropped'] == 0 and stats['truncated'] == 0, str(stats))

    # D: unjudged (empty answers) -> keep everything.
    def ask_none(state, questions):
        return {}
    h = base_history(mod)
    new, stats = mod.compact_history(h, ask=ask_none)
    check('D unchanged object', new is h)

    # E: no candidates in a short history.
    h = [entry_user('a'), entry_call('c9'), entry_result('c9')]
    new, stats = mod.compact_history(h, ask=ask_drop)
    check('E short history untouched', new is h and stats['candidates'] == 0, str(stats))

    # F: entry with text + dropped call keeps the text.
    h = [entry_user('最初の依頼'),
         entry_call('c1', text='途中経過です'),
         entry_result('c1')]
    for i in range(mod.COMPACT_PIN_RECENT):
        h.append(entry_user(f'最近 {i}'))
    new, stats = mod.compact_history(h, ask=ask_drop)
    texts = [m.get('text') for m in new]
    check('F text survives call drop', '途中経過です' in texts, str(texts))
    check('F no orphan results', not any(m.get('results') for m in new))

    # G: compact_no_reply_history preserves index 0 thread context and merges consecutive [[no-reply]] turns.
    nr = [
        entry_user('[スレッド共有情報] ここはスレッドです。\n最初の投稿'),
        {'role': 'assistant', 'text': '[[no-reply]]'},
        entry_user('【新着】スレッド「テスト」の未読発言：\nCodex：調査中1\n\n不要なら [[no-reply]]。'),
        {'role': 'assistant', 'text': '[[no-reply]]'},
        entry_user('【新着】スレッド「テスト」の未読発言：\nCodex：調査中2\n\n不要なら [[no-reply]]。'),
        {'role': 'assistant', 'text': '[[no-reply]]'},
        entry_user('【新着】スレッド「テスト」の未読発言：\n[[user]]：お願いします'),
        {'role': 'assistant', 'text': '了解しました！'},
    ]
    compacted = mod.compact_no_reply_history(nr)
    check('G index 0 untouched', compacted[0]['text'].startswith('[スレッド共有情報]'), compacted[0]['text'])
    check('G merged consecutive no-reply turns', len(compacted) == 6, f'len={len(compacted)}')
    check('G merged note keeps summaries', '調査中1' in compacted[2]['text'] and '調査中2' in compacted[2]['text'], compacted[2]['text'])
    check('G real reply preserved', compacted[-1]['text'] == '了解しました！')

    # H: repeated incremental merges stay bounded to NO_REPLY_MERGE_LIMIT.
    hist = [entry_user('[スレッド共有情報] 初期'), {'role': 'assistant', 'text': 'こんにちは'}]
    for i in range(8):
        hist = mod.compact_no_reply_history(hist + [
            entry_user(f'【新着】スレッド「テスト」の未読発言：\nCodex：更新{i}\n\n不要なら [[no-reply]]。'),
            {'role': 'assistant', 'text': '[[no-reply]]'},
        ])
    check('H bounded to single merged pair', len(hist) == 4, f'len={len(hist)}')
    merged_lines = [l for l in hist[2]['text'].splitlines() if l.startswith('- ')]
    check('H keeps latest 5 items', len(merged_lines) == mod.NO_REPLY_MERGE_LIMIT and '更新7' in merged_lines[-1] and '更新0' not in hist[2]['text'], str(merged_lines))


for t in TARGETS:
    run(load_core(t), t)

if failures:
    print('FAILURES:', failures)
    sys.exit(1)
print('ALL PASS')
