import importlib.util
import json
import pathlib
import tempfile
import unittest
import time
import threading
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('dot_adapter', pathlib.Path(__file__).parents[1] / 'main.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)


class FakeRelay:
    def __init__(self):
        self.calls = []; self.rows = {}; self.lose_post = False
    def call(self, method, path, payload=None):
        self.calls.append((method, path, payload))
        if method == 'POST' and path == '/dot/requests':
            rid = payload['requestId']
            self.rows[rid] = dict(payload, status='pending')
            if self.lose_post:
                raise m.Error('unknown', 'transport lost')
            return self.rows[rid]
        rid = path.split('/')[3]
        if '/approvals/' in path and path.endswith('/respond'):
            aid = path.split('/')[5]
            ap = next(a for a in self.rows[rid]['approvals'] if a['approvalId'] == aid)
            ap.update(status='resolved', decision=payload['decision'], by='host')
            return {'ok': True}
        if path.endswith('/cancel'):
            self.rows.setdefault(rid, {})['status'] = 'cancelled'
        if rid not in self.rows:
            raise m.Error('not_found', 'missing')
        return self.rows[rid]


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.relay = FakeRelay(); self.events = []
        self.a = m.Adapter(self.tmp.name, self.relay, self.events.append, autostart=False)
        self.create = {'sessionId': 's', 'operationId': 'create', 'cwd': self.tmp.name, 'role': 'research', 'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'on-request'}}
    def tearDown(self):
        self.a.store.close(); self.tmp.cleanup()
    def send(self):
        self.a.handle('session.create', self.create)
        return self.a.handle('session.send', {'sessionId': 's', 'operationId': 'send', 'text': 'こんにちは'})
    def complete(self):
        self.a.tick('s')
        row = next(iter(self.relay.rows.values()))
        row.update(status='completed', result={'text': 'おはようございます'})
        self.a.tick('s')
    def test_describe_truth(self):
        d = self.a.handle('describe', {})
        self.assertEqual(d['adapter']['id'], 'chatgpt-dot')
        self.assertEqual(d['adapter']['name'], 'chatgpt-dot')
        self.assertEqual(d['agent']['displayName'], 'chatgpt-dot')
        self.assertEqual(d['route'], 'mcp')
        self.assertEqual(d['auth']['status'], 'unknown')
        self.assertTrue(d['capabilities']['canEdit'])
        self.assertTrue(d['capabilities']['canResume'])
        for k in ('canPlan', 'canInterrupt', 'canStream', 'runsLocally'):
            self.assertFalse(d['capabilities'][k])
    def test_async_send_complete_and_replay(self):
        self.assertEqual(self.send(), {'ok': True})
        self.assertFalse(self.relay.calls)
        self.complete()
        events = self.a.handle('session.replay', {'sessionId': 's', 'fromSeq': 1})['events']
        self.assertEqual([e['type'] for e in events], ['message.completed', 'turn.completed'])
        self.assertEqual(events[1]['finalText'], 'おはようございます')
        self.assertEqual([e['seq'] for e in self.events], [1, 2, 3])
        self.assertEqual(events[0]['turnId'], events[1]['turnId'])
        self.assertTrue(all('recoveryOnly' not in event for event in events))
    def test_idempotence_across_methods_and_restart(self):
        self.send(); self.complete()
        p = {'sessionId': 's', 'operationId': 'send', 'text': 'こんにちは'}
        self.a.handle('session.send', p)
        with self.assertRaises(m.Error):
            self.a.handle('session.stop', p)
        self.a.store.close()
        self.a = m.Adapter(self.tmp.name, self.relay, autostart=False)
        self.a.handle('session.send', p)
        self.assertEqual(sum(c[0] == 'POST' for c in self.relay.calls), 1)
    def test_busy(self):
        self.send()
        with self.assertRaises(m.Error) as cm:
            self.a.handle('session.send', {'sessionId': 's', 'operationId': 'two', 'text': 'two'})
        self.assertEqual(cm.exception.kind, 'busy')
    def test_replay_reports_current_turn_not_historical_terminal(self):
        self.send(); self.complete()
        replay = self.a.handle('session.replay', {'sessionId': 's'})
        self.assertIsNone(replay['activeTurnId'])
        self.assertFalse(replay['closed'])
        self.a.handle('session.send', {'sessionId': 's', 'operationId': 'next', 'text': 'next'})
        active = self.a.data['sessions']['s']['active']
        replay = self.a.handle('session.replay', {'sessionId': 's'})
        self.assertEqual(replay['activeTurnId'], active['turnId'])
        self.assertTrue(any(e['type'] == 'turn.completed' for e in replay['events']))
        self.a.handle('session.stop', {'sessionId': 's', 'operationId': 'stop'})
        replay = self.a.handle('session.replay', {'sessionId': 's'})
        self.assertIsNone(replay['activeTurnId'])
        self.assertTrue(replay['closed'])
    def test_recovery_marker_covers_approval_events(self):
        self.send()
        self.a.data['sessions']['s']['active']['recoveryOnly'] = True
        for kind in ('approval.requested', 'approval.resolved', 'tool.activity'):
            event = self.a.emit('s', {'type': kind})
            self.assertTrue(event['recoveryOnly'])
    def test_recovery_prepared_and_timeout_never_post_or_cancel(self):
        self.send()
        active = self.a.data['sessions']['s']['active']
        active['recoveryOnly'] = True
        self.a.cancel = Mock()
        self.assertTrue(self.a.tick('s'))
        self.assertEqual(active['stage'], 'unknown')
        active['deadline'] = 0
        self.assertFalse(self.a.tick('s'))
        self.assertEqual([c[0] for c in self.relay.calls], ['GET', 'GET'])
        self.a.cancel.assert_not_called()
    def test_recovery_approval_intent_and_stop_are_read_only(self):
        self.send(); self.a.tick('s')
        active = self.a.data['sessions']['s']['active']
        active.update(recoveryOnly=True, approval_synced=True)
        active['approvals'] = {'a': {'resolved': False, 'deadline': time.time() + 600,
                                     'intent': {'decision': 'allow', 'message': ''}}}
        self.relay.calls.clear(); self.a.cancel = Mock()
        self.assertTrue(self.a.tick('s'))
        self.assertEqual([c[0] for c in self.relay.calls], ['GET'])
        self.a.handle('session.stop', {'sessionId': 's', 'operationId': 'stop'})
        self.a.cancel.assert_not_called()
    def test_unknown_post_never_reposts(self):
        self.send(); self.relay.lose_post = True
        self.a.tick('s'); self.a.tick('s')
        self.assertEqual([c[0] for c in self.relay.calls], ['POST', 'GET'])
        self.a.store.close(); self.a = m.Adapter(self.tmp.name, self.relay, autostart=False)
        self.a.tick('s')
        self.assertEqual([c[0] for c in self.relay.calls], ['POST', 'GET', 'GET'])
    def test_crash_before_post_stays_unknown(self):
        self.send()
        self.a.data['sessions']['s']['active']['stage'] = 'dispatching'
        self.a.store.save(); self.a.tick('s'); self.a.tick('s')
        self.assertEqual([c[0] for c in self.relay.calls], ['GET', 'GET'])
    def test_restart_dispatching_recovers_completed_without_post(self):
        for expired in (False, True):
            with self.subTest(expired=expired), tempfile.TemporaryDirectory() as root:
                relay = FakeRelay()
                first = m.Adapter(root, relay, autostart=False)
                first.handle('session.create', self.create)
                first.handle('session.send', {'sessionId': 's', 'operationId': 'send', 'text': 'hello'})
                active = first.data['sessions']['s']['active']
                active['stage'] = 'dispatching'
                if expired:
                    active['deadline'] = 0
                relay.rows[active['requestId']] = dict(active, status='completed', result={'text': 'recovered'})
                first.store.save(); first.store.close()
                events = []
                second = m.Adapter(root, relay, events.append, poll=.01)
                try:
                    end = time.time() + 3
                    while time.time() < end and not any(e['type'] == 'turn.completed' for e in events):
                        time.sleep(.01)
                    self.assertEqual([c[0] for c in relay.calls], ['GET'])
                    self.assertEqual([e['type'] for e in events], ['message.completed', 'turn.completed'])
                    self.assertEqual(events[0]['text'], 'recovered')
                    self.assertTrue(all(e.get('recoveryOnly') is True for e in events))
                    replay = second.handle('session.replay', {'sessionId': 's', 'fromSeq': 1})['events']
                    self.assertTrue(all(e.get('recoveryOnly') is True for e in replay))
                    self.assertIsNone(second.data['sessions']['s']['active'])
                    self.assertFalse(second.tick('s'))
                    self.assertEqual(len(relay.calls), 1)
                finally:
                    second.shutdown.set()
                    end = time.time() + 3
                    while second.workers and time.time() < end:
                        time.sleep(.01)
                    second.store.close()
    def test_expired_dispatching_unknown_get_times_out_without_repost(self):
        self.send()
        active = self.a.data['sessions']['s']['active']
        active.update(stage='dispatching', deadline=0)
        self.assertFalse(self.a.tick('s'))
        self.assertEqual(self.relay.calls[0][0], 'GET')
        self.assertFalse(any(c[0] == 'POST' and c[1] == '/dot/requests' for c in self.relay.calls))
        self.assertEqual(self.events[-1]['errorKind'], 'timeout')
    def test_stop_terminal_no_late_reply(self):
        self.send(); self.a.tick('s')
        self.a.handle('session.stop', {'sessionId': 's', 'operationId': 'stop'})
        row = next(iter(self.relay.rows.values())); row.update(status='completed', result={'text': 'late'})
        self.assertFalse(self.a.tick('s'))
        self.assertEqual([e['type'] for e in self.events], ['session.started', 'turn.failed', 'session.completed'])
    def test_failed_relay(self):
        self.send(); self.a.tick('s')
        next(iter(self.relay.rows.values()))['status'] = 'failed'; self.a.tick('s')
        self.assertEqual(self.events[-1]['type'], 'session.failed')
    def test_timeout(self):
        self.send(); self.a.data['sessions']['s']['active']['deadline'] = 0
        self.a.tick('s'); self.assertEqual(self.events[-1]['errorKind'], 'timeout')
    def test_correlation_mismatch(self):
        self.send(); self.a.tick('s')
        next(iter(self.relay.rows.values()))['turnId'] = 'wrong'; self.a.tick('s')
        self.assertEqual(self.events[-1]['errorKind'], 'protocol_error')
    def test_invalid_model_effort_cwd_policy(self):
        for changes in ({'model': 'invented'}, {'effort': 'high'}, {'cwd': self.tmp.name + '/absent'}, {'role': 'invalid'}, {'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'}}):
            with self.subTest(changes=changes), self.assertRaises(m.Error):
                self.a.handle('session.create', dict(self.create, **changes))
        self.assertFalse(self.a.data['sessions'])
    def test_unsupported_and_replay_bounds(self):
        self.a.handle('session.create', self.create)
        for method in ('session.interrupt', 'session.resume', 'session.dispose', 'approval.respond'):
            with self.assertRaises(m.Error): self.a.handle(method, {})
        for n in (-1, 3, '0', True):
            with self.assertRaises(m.Error): self.a.handle('session.replay', {'sessionId': 's', 'fromSeq': n})
    def test_resume_new_turn_preserves_history_and_policy(self):
        self.send(); self.complete()
        history = list(self.a.data['sessions']['s']['history'])
        self.a.handle('session.stop', {'sessionId':'s','operationId':'stop'})
        p = {'sessionId':'s','operationId':'resume1','text':'Continue with a new greeting'}
        self.a.handle('session.resume', p)
        self.assertEqual(self.events[-1]['type'], 'session.started')
        self.assertTrue(self.events[-1]['resumed'])
        a = self.a.data['sessions']['s']['active']
        self.assertEqual(a['context']['history'], history)
        self.assertEqual(a['context']['permissionPolicy'], self.create['permissionPolicy'])
        self.a.handle('session.resume', p)
        self.a.tick('s')
        self.assertEqual(sum(c[0]=='POST' and c[1]=='/dot/requests' for c in self.relay.calls), 2)
        self.assertNotEqual(a['requestId'], 'dot-' + m.digest('send'))
        with self.assertRaises(m.Error):
            self.a.handle('session.resume', dict(p, operationId='resume2'))

    def test_resume_failed_turn_does_not_replay_old_request(self):
        self.send(); self.a.data['sessions']['s']['active']['deadline'] = 0
        self.a.tick('s')
        old = dict(self.a.data['sessions']['s']['active'])
        p = {'sessionId':'s','operationId':'resume1','text':'New task'}
        with self.assertRaises(m.Error):
            self.a.handle('session.resume', dict(p,text=''))
        self.assertTrue(self.a.data['sessions']['s']['closed'])
        self.a.workers.add('s')
        with self.assertRaises(m.Error): self.a.handle('session.resume',p)
        self.a.workers.clear()
        self.a.handle('session.resume',p); self.a.tick('s')
        self.assertEqual(self.a.data['sessions']['s']['endedTurns'][0],old)
        self.assertFalse(any(c[0]=='POST' and c[1]=='/dot/requests' and c[2]['requestId']==old['requestId'] for c in self.relay.calls))

    def test_local_image_output_and_remote_isolation(self):
        image = pathlib.Path(self.tmp.name) / 'output.png'
        image.write_bytes(b'\x89PNG\r\n\x1a\n' + b'fixture')
        self.relay.binding = object()
        self.send(); self.a.tick('s')
        row = next(iter(self.relay.rows.values()))
        row.update(status='completed', result={'text':'Image', 'attachments':[{'name':'output.png','path':str(image)}]})
        self.a.tick('s')
        self.assertEqual(self.events[-2]['attachments'][0]['path'],str(image))
        self.assertEqual(self.a.handle('session.replay',{'sessionId':'s','fromSeq':0})['events'][-2]['attachments'],self.events[-2]['attachments'])
        del self.relay.binding
        self.a.handle('session.send',{'sessionId':'s','operationId':'remote','text':'new'})
        self.a.tick('s'); row=list(self.relay.rows.values())[-1]
        row.update(status='completed', result={'text':'![image]('+str(image)+')', 'attachments':[{'name':'output.png','path':str(image)}]})
        self.a.tick('s')
        self.assertNotIn('attachments',self.events[-2])
        self.assertIn('![image]',self.events[-2]['text'])

    def test_resume_unknown_old_request_refuses_without_new_post(self):
        self.send(); self.a.tick('s')
        self.a.fail('s','unknown','fixture failure')
        calls=len(self.relay.calls)
        with self.assertRaises(m.Error):
            self.a.handle('session.resume',{'sessionId':'s','operationId':'resume','text':'new'})
        self.assertEqual([c[0] for c in self.relay.calls[calls:]], ['GET'])
        self.assertTrue(self.a.data['sessions']['s']['closed'])
        self.assertNotIn('resume', self.a.data['operations'])

    def approval(self):
        self.send(); self.a.tick('s')
        row = next(iter(self.relay.rows.values()))
        row['approvals'] = [{'approvalId': 'a1', 'kind': 'tool', 'summary': 'Run tests', 'detail': 'python test.py', 'status': 'pending', 'expiresAt': row['expiresAt']}]
        self.a.tick('s')
        return row
    def test_edit_policy_passed_without_broadening(self):
        self.create.update(role='edit', permissionPolicy={'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'})
        self.send(); self.a.tick('s')
        row = next(iter(self.relay.rows.values()))
        self.assertEqual(row['context']['permissionPolicy'], self.create['permissionPolicy'])
    def test_approval_roundtrip_and_restart(self):
        row = self.approval()
        p = {'operationId': 'allow1', 'approvalId': 'a1', 'decision': 'allow'}
        self.a.handle('approval.respond', p)
        self.a.store.close(); self.a = m.Adapter(self.tmp.name, self.relay, self.events.append, autostart=False)
        self.a.handle('approval.respond', p); self.a.tick('s'); self.a.tick('s')
        self.assertEqual(row['approvals'][0]['decision'], 'allow')
        self.assertEqual(sum(e['type']=='approval.requested' for e in self.events), 1)
        self.assertEqual(sum(e['type']=='approval.resolved' for e in self.events), 1)
        with self.assertRaises(m.Error): self.a.handle('approval.respond', dict(p, operationId='other'))
        with self.assertRaises(m.Error): self.a.handle('approval.respond', dict(p, decision='deny'))
    def test_approval_never_denies(self):
        self.create['permissionPolicy']['approval']='never'
        row=self.approval(); self.a.tick('s')
        self.assertEqual(row['approvals'][0]['decision'], 'deny')
    def test_approval_stop_and_expiry_reject_late_allow(self):
        self.approval()
        self.a.handle('session.stop', {'sessionId':'s','operationId':'stop'})
        with self.assertRaises(m.Error): self.a.handle('approval.respond', {'operationId':'late','approvalId':'a1','decision':'allow'})
        self.assertTrue(any(e['type']=='approval.resolved' and e['decision']=='deny' for e in self.events))
    def test_pending_approval_cannot_complete(self):
        row=self.approval(); row.update(status='completed',result={'text':'bad'})
        self.a.tick('s'); self.assertEqual(self.events[-1]['type'],'session.failed')
    def test_approval_content_immutable(self):
        row=self.approval(); row['approvals'][0]['detail']='another command'
        self.a.tick('s'); self.assertEqual(self.events[-1]['type'],'session.failed')
    def test_unknown_approval_response_reconciles(self):
        row=self.approval()
        original=self.relay.call
        def lost(method,path,payload=None):
            result=original(method,path,payload)
            if path.endswith('/respond'): raise m.Error('unknown','lost')
            return result
        self.relay.call=lost
        self.a.handle('approval.respond',{'operationId':'answer','approvalId':'a1','decision':'allow'})
        self.a.tick('s');self.a.tick('s')
        self.assertEqual(sum(c[1].endswith('/respond') for c in self.relay.calls),1)
        self.assertEqual(row['approvals'][0]['decision'],'allow')
    def test_expired_approval_refuses_response(self):
        self.approval();self.a.data['sessions']['s']['active']['deadline']=0
        with self.assertRaises(m.Error): self.a.handle('approval.respond',{'operationId':'late','approvalId':'a1','decision':'allow'})
        self.a.tick('s')
        self.assertTrue(any(e['type']=='approval.resolved' and e['by']=='timeout' for e in self.events))
    def test_multiple_approvals_resolve_separately(self):
        row=self.approval();row['approvals'].append({'approvalId':'a2','kind':'other','summary':'Review operation','detail':None,'status':'pending','expiresAt':row['expiresAt']})
        self.a.tick('s')
        for aid in ('a1','a2'):
            self.a.handle('approval.respond',{'operationId':aid,'approvalId':aid,'decision':'deny'})
        self.a.tick('s');self.a.tick('s')
        self.assertEqual([a['decision'] for a in row['approvals']],['deny','deny'])
    def test_approval_timeout_configuration(self):
        for value in (0, -1, True, 1801, '5'):
            with self.assertRaises(m.Error): self.a.handle('session.create',dict(self.create,approvalTimeoutSec=value))
        self.create['approvalTimeoutSec']=1
        self.send();self.a.tick('s')
        self.assertEqual(next(iter(self.relay.rows.values()))['context']['approvalTimeoutSec'],1)
    def test_individual_approval_expiry(self):
        self.send();self.a.tick('s')
        row=next(iter(self.relay.rows.values()))
        row['approvals']=[{'approvalId':'expired','kind':'tool','summary':'Expired command','status':'pending','expiresAt':'2000-01-01T00:00:00Z'}]
        self.a.tick('s')
        with self.assertRaises(m.Error): self.a.handle('approval.respond',{'operationId':'late','approvalId':'expired','decision':'allow'})
        self.assertFalse(self.a.data['sessions']['s']['closed'])
        self.relay.call=lambda *args: (_ for _ in ()).throw(m.Error('unknown','offline'))
        self.a.tick('s')
        self.assertEqual(self.events[-1]['type'],'approval.resolved')
        self.assertEqual(self.events[-1]['by'],'timeout')
    def test_process_lock(self):
        with self.assertRaises(m.Error) as cm: m.State(self.tmp.name)
        self.assertEqual(cm.exception.kind, 'busy')
    def test_url_security(self):
        for url in ('http://example.com', 'https://u:p@example.com', 'https://example.com?token=a', 'https://example.com#frag', 'file:///a'):
            with self.assertRaises(m.Error): m.Relay(url, 'secret')
        m.Relay('https://example.com', 'secret'); m.Relay('http://127.0.0.1:1234', 'test')
    def test_initial_prompt(self):
        self.a.handle('session.create', dict(self.create, initialPrompt='hi'))
        self.assertTrue(self.a.data['sessions']['s']['active'])
        self.a.tick('s'); self.assertEqual(len(self.relay.rows), 1)
    def test_session_id_boundary(self):
        self.a.handle('session.create', dict(self.create, sessionId='a'*160))
        for sid in ('a'*161, '../s', '日本語'):
            with self.assertRaises(m.Error):
                self.a.handle('session.create', dict(self.create, operationId=sid, sessionId=sid))
    def test_large_history_is_budgeted(self):
        self.a.handle('session.create', self.create)
        self.a.data['sessions']['s']['history'] = [{'role': 'user' if i%2==0 else 'assistant', 'text': '漢'*10000} for i in range(20)]
        self.a.handle('session.send', {'sessionId':'s', 'operationId':'send', 'text':'ok'})
        self.a.tick('s')
        payload=self.relay.calls[0][2]
        self.assertLessEqual(len(json.dumps(payload, ensure_ascii=False).encode()),90000)
        self.assertTrue(payload['context']['historyTruncated'])
    def test_oversize_context_rejected_without_session(self):
        p=dict(self.create, initialPrompt='\x00'*10000,projectMemory={'version':'1','content':'\x00'*10000})
        with self.assertRaises(m.Error): self.a.handle('session.create',p)
        self.assertNotIn('s',self.a.data['sessions'])
        self.assertFalse(self.relay.calls)
    def test_stop_during_post_cancels_after_response(self):
        entered=threading.Event(); release=threading.Event(); original=self.relay.call
        def call(method,path,payload=None):
            if method=='POST' and path=='/dot/requests':
                entered.set(); release.wait(2)
            return original(method,path,payload)
        self.relay.call=call
        self.send();thread=threading.Thread(target=self.a.tick,args=('s',));thread.start()
        self.assertTrue(entered.wait(2))
        self.a.handle('session.stop',{'sessionId':'s','operationId':'stop'})
        release.set();thread.join(2)
        end=time.time()+2
        while time.time()<end and next(iter(self.relay.rows.values()))['status']!='cancelled':time.sleep(.01)
        self.assertEqual(next(iter(self.relay.rows.values()))['status'],'cancelled')
        self.assertEqual(self.events[-1]['type'],'session.completed')
    def test_missing_config(self):
        self.a.relay = None
        self.assertEqual(self.a.describe()['auth']['status'], 'missing')
        with self.assertRaises(m.Error): self.a.handle('session.create', self.create)


if __name__ == '__main__': unittest.main(verbosity=2)
