const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runSwapChecks, runProviderFailureChecks, TRUNCATED_PREFIX, HOLD_PREFIX } = require('../lib/live.js');
const { createProviderFixture } = require('./fixtures/openai-provider.js');

const scenario = {
  model: 'fixture-model', provider: 'fixture-profile', expectedText: 'fixture reply',
  destination: 'http://example.test:8080', location: 'remote'
};
const options = {
  baseUrl: 'http://127.0.0.1:8088', apiKey: 'synthetic-token',
  preferencePath: '/owner/preferences', scenarios: [scenario]
};
const timestamp = '2026-01-01T00:00:00Z';
const jsonHeaders = new Headers({ 'Content-Type': 'application/json' });
const goodEvent = `event: text-delta\ndata: {"_event_type":"text-delta","content":"fixture reply"}\n\n`;
const doneEvent = `event: done\ndata: {"_event_type":"done","message_id":"reply-1","finish_reason":"stop"}\n\n`;

function fixtureTransport(overrides = {}) {
  let preference;
  let observations = [];
  return {
    observeProvider: () => observations.slice(),
    async request(_base, route, settings) {
      if (route === '/owner/preferences') {
        if (!settings.headers['X-API-Key']) return { status: 401 };
        preference = JSON.parse(settings.body);
        return { status: 200, text: '{}' };
      }
      if (route === '/conversations/messages') {
        if (preference.model === 'paa-unknown-model' || preference.active_provider_profile === 'paa-unknown-provider') {
          if (overrides.fallback) observations.push({ model: scenario.model, profile: scenario.provider });
          const code = overrides.errorCode ?? 'model_unavailable';
          return { status: 503, headers: jsonHeaders, text: JSON.stringify({ code, message: 'The selected model is unavailable.' }) };
        }
        observations.push({ model: scenario.model, profile: scenario.provider });
        return { status: 200, headers: new Headers({
          'Content-Type': 'text/event-stream', 'X-Conversation-ID': 'chat-1',
          ...(overrides.disclosure ? {
            'X-PAA-Model-Destination': scenario.destination, 'X-PAA-Model-Location': scenario.location,
            'X-PAA-Model-Disclosure': 'The remote model sees your current message and selected conversation history.'
          } : {})
        }), text: goodEvent + (overrides.terminal ?? doneEvent) };
      }
      assert.equal(route, '/conversations/chat-1');
      return { status: 200, headers: jsonHeaders, text: JSON.stringify({
        id: 'chat-1', created_at: timestamp, updated_at: timestamp,
        messages: [{
          id: overrides.messageId ?? 'reply-1', role: 'assistant', created_at: timestamp,
          model: scenario.model, provider: scenario.provider, content: [{ type: 'text', text: 'fixture reply' }]
        }]
      }) };
    }
  };
}

test('validated provider selection matches its terminal event, stored reply and exact observed destination', async () => {
  const result = await runSwapChecks({ ...options, ...fixtureTransport({ disclosure: true }) });
  assert.deepEqual(result.errors, []);
  assert.equal(result.checks.find(check => /disclosure headers/.test(check.name)).status, 'pass');
  assert.equal(result.checks.find(check => /before provider dispatch/.test(check.name)).status, 'without-proof');
});

test('provider swap fails missing completion, wrong saved ID, generic selection errors and hidden fallbacks', async () => {
  const result = await runSwapChecks({ ...options, ...fixtureTransport({ terminal: '', errorCode: 'storage_error' }) });
  assert.ok(result.errors.some(error => /terminal/.test(error)));
  assert.equal(result.errors.filter(error => /expected Gateway error code model_unavailable/.test(error)).length, 2);
  const saved = await runSwapChecks({ ...options, ...fixtureTransport({ messageId: 'unrelated', fallback: true }) });
  assert.ok(saved.errors.some(error => /saved assistant reply/.test(error)));
  assert.equal(saved.errors.filter(error => /received data for an unavailable selection/.test(error)).length, 2);
});

