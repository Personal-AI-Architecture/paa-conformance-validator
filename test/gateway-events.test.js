const assert = require('node:assert/strict');
const { test } = require('node:test');
const { assertConversationDetail, assertConversationList, assertGatewayError, eventsFromSse } = require('../lib/gateway-events.js');

const time = '2026-12-12T16:00:00.000Z';
const frame = (event, fields = {}) => `event: ${event}\ndata: ${JSON.stringify({ _event_type: event, ...fields })}\n\n`;
const done = frame('done', { finish_reason: 'stop', message_id: 'message-1' });
const modelError = frame('error', { code: 'provider_error', message: 'Provider unavailable' });
const call = frame('tool-call', { id: 'call-1', name: 'read', source_id: 'workspace', arguments: {} });
const toolResult = fields => frame('tool-result', { id: 'call-1', ...fields });
const request = frame('approval-request', {
  request_id: 'request-1', tool_call_id: 'call-1', tool_name: 'read', actor_id: 'owner',
  summary: 'Allow reading the document', status: 'pending', created_at: time, expires_at: '2026-12-12T16:05:00Z',
});
const decision = (result, actor = 'owner') => frame('approval-result', {
  request_id: 'request-1', actor_id: actor, decision: result, decided_at: time,
});

test('accepts SSE line endings, multiline data, a BOM, comments, heartbeats and unknown fields', () => {
  const body = '\uFEFF: opening\r\nevent:text-delta\r\nid: 42\r\nretry: 127\r\nunrecognized: value\r\n' +
    'data: {"_event_type": "text-delta",\r\ndata:  "content": "hello"}\r\n\r\n' +
    ': heartbeat\r\r' + done.replaceAll('\n', '\r') + ': closing';
  const events = eventsFromSse(body, { expectedFinalEvent: 'done', requireMessageId: true });
  assert.equal(events[0].data.content, 'hello');
  assert.equal(events[1].data.message_id, 'message-1');
});

test('checks every frame and requires exactly one fully dispatched terminal event', () => {
  assert.throws(() => eventsFromSse(''), /lacks a terminal/);
  assert.throws(() => eventsFromSse(done.trimEnd()), /incomplete event/);
  assert.throws(() => eventsFromSse(done + done), /follow the terminal/);
  assert.throws(() => eventsFromSse(done + frame('text-delta', { content: 'later' })), /follow the terminal/);
  assert.throws(() => eventsFromSse(done + 'event: text-delta\n'), /incomplete event/);
  assert.throws(() => eventsFromSse('data: {"_event_type":"done"}\n\n'), /lacks event name/);
  assert.throws(() => eventsFromSse('event: done\ndata: null\n\n'), /matching _event_type/);
  assert.throws(() => eventsFromSse('event: done\ndata: invalid\n\n'), /invalid JSON/);
  assert.throws(() => eventsFromSse(frame('done', { _event_type: 'error' })), /matching _event_type/);
  assert.throws(() => eventsFromSse(frame('complete') + done), /Unknown PAA Gateway SSE event/);
  assert.throws(() => eventsFromSse(frame('text-delta', { content: ['hello'] }) + done), /invalid content/);
  assert.throws(() => eventsFromSse(frame('done')), /invalid finish_reason/);
  assert.throws(() => eventsFromSse(frame('done', { finish_reason: 'stop' }), { requireMessageId: true }), /invalid message_id/);
  assert.throws(() => eventsFromSse(frame('done', { finish_reason: 'stop', usage: { completion_tokens: 0.5 } })), /invalid completion_tokens/);
  assert.throws(() => eventsFromSse(modelError, { expectedFinalEvent: 'done' }), /got error/);
  assert.equal(eventsFromSse(call + modelError, { expectedFinalEvent: 'error' }).length, 2);
});

