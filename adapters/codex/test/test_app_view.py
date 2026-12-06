"""Verify that an app reads only the resource from the originating tool call."""
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core import AdapterError, CodexAdapter, Redactor, Turn


class AppViewTests(unittest.TestCase):
    def setUp(self):
        self.adapter = CodexAdapter.__new__(CodexAdapter)
        self.adapter.state = {'sessions': {'s': {'threadId': 'thread'}}}
        self.item = {'id': 'call', 'type': 'mcpToolCall', 'status': 'completed', 'server': 'charts',
                     'tool': 'chart', 'mcpAppUi': {'resourceUri': 'ui://charts/bar'},
                     'appContext': {'connectorId': 'charts', 'linkId': 'account', 'appName': 'Charts'},
                     'environmentId': 'work', 'arguments': {'kind': 'bar'},
                     'result': {'content': [{'type': 'text', 'text': 'data'}]}}
        self.params = {'sessionId': 's', 'turnId': 'turn', 'callId': 'call', 'protocolVersion': '1'}
        self.records = {'data': [{'turnId': 'turn', 'item': self.item}]}

    def test_completed_native_event_exposes_only_the_reference(self):
        self.adapter.lock = threading.RLock()
        self.adapter.retired_native_turns = {}
        self.adapter.turns = {'s': Turn('local-turn')}
        self.adapter.turns['s'].native_id = 'turn'
        self.adapter.trace = Mock()
        self.adapter.redact = Redactor()
        self.adapter.emit = Mock()
        event = {'method': 'item/completed', 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'item': self.item}}
        self.adapter.on_native(event)
        self.adapter.emit.assert_called_once_with(
            's', 'tool.activity', turnId='local-turn', kind='mcpToolCall', summary='mcpToolCall',
            status='done', appView={'turnId': 'turn', 'callId': 'call', 'title': 'chart'})
        self.item['status'] = 'failed'
        self.adapter.on_native(event)
        self.assertNotIn('appView', self.adapter.emit.call_args.kwargs)

    def test_routes_to_same_thread_call_environment_and_account(self):
        resource = {'uri': 'ui://charts/bar', 'mimeType': 'text/html;profile=mcp-app', 'text': '<canvas/>'}
        self.adapter.native_call = Mock(side_effect=[self.records, {'contents': [resource]}])
        result = self.adapter.request('session.app_view', self.params)
        self.assertEqual(result['resource'], resource)
        self.assertEqual(result['toolResult'], self.item['result'])
        self.assertEqual(result['toolInput'], self.item['arguments'])
        self.assertEqual(result['title'], 'Charts')
        self.assertEqual(self.adapter.native_call.call_args_list[1].args, ('mcpServer/resource/read', {
            'threadId': 'thread', 'server': 'charts', 'uri': resource['uri'], 'originCallId': 'call',
            'environmentId': 'work', 'target': {'connectorId': 'charts', 'linkId': 'account'}}))

    def test_failed_or_different_turn_never_reads_a_resource(self):
        for turn, status in [('another', 'completed'), ('turn', 'failed')]:
            self.item['status'] = status
            self.adapter.native_call = Mock(return_value={'data': [{'turnId': turn, 'item': self.item}]})
            with self.assertRaises(AdapterError):
                self.adapter.request('session.app_view', self.params)
            self.assertEqual(self.adapter.native_call.call_count, 1)

    def test_rejects_resource_scoped_to_another_call(self):
        self.adapter.native_call = Mock(side_effect=[self.records, {
            'originCallId': 'other', 'contents': [{'uri': 'ui://charts/bar', 'text': 'other result'}]}])
        with self.assertRaises(AdapterError):
            self.adapter.request('session.app_view', self.params)


if __name__ == '__main__':
    unittest.main()
