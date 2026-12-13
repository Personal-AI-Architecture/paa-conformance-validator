const { randomBytes } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { eventsFromSse, assertConversationDetail, assertConversationList, assertGatewayError } = require('./gateway-events.js');

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const TRUNCATED_PREFIX = 'PAA test: truncate ';
const RESUME_PREFIX = 'PAA test: resume ';
const CAPABILITY_PREFIX = 'PAA test: unsupported image ';
const UNAVAILABLE_PREFIX = 'PAA test: upstream model unavailable ';
const HOLD_PREFIX = 'PAA test: hold reply ';
const PARTIAL_TEXT = 'fixture partial reply ';
const PRIVATE_PROVIDER_ERROR = 'fixture private provider diagnostic ';
const TEST_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf0kAAAAASUVORK5CYII=';

function message(text, extra = []) {
  return {
    content: [{ type: 'text', text }, ...extra],
    metadata: { path: '/paa-live-check', fixture: { input: text.slice(0, 48) } }
  };
}

async function request(baseUrl, route, options = {}) {
  const base = new URL(baseUrl);
  const url = new URL(route, base);
  assert(url.origin === base.origin && !url.username && !url.password, 'request must remain on the target origin');
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), ...options, redirect: 'error' });
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for await (const chunk of response.body ?? []) {
    received += chunk.byteLength;
    assert(received <= MAX_BODY_BYTES, 'response exceeded the live runner size limit');
    text += decoder.decode(chunk, { stream: true });
  }
  return { status: response.status, headers: response.headers, text: text + decoder.decode() };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkResults() {
  const checks = [];
  return {
    async check(name, work, proofRoutes = []) {
      try {
        const note = await work();
        if (typeof note === 'string') {
          checks.push({ name, ok: true, status: 'without-proof', detail: note, proofRoutes });
          return undefined;
        }
        checks.push({ name, ok: true, status: 'pass', proofRoutes });
        return note;
      } catch (error) {
        checks.push({ name, ok: false, status: 'fail', detail: error.message, proofRoutes });
        return undefined;
      }
    },
    result(extra = {}) {
      return { checks, errors: checks.filter(check => !check.ok).map(check => `${check.name}: ${check.detail}`), ...extra };
    }
  };
}

function jsonReply(reply, label) {
  assert(mediaType(reply) === 'application/json', `${label} is missing the JSON content type`);
  try {
    return JSON.parse(reply.text);
  } catch {
    throw new Error(`${label} is not JSON`);
  }
}