test('requires a Gateway error message and the missing capability where applicable', () => {
  assert.throws(() => eventsFromSse(frame('error', { code: 'provider_error' })), /invalid message/);
  assert.throws(() => assertGatewayError({ code: 'capability_unsupported', message: 'Unsupported' }), /invalid capability/);
  assert.throws(() => assertGatewayError({ code: 'provider_error', message: 'Unavailable' }, 'model_unavailable'), /expected Gateway error code/);
  const error = { code: 'capability_unsupported', message: 'Unsupported', capability: 'vision' };
  assert.doesNotThrow(() => assertGatewayError(error, 'capability_unsupported'));
  assert.equal(eventsFromSse(frame('error', error))[0].data.capability, 'vision');
});

test('checks that a successful turn completes each tool call once and preserves its identity', () => {
  assert.equal(eventsFromSse(call + toolResult({ output: '' }) + done).length, 3);
  assert.equal(eventsFromSse(call + toolResult({ error: 'Denied', error_code: 'not_permitted' }) + done).length, 3);
  assert.throws(() => eventsFromSse(call + done), /without a result/);
  assert.throws(() => eventsFromSse(toolResult({ output: 'text' }) + done), /match one preceding call/);
  assert.throws(() => eventsFromSse(call + call + done), /repeats a call ID/);
  assert.throws(() => eventsFromSse(call + toolResult({ output: 'text' }) + toolResult({ output: 'again' }) + done), /match one preceding call/);
  assert.throws(() => eventsFromSse(call + toolResult({ name: 'write', output: 'text' }) + done), /name does not match/);
  assert.throws(() => eventsFromSse(call + toolResult({ source_id: 'other', output: 'text' }) + done), /source does not match/);
  assert.throws(() => eventsFromSse(call + toolResult({ output: 'text', error: 'failure' }) + done), /either a successful output or an error/);
  assert.throws(() => eventsFromSse(call + toolResult({ output: 'text', error_code: 'tool_error' }) + done), /requires an error/);
  assert.throws(() => eventsFromSse(call + toolResult({ error: 'failure', error_code: 'wrong' }) + done), /invalid error_code/);
  assert.throws(() => eventsFromSse(call + toolResult({}) + done), /either a successful output or an error/);
  assert.throws(() => eventsFromSse(frame('tool-call', { id: '  ', name: 'read' }) + modelError), /invalid id/);
  const publicCall = frame('tool-call', { id: 'call-1', name: 'read' });
  assert.doesNotThrow(() => eventsFromSse(publicCall + modelError));
  assert.throws(() => eventsFromSse(publicCall + modelError, { requireToolProvenance: true }), /invalid source_id/);
  assert.throws(() => eventsFromSse(frame('tool-call', { id: 'call-1', name: 'read', source_id: 'workspace', arguments: ['file'] }) + modelError), /invalid arguments/);
  const anotherCall = call.replace('call-1', 'call-2');
  const earlierResult = toolResult({ output: 'text' });
  const laterResult = earlierResult.replace('call-1', 'call-2');
  assert.equal(eventsFromSse(call + anotherCall + earlierResult + laterResult + done).length, 5);
  assert.throws(() => eventsFromSse(call + anotherCall + earlierResult + frame('text-delta', { content: 'early' }) + modelError), /before all tool results/);
});