test('provider reports a missing disclosure separately from a passing model selection', async () => {
  const result = await runSwapChecks({ ...options, ...fixtureTransport() });
  assert.deepEqual(result.errors, []);
  assert.equal(result.checks.find(check => /model destination disclosure/.test(check.name)).status, 'without-proof');
});

test('a concurrent turn may return a conflict and succeed after the active turn, but a storage failure does not prove it', async () => {
  async function run(refusalStatus) {
    const saved = [];
    const sent = [];
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    let holding = false;
    function response(id, stream, status = 200) {
      return {
        status, headers: new Headers({ 'Content-Type': stream ? 'text/event-stream' : 'application/json', 'X-Conversation-ID': id }),
        text: stream ?? JSON.stringify({
          code: refusalStatus === 409 ? 'conflict' : 'storage_error',
          message: 'The request could not be started.'
        })
      };
    }
    const result = await runProviderFailureChecks({
      ...options, observeProvider: () => sent.slice(), releaseProvider: () => { holding = false; release(); },
      async request(_base, route, settings) {
        if (route === options.preferencePath) return response('chat-1', undefined);
        if (route === '/conversations/chat-1') {
          return { status: 200, headers: jsonHeaders, text: JSON.stringify({
            id: 'chat-1', created_at: timestamp, updated_at: timestamp, messages: saved
          }) };
        }
        const body = JSON.parse(settings.body);
        const text = body.content[0].text;
        if (text.startsWith('PAA test: concurrent message') && holding) return response('chat-1', undefined, refusalStatus);
        const id = text.startsWith('PAA test: independent conversation') ? 'other-chat' : 'chat-1';
        sent.push({ userText: text });
        if (text.startsWith(HOLD_PREFIX)) {
          holding = true;
          await hold;
        }
        const replyId = 'reply-' + saved.length;
        if (id === 'chat-1') {
          saved.push({ id: 'user-' + saved.length, role: 'user', created_at: timestamp, ...body });
          saved.push({
            id: replyId, role: 'assistant', created_at: timestamp,
            model: scenario.model, provider: scenario.provider, content: [{ type: 'text', text: 'fixture reply' }]
          });
        }
        return response(id, goodEvent + doneEvent.replace('reply-1', replyId));
      }
    });
    return result.checks.find(check => /same-conversation turns/.test(check.name));
  }
  const [conflict, storageFailure] = await Promise.all([run(409), run(500)]);
  assert.equal(conflict.status, 'pass');
  assert.equal(storageFailure.status, 'fail');
  assert.match(storageFailure.detail, /without a machine-readable concurrency refusal/);
});

test('controlled provider records requests and can truncate or hold an otherwise valid stream', async () => {
  const provider = await createProviderFixture({ authorization: 'fixture-token' });
  const send = prompt => fetch(`http://127.0.0.1:${provider.port}/alpha/v1/chat/completions`, {
    method: 'POST', headers: { Authorization: 'Bearer fixture-token' },
    body: JSON.stringify({ model: 'unit-model', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] }),
    signal: AbortSignal.timeout(2000)
  });
  try {
    const truncated = await (await send(TRUNCATED_PREFIX + 'unit')).text();
    assert.match(truncated, /fixture partial reply unit/);
    assert.doesNotMatch(truncated, /\[DONE\]/);
    const held = await send(HOLD_PREFIX + 'unit');
    const reader = held.body.getReader();
    const content = await reader.read();
    assert.match(Buffer.from(content.value).toString(), /provider-response-unit-model-alpha/);
    assert.equal(content.done, false);
    assert.equal(provider.observations().length, 2);
    provider.release('unit');
    let terminal = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      terminal += Buffer.from(chunk.value).toString();
    }
    assert.match(terminal, /\[DONE\]/);
  } finally {
    await provider.close();
  }
});