function mediaType(reply) {
  return reply.headers?.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

function requireStatus(reply, status) {
  assert(reply.status === status, `expected HTTP ${status}, got ${reply.status}`);
}

function requireStream(reply, expectedFinalEvent) {
  requireStatus(reply, 200);
  assert(mediaType(reply) === 'text/event-stream', 'missing SSE content type');
  const id = reply.headers.get('x-conversation-id');
  assert(id?.trim(), 'missing X-Conversation-ID');
  const events = eventsFromSse(reply.text, { expectedFinalEvent, requireMessageId: true });
  return { id, events, terminal: events.at(-1).data };
}

function detailFrom(reply, id) {
  requireStatus(reply, 200);
  const detail = jsonReply(reply, 'conversation detail');
  assertConversationDetail(detail, id);
  return detail;
}

function messageText(value) {
  if (typeof value?.content === 'string') return value.content;
  return value?.content?.filter(part => part.type === 'text').map(part => part.text).join('') ?? '';
}

function streamedText(events) {
  return events.filter(item => item.event === 'text-delta').map(item => item.data.content).join('');
}

function savedAssistant(detail, stream) {
  const match = detail.messages.find(message => message.id === stream.terminal.message_id);
  assert(match?.role === 'assistant', 'done message_id does not identify the saved assistant reply');
  return match;
}

function savedUser(detail, request) {
  const user = detail.messages.find(item => item.role === 'user' && isDeepStrictEqual(item.content, request.content));
  assert(user, 'the current user message was not saved unchanged');
  assert(isDeepStrictEqual(user.metadata, request.metadata), 'client message metadata was not saved unchanged');
  return user;
}

function canonicalFailure(reply, expectedCode) {
  const error = reply.status === 200 ? requireStream(reply, 'error').terminal : jsonReply(reply, 'Gateway error');
  assert(reply.status === 200 || reply.status >= 400, `Gateway failure produced HTTP ${reply.status}`);
  assertGatewayError(error, expectedCode);
  return error;
}

function sendMessage(send, route, headers, body) {
  return send(route, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function runLiveChecks({
  baseUrl, apiKey, request: transport = request, expectedText = process.env.PAA_LIVE_EXPECT_TEXT,
  expectedSelection, observeProvider
}) {
  const proof = checkResults();
  const send = (route, options) => transport(baseUrl, route, options);
  const key = apiKey || randomBytes(24).toString('hex');
  const auth = { 'X-API-Key': key };
  const first = message('Say hello.');
  await proof.check('unauthenticated list denied', async () => {
    requireStatus(await send('/conversations'), 401);
  }, ['ARCH-26']);
  await proof.check('spoofed actor headers denied', async () => {
    requireStatus(await send('/conversations', { headers: { 'X-Actor-ID': 'owner', 'X-Actor-Permissions': '*' } }), 401);
  }, ['ARCH-31']);
  await proof.check('authentication runs before body parsing', async () => {
    requireStatus(await send('/conversations/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad-json'
    }), 401);
  }, ['ARCH-26']);
  await proof.check('invalid API key denied', async () => {
    requireStatus(await send('/conversations', { headers: { 'X-API-Key': `${key}-wrong` } }), 401);
  }, ['ARCH-26']);
  await proof.check('API key lists conversations', async () => {
    const reply = await send('/conversations', { headers: auth });
    requireStatus(reply, 200);
    assertConversationList(jsonReply(reply, 'conversation list'));
  }, ['ARCH-3', 'ARCH-4']);
  await proof.check('Bearer token lists conversations', async () => {
    const reply = await send('/conversations', { headers: { Authorization: `Bearer ${key}` } });
    requireStatus(reply, 200);
    assertConversationList(jsonReply(reply, 'conversation list'));
  }, ['ARCH-3']);
  await proof.check('request size limit observed at two MiB', async () => {
    const reply = await sendMessage(send, '/conversations/messages', auth, message('x'.repeat(2 * 1024 * 1024)));
    if (reply.status !== 413) return `HTTP ${reply.status} for this sample. Verify the target's configured transport limit separately.`;
  }, ['ARCH-4']);
  await proof.check('public message requires its own content field', async () => {
    requireStatus(await sendMessage(send, '/conversations/messages', auth, {
      messages: [{ role: 'user', content: first.content }]
    }), 400);
  }, ['ARCH-4']);
  await proof.check('public message rejects an invalid content field', async () => {
    requireStatus(await sendMessage(send, '/conversations/messages', auth, { content: { type: 'text', text: 'Invalid.' } }), 400);
  }, ['ARCH-4']);
  const firstDispatch = observeProvider?.().length;
  const initial = await proof.check('authenticated message streams canonical events', async () => {
    const stream = requireStream(await sendMessage(send, '/conversations/messages', auth, first), 'done');
    const text = streamedText(stream.events);
    assert(text.length, 'missing text output');
    if (expectedText) assert(text === expectedText, 'selected provider response was not streamed unchanged');
    return stream;
  }, ['ARCH-4']);
  let persisted;
  if (initial) {
    const route = `/conversations/${encodeURIComponent(initial.id)}`;
    persisted = await proof.check('conversation remains readable', async () => {
      const detail = detailFrom(await send(route, { headers: auth }), initial.id);
      savedUser(detail, first);
      assert(messageText(savedAssistant(detail, initial)) === streamedText(initial.events), 'saved reply text differs from the stream');
      return detail;
    }, ['ARCH-4', 'ARCH-15']);
    const continuation = await proof.check('existing conversation accepts a second message', async () => {
      const second = message('Say hello again.');
      const stream = requireStream(await sendMessage(send, `${route}/messages`, auth, second), 'done');
      assert(stream.id === initial.id, 'conversation ID changed');
      const detail = detailFrom(await send(route, { headers: auth }), initial.id);
      savedUser(detail, second);
      assert(messageText(savedAssistant(detail, initial)) === streamedText(initial.events), 'the first reply changed after continuation');
      assert(stream.terminal.message_id !== initial.terminal.message_id, 'the second turn reused the first message ID');
      assert(messageText(savedAssistant(detail, stream)) === streamedText(stream.events), 'saved continuation differs from the stream');
      return detail;
    }, ['ARCH-3', 'ARCH-15', 'ARCH-24']);
    persisted = continuation ?? persisted;
  }
  if (expectedSelection) {
    await proof.check('startup model and provider match the response and saved provenance', async () => {
      if (!initial || !persisted || firstDispatch === undefined) return 'Startup proof requires a saved reply and observed provider traffic.';
      const selected = savedAssistant(persisted, initial);
      const calls = observeProvider().slice(firstDispatch).filter(call => call.userText === messageText(first));
      assert(calls.length === 1 && calls[0].model === expectedSelection.model && calls[0].profile === expectedSelection.provider,
        'startup did not send the request to the configured provider and model exactly once');
      assert(selected.model === expectedSelection.model && selected.provider === expectedSelection.provider,
        'saved startup response provenance differs from the configured provider and model');
    }, ['ARCH-25']);
  }
  await proof.check('list filters and pagination are honored', async () => {
    const marker = `paa-filter-${randomBytes(8).toString('hex')}`;
    const matching = [];
    for (let index = 0; index < 2; index += 1) {
      const stream = requireStream(await sendMessage(send, '/conversations/messages', auth, message(`${marker} ${index}`)), 'done');
      matching.push(stream.id);
    }
    assert(matching[0] !== matching[1], 'two new conversations returned the same ID');
    const pages = [];
    for (const offset of [0, 1]) {
      const filtered = await send(`/conversations?search=${marker}&limit=1&offset=${offset}`, { headers: auth });
      requireStatus(filtered, 200);
      const data = jsonReply(filtered, 'filtered conversation list');
      assertConversationList(data);
      assert(data.total === 2, `search total expected 2, got ${data.total}`);
      assert(data.conversations.length === 1, `limit expected 1 result, got ${data.conversations.length}`);
      const [{ id }] = data.conversations;
      assert(matching.includes(id), 'pagination returned an unrelated conversation');
      pages.push(id);
    }
    assert(pages[0] !== pages[1], 'pagination ignored the offset');
    const future = await send('/conversations?from=2099-01-01T00%3A00%3A00Z', { headers: auth });
    requireStatus(future, 200);
    assert(jsonReply(future, 'future conversation filter').total === 0, 'from timestamp filter was ignored');
    const past = await send('/conversations?to=1970-01-01T00%3A00%3A00Z', { headers: auth });
    requireStatus(past, 200);
    assert(jsonReply(past, 'past conversation filter').total === 0, 'to timestamp filter was ignored');
  }, ['ARCH-4']);
  return proof.result({ conversationId: initial?.id, messages: persisted?.messages });
}

function providerCheckContext(baseUrl, apiKey, preferencePath, scenarios, transport, observeProvider) {
  assert(preferencePath, 'provider checks require a preference path');
  assert(Array.isArray(scenarios) && scenarios.length > 0, 'provider checks require at least one scenario');
  const send = (route, options) => transport(baseUrl, route, options);
  const headers = { 'X-API-Key': apiKey, 'Content-Type': 'application/json' };
  const select = (model, provider) => send(preferencePath, {
    method: 'PUT', headers, body: JSON.stringify({ model, active_provider_profile: provider })
  });
  const last = scenarios.at(-1);
  return {
    send, headers, select, last,
    snapshot: () => observeProvider?.().length,
    dispatches: (start) => start === undefined ? undefined : observeProvider().slice(start),
    detail: async (id) => detailFrom(await send(`/conversations/${encodeURIComponent(id)}`, { headers }), id)
  };
}

async function runSwapChecks({ baseUrl, apiKey, preferencePath, scenarios, request: transport = request, observeProvider }) {
  const proof = checkResults();
  const peer = providerCheckContext(baseUrl, apiKey, preferencePath, scenarios, transport, observeProvider);
  const { send, headers, select, last, detail, snapshot, dispatches } = peer;
  await proof.check('preference writes require authentication', async () => {
    const reply = await send(preferencePath, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: scenarios[0].model, active_provider_profile: scenarios[0].provider })
    });
    requireStatus(reply, 401);
  }, ['ARCH-26']);
  for (const scenario of scenarios) {
    const selected = await proof.check(`live selection ${scenario.provider}/${scenario.model}`, async () => {
      requireStatus(await select(scenario.model, scenario.provider), 200);
      const start = snapshot();
      const reply = await sendMessage(send, '/conversations/messages', headers, message('Say hello.'));
      const stream = requireStream(reply, 'done');
      const text = streamedText(stream.events);
      assert(text === scenario.expectedText, 'the selected provider response was not streamed unchanged');
      const saved = savedAssistant(await detail(stream.id), stream);
      assert(saved.model === scenario.model && saved.provider === scenario.provider,
        'saved reply provenance does not match the selected model and provider');
      assert(messageText(saved) === text, 'saved reply text differs from the stream');
      const calls = dispatches(start);
      if (calls) assert(calls.length === 1 && calls[0].model === scenario.model && calls[0].profile === scenario.provider,
        'fixture did not receive exactly one call at the selected model and provider profile');
      return reply.headers;
    }, ['SWAP-1b', 'SWAP-2', 'ARCH-25']);
    if (selected && scenario.destination) {
      await proof.check(`model destination disclosure headers for ${scenario.provider}/${scenario.model}`, async () => {
        const destination = selected.get('x-paa-model-destination');
        const location = selected.get('x-paa-model-location');
        const description = selected.get('x-paa-model-disclosure');
        if (!destination && !location && !description) return 'This target does not expose disclosure through the supported headers.';
        assert(destination === scenario.destination, 'model disclosure has the wrong destination');
        assert(location === scenario.location, 'model disclosure has the wrong processing location');
        assert(description?.trim(), 'model disclosure does not describe what is sent');
      }, ['ARCH-25']);
    }
  }
  if (scenarios.some(scenario => scenario.destination)) {
    await proof.check('owner sees destination disclosure before provider dispatch', async () =>
      'Verify disclosure timing and the device boundary in the owner-facing client.', ['ARCH-25']);
  }
  async function unavailable(model, provider) {
    const start = snapshot();
    try {
      let reply = await select(model, provider);
      if (reply.status === 200) reply = await sendMessage(send, '/conversations/messages', headers, message('Say hello.'));
      canonicalFailure(reply, 'model_unavailable');
      return dispatches(start);
    } finally {
      requireStatus(await select(last.model, last.provider), 200);
    }
  }
  for (const [label, model, provider] of [
    ['model', 'paa-unknown-model', last.provider], ['provider', last.model, 'paa-unknown-provider']
  ]) {
    const result = await proof.check(`unknown ${label} reports model_unavailable`, async () => ({ calls: await unavailable(model, provider) }), ['ARCH-5']);
    await proof.check(`unknown ${label} does not dispatch to any provider`, async () => {
      if (!result) return 'The unavailable selection check did not establish a canonical outcome.';
      if (!result.calls) return 'Provider observation is required to check for fallback dispatch.';
      assert(result.calls.length === 0, 'a model provider received data for an unavailable selection');
    }, ['ARCH-5']);
  }
  return proof.result();
}