test('checks approval ordering and terminal decisions, including idempotent replay', () => {
  assert.equal(eventsFromSse(call + request + decision('approved') + toolResult({ output: 'text' }) + done).length, 5);
  assert.equal(eventsFromSse(decision('approved') + decision('approved') + done).length, 3);
  assert.equal(eventsFromSse(call + request + decision('denied') + toolResult({ error: 'Denied' }) + done).length, 5);
  assert.throws(() => eventsFromSse(call + request + toolResult({ output: 'text' }) + done), /before its approval/);
  assert.throws(() => eventsFromSse(call + request + decision('denied') + toolResult({ output: 'text' }) + done), /success without approval/);
  assert.throws(() => eventsFromSse(call + request + decision('approved', 'other') + modelError), /actor does not match/);
  assert.throws(() => eventsFromSse(decision('approved') + decision('denied') + modelError), /changes a terminal decision/);
  assert.throws(() => eventsFromSse(decision('pending') + modelError), /decision must be terminal/);
  assert.throws(() => eventsFromSse(request + done), /leaves an approval unresolved/);
  assert.throws(() => eventsFromSse(request + request + modelError), /repeats a request ID/);
  assert.throws(() => eventsFromSse(request.replace('"pending"', '"approved"') + modelError), /status must be pending/);
  assert.throws(() => eventsFromSse(request.replace('2026-12-12T16:05:00Z', '2026-02-29T16:05:00Z') + modelError), /invalid expires_at/);
});

test('requires context notices to be meaningful and earlier than model output', () => {
  const notice = frame('context_notice', { action: 'omitted', omitted_turn_count: 1, message: 'Earlier history was omitted.' });
  const delta = frame('text-delta', { content: 'message' });
  assert.equal(eventsFromSse(notice + delta + done).length, 3);
  assert.throws(() => eventsFromSse(notice + notice + done), /once before model output/);
  assert.throws(() => eventsFromSse(delta + notice + done), /once before model output/);
  assert.throws(() => eventsFromSse(notice.replace('"omitted_turn_count":1', '"omitted_turn_count":0') + done), /invalid omitted_turn_count/);
});

test('accepts canonical message parts, identity, model provenance and additive extensions', () => {
  const message = (role, id, content, fields = {}) => ({ role, id, created_at: time, content, ...fields });
  const summary = { id: 'conversation-1', title: null, created_at: time, updated_at: '2026-12-13T09:00:00+09:00' };
  const userMessage = message('user', 'u1', [
    { type: 'text', text: '', extensions: { example: true } },
    { type: 'image', url: 'data:image/png;base64,AAAA' },
    { type: 'file', url: 'https://example.invalid/document.txt', name: 'document' },
  ]);
  const assistantMessage = message('assistant', 'a1', [
    { type: 'tool_call', id: 'call-1', name: 'read', source_id: 'workspace', arguments: {} },
  ], { model: 'model-1', provider: 'provider-1', extensions: { example: { value: 'data' } } });
  const toolMessage = message('tool', 't1', [{ type: 'tool_result', tool_call_id: 'call-1', result: null }]);
  const detail = { ...summary, messages: [userMessage, assistantMessage, toolMessage] };
  assert.doesNotThrow(() => assertConversationDetail(detail, 'conversation-1'));
  assert.doesNotThrow(() => assertConversationList({ conversations: [summary], total: 1 }));
  assert.throws(() => assertConversationDetail(detail, 'wrong'), /Conversation ID mismatch/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [userMessage, userMessage] }), /repeats a message ID/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [{ ...assistantMessage, provider: undefined }] }), /invalid provider/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [{ ...assistantMessage, role: 'user' }] }), /assistant message/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [{ ...userMessage, role: 'tool' }] }), /incompatible with its role/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [{ ...userMessage, content: [{ type: 'text', text: 'text', other: true }] }] }), /outside extensions/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [{ ...userMessage, content: [{ type: 'file', url: 'document.txt' }] }] }), /invalid url/);
  assert.throws(() => assertConversationDetail({ ...detail, messages: [toolMessage] }), /result does not match a preceding tool call/);
  assert.throws(() => assertConversationList({ conversations: [summary], total: '1' }), /invalid total/);
  assert.throws(() => assertConversationList({ conversations: [summary], total: 0 }), /more conversations than its total/);
  assert.throws(() => assertConversationList({ conversations: [summary], total: 1, offset: -1 }), /invalid offset/);
  assert.throws(() => assertConversationList({ conversations: [summary, summary], total: 2 }), /repeats a conversation ID/);
});
