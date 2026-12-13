const TERMINAL_EVENTS = new Set(['done', 'error']);
const APPROVAL_DECISIONS = new Set(['approved', 'denied', 'cancelled', 'expired']);
const TOOL_ERROR_CODES = new Set(['not_permitted', 'tool_error', 'auth_unavailable']);
const MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = value => typeof value === 'string';
const isIdentifier = value => isString(value) && value.trim().length > 0;
const isInteger = value => Number.isInteger(value);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function requireField(object, key, predicate, label) {
  assert(predicate(object[key]), `${label} has missing or invalid ${key}`);
}

function optionalField(object, key, predicate, label) {
  if (Object.hasOwn(object, key)) requireField(object, key, predicate, label);
}

function isDateTime(value) {
  const parts = isString(value) && /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts.slice(1).map(value => Number(value ?? 0));
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day > 0 && day <= daysInMonth[month - 1] && hour <= 23 && minute <= 59 && second <= 60 &&
    offsetHour <= 23 && offsetMinute <= 59;
}

function assertGatewayError(data, expectedCode) {
  assert(isObject(data), 'Gateway error must be an object');
  requireField(data, 'code', isIdentifier, 'Gateway error');
  requireField(data, 'message', isIdentifier, 'Gateway error');
  if (expectedCode !== undefined) assert(data.code === expectedCode, `expected Gateway error code ${expectedCode}`);
  if (data.code === 'capability_unsupported') requireField(data, 'capability', isIdentifier, 'Gateway error');
  else optionalField(data, 'capability', isIdentifier, 'Gateway error');
}

function assertEventFields(event, data, { requireMessageId, requireToolProvenance }) {
  const label = `SSE ${event}`;
  switch (event) {
    case 'text-delta':
      requireField(data, 'content', isString, label);
      break;
    case 'tool-call':
      requireField(data, 'id', isIdentifier, label);
      requireField(data, 'name', isIdentifier, label);
      // The public SSE schema permits these fields to be absent. A targeted
      // Agent Loop mirror test can also require lossless provenance.
      if (requireToolProvenance) {
        requireField(data, 'source_id', isIdentifier, label);
        requireField(data, 'arguments', isObject, label);
      } else {
        optionalField(data, 'source_id', isIdentifier, label);
        optionalField(data, 'arguments', isObject, label);
      }
      break;
    case 'tool-result': {
      requireField(data, 'id', isIdentifier, label);
      optionalField(data, 'name', isIdentifier, label);
      optionalField(data, 'source_id', isIdentifier, label);
      optionalField(data, 'output', isString, label);
      optionalField(data, 'error', isString, label);
      optionalField(data, 'error_code', value => TOOL_ERROR_CODES.has(value), label);
      const succeeded = Object.hasOwn(data, 'output');
      const failed = Object.hasOwn(data, 'error');
      assert(succeeded !== failed, `${label} must carry either a successful output or an error`);
      assert(failed || !Object.hasOwn(data, 'error_code'), `${label} error_code requires an error`);
      break;
    }
    case 'approval-request':
      requireField(data, 'request_id', isIdentifier, label);
      requireField(data, 'tool_name', isIdentifier, label);
      requireField(data, 'summary', isIdentifier, label);
      requireField(data, 'created_at', isDateTime, label);
      requireField(data, 'expires_at', isDateTime, label);
      assert(data.status === 'pending', `${label} status must be pending`);
      for (const key of ['tool_call_id', 'actor_id', 'correlation_id']) optionalField(data, key, isIdentifier, label);
      break;
    case 'approval-result':
      requireField(data, 'request_id', isIdentifier, label);
      requireField(data, 'decided_at', isDateTime, label);
      assert(APPROVAL_DECISIONS.has(data.decision), `${label} decision must be terminal`);
      for (const key of ['actor_id', 'decided_by', 'correlation_id']) optionalField(data, key, isIdentifier, label);
      optionalField(data, 'reason', isString, label);
      break;
    case 'context_notice':
      assert(data.action === 'omitted' || data.action === 'summarized', `${label} action must be omitted or summarized`);
      requireField(data, 'omitted_turn_count', value => isInteger(value) && value > 0, label);
      requireField(data, 'message', isIdentifier, label);
      break;
    case 'done':
      requireField(data, 'finish_reason', isIdentifier, label);
      if (requireMessageId) requireField(data, 'message_id', isIdentifier, label);
      else optionalField(data, 'message_id', isIdentifier, label);
      optionalField(data, 'usage', isObject, label);
      if (data.usage) {
        for (const key of ['prompt_tokens', 'completion_tokens']) {
          optionalField(data.usage, key, value => isInteger(value) && value >= 0, `${label} usage`);
        }
      }
      break;
    case 'error':
      assertGatewayError(data);
      break;
    default:
      throw new Error('Unknown PAA Gateway SSE event');
  }
}

