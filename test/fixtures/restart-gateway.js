const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const state = path.join(process.env.RUNTIME_MEMORY_ROOT, 'conversations.json');
const stored = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : {};
const now = '2026-12-03T10:00:00Z';

http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  const json = (status, body, headers = {}) => {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
  };
  if (pathname === '/health') return json(404, { code: 'not_found', message: 'Health is not implemented.' });
  if (![request.headers['x-api-key'], request.headers.authorization?.slice(7)].includes(process.env.PAA_DEMO_API_KEY)) {
    const denied = { code: 'unauthenticated', message: 'Authentication required.' };
    if (pathname === '/export' && request.headers['x-actor-id']) denied.conversations = stored;
    return json(401, denied);
  }
  if (pathname === '/export') return json(200, { conversation_records: stored }, { 'Cache-Control': 'no-store' });
  if (pathname === '/conversations') {
    const all = Object.values(stored).filter(item => !searchParams.has('from') &&
      JSON.stringify(item.messages).includes(searchParams.get('search') ?? ''));
    const offset = Number(searchParams.get('offset') ?? 0);
    const limit = Number(searchParams.get('limit') ?? 100);
    return json(200, { total: all.length, offset, limit, conversations: all.slice(offset, offset + limit)
      .map(({ id, created_at, updated_at, messages }) => ({ id, created_at, updated_at, message_count: messages.length })) });
  }
  if (request.method === 'GET') {
    const saved = stored[pathname.split('/')[2]];
    return saved ? json(200, saved) : json(404, { code: 'conversation_not_found', message: 'Missing conversation.' });
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  if (raw.length > 1024 * 1024) return json(413, { code: 'request_too_large', message: 'Request too large.' });
  const body = JSON.parse(raw);
  if (!Array.isArray(body.content)) return json(400, { code: 'invalid_request', message: 'Expected content parts.' });
  const id = pathname === '/conversations/messages' ? `conversation-${Object.keys(stored).length + 1}` : pathname.split('/')[2];
  const conversation = stored[id] ??= { id, created_at: now, updated_at: now, messages: [] };
  const userId = `${id}-message-${conversation.messages.length + 1}`;
  const replyId = `${id}-message-${conversation.messages.length + 2}`;
  const reply = 'Fixture reply.';
  conversation.messages.push({ id: userId, role: 'user', created_at: now, content: body.content, metadata: body.metadata },
    { id: replyId, role: 'assistant', created_at: now, content: [{ type: 'text', text: reply }], model: 'fixture', provider: 'local' });
  fs.writeFileSync(state, JSON.stringify(stored));
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Conversation-ID': id });
  response.end(`event: text-delta\ndata: ${JSON.stringify({ _event_type: 'text-delta', content: reply })}\n\n` +
    `event: done\ndata: ${JSON.stringify({ _event_type: 'done', finish_reason: 'stop', message_id: replyId })}\n\n`);
}).listen(Number(process.env.PAA_PORT), process.env.PAA_HOST);