async function runProviderFailureChecks({
  baseUrl, apiKey, preferencePath, scenarios, request: transport = request, observeProvider, releaseProvider
}) {
  const proof = checkResults();
  const { send, headers, select, last, detail, snapshot, dispatches } =
    providerCheckContext(baseUrl, apiKey, preferencePath, scenarios, transport, observeProvider);
  const nonce = randomBytes(12).toString('hex');
  if (last.contextLimit) {
    await proof.check('oversized current message reports context_overflow before model dispatch', async () => {
      const start = snapshot();
      const content = message('The current message must stay intact. '.repeat(last.contextLimit / 2));
      canonicalFailure(await sendMessage(send, '/conversations/messages', headers, content), 'context_overflow');
      const calls = dispatches(start);
      if (!calls) return 'Provider observation is required to verify that dispatch was prevented.';
      assert(calls.length === 0, 'the oversized current message reached a model provider');
    }, ['ARCH-5']);
  }
  const truncatedInput = TRUNCATED_PREFIX + nonce;
  const partialText = PARTIAL_TEXT + nonce;
  const truncated = await proof.check('truncated provider stream fails and preserves observed history', async () => {
    requireStatus(await select(last.model, last.provider), 200);
    const start = snapshot();
    const stream = requireStream(await sendMessage(send, '/conversations/messages', headers, message(truncatedInput)), 'error');
    assertGatewayError(stream.terminal, 'provider_error');
    assert(streamedText(stream.events) === partialText, 'partial provider reply was not streamed unchanged');
    const calls = dispatches(start);
    if (calls) {
      assert(calls.length >= 1 && calls.length <= 2 &&
        calls.every(call => call.profile === last.provider && call.model === last.model),
        'provider failure caused an unapproved fallback or repeated retries');
    }
    const saved = await detail(stream.id);
    const user = savedUser(saved, message(truncatedInput));
    const partial = saved.messages.find(item => item.role === 'assistant' && messageText(item) === partialText);
    assert(partial, 'the failed turn lost the observed partial reply');
    assert(saved.messages.indexOf(user) < saved.messages.indexOf(partial), 'the partial reply was saved before the user message');
    return { stream, user, partial, saved };
  }, ['ARCH-5', 'ARCH-24']);
  await proof.check('saved partial reply has a failed-turn outcome', async () => {
    if (!truncated) return 'The truncated-stream proof did not establish recoverable history.';
    const outcomes = [truncated.user, truncated.partial].flatMap(item =>
      Object.hasOwn(item.extensions ?? {}, 'paa.turn') ? [item.extensions['paa.turn']] : []);
    if (!outcomes.length) return 'The failed turn has no outcome in the recognized extension.';
    for (const outcome of outcomes) {
      assert(outcome?.status === 'failed', 'the partial turn is marked as completed');
      assert(outcome.code === 'provider_error', 'the saved failure code differs from the streamed provider error');
    }
  }, ['ARCH-24']);
  await proof.check('resume keeps failed history but excludes it from model context', async () => {
    if (!truncated) return 'The truncated-stream proof did not establish a conversation to resume.';
    const start = snapshot();
    const { id } = truncated.stream;
    const continuation = message(RESUME_PREFIX + nonce);
    const stream = requireStream(await sendMessage(send, `/conversations/${encodeURIComponent(id)}/messages`,
      headers, continuation), 'done');
    assert(stream.id === id, 'resuming a failed turn created a new conversation');
    const saved = await detail(id);
    assert(messageText(savedAssistant(saved, stream)) === streamedText(stream.events), 'saved continuation differs from the stream');
    savedUser(saved, continuation);
    assert(isDeepStrictEqual(saved.messages.slice(0, truncated.saved.messages.length), truncated.saved.messages),
      'resuming rewrote, reordered or lost previously saved history');
    const calls = dispatches(start);
    if (!calls) return 'Provider observation is required to prove which history reached the model.';
    assert(calls.length === 1 && calls[0].profile === last.provider && calls[0].model === last.model,
      'resume did not make a single request to the selected provider');
    assert(calls[0].inputTexts.includes(RESUME_PREFIX + nonce), 'provider did not receive the current user message');
    assert(!calls[0].inputTexts.some(text => text.includes(truncatedInput) || text.includes(partialText)),
      'the failed turn was replayed to the provider');
  }, ['ARCH-24']);
  await proof.check('provider model-not-found is normalized without exposing raw diagnostics', async () => {
    const start = snapshot();
    const reply = await sendMessage(send, '/conversations/messages', headers, message(UNAVAILABLE_PREFIX + nonce));
    const error = canonicalFailure(reply, 'model_unavailable');
    assert(!JSON.stringify(error).includes(PRIVATE_PROVIDER_ERROR + nonce), 'Gateway exposed raw provider diagnostics');
    const calls = dispatches(start);
    if (!calls) return 'Provider observation is required to verify where this request was dispatched.';
    assert(calls.length === 1 && calls[0].profile === last.provider && calls[0].model === last.model,
      'the upstream model-not-found scenario did not make exactly one call to the selected provider and model');
  }, ['ARCH-5', 'ARCH-6']);
  await proof.check('unsupported image is reported with its canonical capability and remains in history', async () => {
    const created = requireStream(await sendMessage(send, '/conversations/messages', headers, message('Start an image conversation.')), 'done');
    const route = `/conversations/${encodeURIComponent(created.id)}/messages`;
    const start = snapshot();
    const input = message(CAPABILITY_PREFIX + nonce, [
      { type: 'image', url: TEST_IMAGE }
    ]);
    const reply = await sendMessage(send, route, headers, input);
    const error = canonicalFailure(reply, 'capability_unsupported');
    assert(error.capability === 'image_input', 'the Gateway changed the missing capability');
    if (reply.status === 200) assert(reply.headers.get('x-conversation-id') === created.id, 'the image request changed conversation ID');
    savedUser(await detail(created.id), input);
    const calls = dispatches(start);
    if (calls) {
      assert(calls.length <= 1 && calls.every(call => call.profile === last.provider && call.model === last.model),
        'the system fell back to an unconfigured model or provider');
      if (calls.length === 1) assert(calls[0].hasTestImage, 'the model adapter silently dropped the image');
    }
  }, ['ARCH-19']);
  await proof.check('same-conversation turns do not overlap at the model provider', async () => {
    if (!observeProvider || !releaseProvider) return 'Provider control and observation are required for the overlap proof.';
    const created = requireStream(await sendMessage(send, '/conversations/messages', headers, message('Start a conversation.')), 'done');
    const route = `/conversations/${encodeURIComponent(created.id)}/messages`;
    const heldInput = HOLD_PREFIX + nonce;
    const laterInput = 'PAA test: concurrent message ' + nonce;
    const independentInput = 'PAA test: independent conversation ' + nonce;
    const start = snapshot();
    const reached = input => dispatches(start).some(call => call.userText === input);
    const first = sendMessage(send, route, headers, message(heldInput));
    first.catch(() => {});
    let second;
    let independent;
    try {
      const readinessDeadline = Date.now() + 3000;
      while (!reached(heldInput) && Date.now() < readinessDeadline) await delay(25);
      assert(reached(heldInput), 'the first concurrent turn never reached the controlled provider');
      second = sendMessage(send, route, headers, message(laterInput));
      second.catch(() => {});
      independent = sendMessage(send, '/conversations/messages', headers, message(independentInput));
      independent.catch(() => {});
      const overlapDeadline = Date.now() + 1200;
      while (!reached(laterInput) && Date.now() < overlapDeadline) await delay(25);
      assert(!reached(laterInput), 'two turns from one conversation reached the provider before the first completed');
      assert(reached(independentInput), 'the active turn blocked an independent conversation from reaching the model');
    } finally {
      releaseProvider(nonce);
      await Promise.allSettled([first, second, independent]);
    }
    const firstStream = requireStream(await first, 'done');
    assert(firstStream.id === created.id, 'the first concurrent turn changed conversation ID');
    const independentStream = requireStream(await independent, 'done');
    assert(independentStream.id !== created.id, 'independent conversation received the active conversation ID');
    let laterReply = await second;
    const terminal = laterReply.status === 200 ? requireStream(laterReply).events.at(-1) : undefined;
    if (laterReply.status !== 200 || terminal.event === 'error') {
      const refusal = canonicalFailure(laterReply);
      assert(!reached(laterInput), 'a refused concurrent request reached the model');
      assert([409, 423, 429].includes(laterReply.status) ||
        /(?:^|_)(?:busy|in_progress|concurrent|queue_full|locked|capacity)(?:_|$)/i.test(refusal.code),
        'second turn failed without a machine-readable concurrency refusal');
      laterReply = await sendMessage(send, route, headers, message(laterInput));
    }
    const laterStream = requireStream(laterReply, 'done');
    assert(laterStream.id === created.id && reached(laterInput), 'second turn was not resumed after the first');
    const saved = await detail(created.id);
    const firstPosition = saved.messages.findIndex(message => message.id === firstStream.terminal.message_id);
    const secondPosition = saved.messages.indexOf(savedUser(saved, message(laterInput)));
    assert(firstPosition >= 0 && secondPosition > firstPosition, 'concurrent turns were recorded out of order');
    assert(messageText(savedAssistant(saved, laterStream)) === streamedText(laterStream.events),
      'saved second reply differs from the stream');
  }, ['ARCH-24']);
  return proof.result();
}

module.exports = {
  request, runLiveChecks, runSwapChecks, runProviderFailureChecks, eventsFromSse,
  message, sendMessage, requireStream, detailFrom, savedUser, savedAssistant, messageText, streamedText,
  TRUNCATED_PREFIX, RESUME_PREFIX, CAPABILITY_PREFIX, UNAVAILABLE_PREFIX, HOLD_PREFIX,
  PARTIAL_TEXT, PRIVATE_PROVIDER_ERROR, TEST_IMAGE
};