function readSseFrames(body) {
  assert(isString(body), 'SSE response body must be text');
  const lines = body.replace(/^\uFEFF/, '').split(/\r\n|[\r\n]/);
  let event = '';
  let data = [];
  const frames = [];
  // The split's last item is EOF. A blank line before EOF dispatches the event.
  const tail = lines.pop();
  for (const line of lines) {
    if (line === '') {
      if (data.length) frames.push({ event, contents: data.join('\n') });
      event = '';
      data = [];
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
  }
  assert(!data.length && !event && !/^(?:data|event)(?::|$)/.test(tail), 'SSE stream ended with an incomplete event');
  return frames;
}

function eventsFromSse(body, { expectedFinalEvent, requireMessageId = false, requireToolProvenance = false } = {}) {
  if (expectedFinalEvent !== undefined) {
    assert(TERMINAL_EVENTS.has(expectedFinalEvent), 'expectedFinalEvent must be done or error');
  }
  const events = [];
  const toolCalls = new Map();
  const toolResults = new Set();
  const approvalRequests = new Map();
  const approvalDecisions = new Map();
  let contextNotice = false;
  let modelOutput = false;
  let collectingToolResults = false;
  let terminal;
  for (const { event, contents } of readSseFrames(body)) {
    assert(!terminal, 'SSE events follow the terminal event');
    assert(event, 'SSE frame lacks event name');
    let data;
    try { data = JSON.parse(contents); } catch { throw new Error('SSE frame has invalid JSON'); }
    assert(isObject(data) && data._event_type === event, 'SSE frame lacks matching _event_type');
    assertEventFields(event, data, { requireMessageId, requireToolProvenance });

    if (event === 'context_notice') {
      assert(!contextNotice && !modelOutput, 'SSE context_notice must appear once before model output');
      contextNotice = true;
    }
    if (event === 'text-delta' || event === 'tool-call' || event === 'tool-result') modelOutput = true;
    if (collectingToolResults && (event === 'text-delta' || event === 'tool-call')) {
      throw new Error('SSE model output resumed before all tool results arrived');
    }
    if (event === 'tool-call') {
      assert(!toolCalls.has(data.id), 'SSE tool-call repeats a call ID');
      for (const approval of approvalRequests.values()) {
        if (approval.tool_call_id === data.id) assert(approval.tool_name === data.name, 'SSE approval-request tool name does not match its call');
      }
      toolCalls.set(data.id, data);
    }
    if (event === 'tool-result') {
      const call = toolCalls.get(data.id);
      assert(call && !toolResults.has(data.id), 'SSE tool-result must match one preceding call');
      if (data.name !== undefined) assert(data.name === call.name, 'SSE tool-result name does not match its call');
      if (data.source_id !== undefined && call.source_id !== undefined) {
        assert(data.source_id === call.source_id, 'SSE tool-result source does not match its call');
      }
      for (const approval of approvalRequests.values()) {
        if (approval.tool_call_id !== data.id) continue;
        const decision = approvalDecisions.get(approval.request_id);
        assert(decision, 'SSE tool-result arrived before its approval was decided');
        assert(decision === 'approved' || !Object.hasOwn(data, 'output'), 'SSE tool-result reports success without approval');
      }
      toolResults.add(data.id);
      collectingToolResults = toolResults.size !== toolCalls.size;
    }
    if (event === 'approval-request') {
      assert(!approvalRequests.has(data.request_id) && !approvalDecisions.has(data.request_id), 'SSE approval-request repeats a request ID');
      if (data.tool_call_id !== undefined) {
        assert(!toolResults.has(data.tool_call_id), 'SSE approval-request arrived after its tool result');
        const call = toolCalls.get(data.tool_call_id);
        if (call) assert(data.tool_name === call.name, 'SSE approval-request tool name does not match its call');
      }
      approvalRequests.set(data.request_id, data);
    }
    if (event === 'approval-result') {
      const earlier = approvalDecisions.get(data.request_id);
      assert(earlier === undefined || earlier === data.decision, 'SSE approval-result changes a terminal decision');
      const pending = approvalRequests.get(data.request_id);
      if (pending?.actor_id && data.actor_id) {
        assert(pending.actor_id === data.actor_id, 'SSE approval-result actor does not match its request');
      }
      approvalDecisions.set(data.request_id, data.decision);
    }
    if (TERMINAL_EVENTS.has(event)) terminal = event;
    events.push({ event, data });
  }
  assert(terminal, 'SSE stream lacks a terminal done or error event');
  if (expectedFinalEvent) assert(terminal === expectedFinalEvent, `SSE expected terminal ${expectedFinalEvent}, got ${terminal}`);
  if (terminal === 'done') {
    assert(toolCalls.size === toolResults.size, 'SSE done leaves a tool call without a result');
    assert([...approvalRequests.keys()].every(id => approvalDecisions.has(id)), 'SSE done leaves an approval unresolved');
  }
  return events;
}

function assertConversationSummary(value, label) {
  assert(isObject(value), `${label} must be an object`);
  requireField(value, 'id', isIdentifier, label);
  requireField(value, 'created_at', isDateTime, label);
  requireField(value, 'updated_at', isDateTime, label);
  optionalField(value, 'title', title => title === null || isString(title), label);
}

function assertConversationList(value) {
  assert(isObject(value), 'Conversation list must be an object');
  requireField(value, 'conversations', Array.isArray, 'Conversation list');
  requireField(value, 'total', count => isInteger(count) && count >= 0, 'Conversation list');
  optionalField(value, 'limit', count => isInteger(count) && count >= 1, 'Conversation list');
  optionalField(value, 'offset', count => isInteger(count) && count >= 0, 'Conversation list');
  assert(value.conversations.length <= value.total, 'Conversation list contains more conversations than its total');
  if (value.limit !== undefined) {
    assert(value.conversations.length <= value.limit, 'Conversation list exceeds its stated limit');
  }
  const ids = new Set();
  for (const conversation of value.conversations) {
    assertConversationSummary(conversation, 'Conversation summary');
    optionalField(conversation, 'message_count', count => isInteger(count) && count >= 0, 'Conversation summary');
    assert(!ids.has(conversation.id), 'Conversation list repeats a conversation ID');
    ids.add(conversation.id);
  }
}

function assertContentPart(part, role) {
  assert(isObject(part), 'Message content part must be an object');
  assert((part.type === 'tool_result') === (role === 'tool'), 'Message content part is incompatible with its role');
  const label = 'Message content part';
  let fields;
  switch (part.type) {
    case 'text':
      requireField(part, 'text', isString, label);
      fields = ['text'];
      break;
    case 'image':
    case 'file':
      requireField(part, 'url', value => isString(value) && !/\s/.test(value) && URL.canParse(value), label);
      optionalField(part, 'mime_type', isString, label);
      fields = ['url', 'mime_type'];
      if (part.type === 'file') {
        optionalField(part, 'name', isString, label);
        fields.push('name');
      }
      break;
    case 'tool_call':
      assert(role === 'assistant', 'Tool call content must be in an assistant message');
      for (const key of ['id', 'name', 'source_id']) requireField(part, key, isIdentifier, label);
      requireField(part, 'arguments', isObject, label);
      fields = ['id', 'name', 'source_id', 'arguments'];
      break;
    case 'tool_result':
      requireField(part, 'tool_call_id', isIdentifier, label);
      assert(Object.hasOwn(part, 'result'), 'Tool result content is missing result');
      optionalField(part, 'is_error', value => typeof value === 'boolean', label);
      fields = ['tool_call_id', 'result', 'is_error'];
      break;
    default:
      throw new Error('Unknown PAA message content part');
  }
  optionalField(part, 'extensions', isObject, label);
  assert(Object.keys(part).every(key => key === 'type' || key === 'extensions' || fields.includes(key)),
    'Message content part has an unsupported field outside extensions');
}

function assertConversationDetail(value, expectedId) {
  assertConversationSummary(value, 'Conversation detail');
  if (expectedId !== undefined) assert(value.id === expectedId, 'Conversation ID mismatch');
  requireField(value, 'messages', Array.isArray, 'Conversation detail');
  const ids = new Set();
  const pendingCalls = new Set();
  for (const message of value.messages) {
    assert(isObject(message), 'Conversation message must be an object');
    requireField(message, 'id', isIdentifier, 'Conversation message');
    requireField(message, 'created_at', isDateTime, 'Conversation message');
    assert(!ids.has(message.id), 'Conversation detail repeats a message ID');
    ids.add(message.id);
    assert(MESSAGE_ROLES.has(message.role), 'Conversation message has an invalid role');
    requireField(message, 'content', content => Array.isArray(content) && content.length > 0, 'Conversation message');
    optionalField(message, 'extensions', isObject, 'Conversation message');
    optionalField(message, 'metadata', isObject, 'Conversation message');
    if (message.role === 'assistant') {
      requireField(message, 'model', isIdentifier, 'Assistant message');
      requireField(message, 'provider', isIdentifier, 'Assistant message');
    }
    for (const part of message.content) {
      assertContentPart(part, message.role);
      if (part.type === 'tool_call') pendingCalls.add(part.id);
      if (part.type === 'tool_result') {
        assert(pendingCalls.delete(part.tool_call_id), 'Saved tool result does not match a preceding tool call');
      }
    }
  }
}

module.exports = { eventsFromSse, assertConversationDetail, assertConversationList, assertGatewayError };
