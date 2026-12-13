const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { eventsFromSse, runLiveChecks } = require('../lib/live.js');

test('live parser rejects streamed events without the contract discriminator', () => {
  assert.throws(() => eventsFromSse('event: text-delta\ndata: {"content":"hello"}\n\n'), /_event_type/);
  assert.equal(eventsFromSse('event: done\ndata: {"_event_type":"done","finish_reason":"stop"}\n\n')[0].event, 'done');
});

test('live runner fails a service that accepts spoofed actor headers', async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"conversations":[]}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await runLiveChecks({ baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'test-token' });
    assert.ok(result.errors.some(error => error.includes('spoofed actor headers denied')));
    assert.ok(result.errors.some(error => error.includes('unauthenticated list denied')));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('pagination rejects a service that returns the first matching page for every offset', async () => {
  const timestamp = '2026-01-01T00:00:00Z';
  const matching = [];
  const target = 'http://127.0.0.1:8000';
  function json(status, value) {
    return { status, headers: new Headers({ 'Content-Type': 'application/json' }), text: JSON.stringify(value) };
  }
  const result = await runLiveChecks({
    baseUrl: target, apiKey: 'test-token',
    async request(_base, route, options) {
      const url = new URL(route, target);
      if (!options?.headers?.['X-API-Key']) return json(401, {});
      if (url.pathname === '/conversations/messages') {
        const body = JSON.parse(options.body);
        if (!Array.isArray(body.content)) return json(400, {});
        if (!body.content[0].text.startsWith('paa-filter-')) return json(413, {});
        const id = 'match-' + matching.length;
        matching.push({ id, created_at: timestamp, updated_at: timestamp });
        return {
          status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream', 'X-Conversation-ID': id }),
          text: 'event: done\ndata: {"_event_type":"done","message_id":"reply","finish_reason":"stop"}\n\n'
        };
      }
      if (url.searchParams.has('search')) return json(200, { conversations: matching.slice(0, 1), total: matching.length });
      return json(200, { conversations: [], total: 0 });
    }
  });
  assert.match(result.errors.join('\n'), /pagination ignored the offset/);
});
