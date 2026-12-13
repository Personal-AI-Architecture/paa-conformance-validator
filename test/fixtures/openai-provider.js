const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const {
  TRUNCATED_PREFIX, CAPABILITY_PREFIX, UNAVAILABLE_PREFIX, HOLD_PREFIX,
  PARTIAL_TEXT, PRIVATE_PROVIDER_ERROR, TEST_IMAGE
} = require('../../lib/live.js');

function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  return Array.isArray(message?.content)
    ? message.content.filter(part => part?.type === 'text').map(part => part.text).join('')
    : '';
}

function sendEvent(response, value) {
  response.write(`data: ${JSON.stringify({ choices: [value] })}\n\n`);
}

async function createProviderFixture({ host = '127.0.0.1', port = 0, authorization, tls } = {}) {
  const observations = [];
  const held = new Map();
  const released = new Set();
  const handler = async (request, response) => {
    const route = /^\/(?:([a-z-]+)\/)?v1\/chat\/completions$/.exec(request.url || '');
    if (request.method !== 'POST' || !route) return response.writeHead(404).end();
    if (request.headers.authorization !== `Bearer ${authorization}`) return response.writeHead(401).end();
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 1024 * 1024) return response.writeHead(413).end();
        chunks.push(chunk);
      }
      const { model, messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof model !== 'string' || !model || !Array.isArray(messages)) return response.writeHead(400).end();
      const user = messages.findLast(message => message?.role === 'user');
      const text = textOf(user);
      const hasTestImage = Array.isArray(user?.content) && user.content.some(part =>
        part?.type === 'image_url' && part.image_url?.url === TEST_IMAGE);
      observations.push({ model, profile: route[1] ?? 'local', inputTexts: messages.map(textOf), userText: text, hasTestImage });
      if (text.startsWith(UNAVAILABLE_PREFIX)) {
        const message = PRIVATE_PROVIDER_ERROR + text.slice(UNAVAILABLE_PREFIX.length);
        response.writeHead(404, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ error: { code: 'model_not_found', message } }));
      }
      if (text.startsWith(CAPABILITY_PREFIX)) {
        const error = hasTestImage ? { code: 'capability_unsupported', capability: 'image_input' }
          : { code: 'invalid_request' };
        response.writeHead(400, { 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ error }));
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (text.startsWith(TRUNCATED_PREFIX)) {
        sendEvent(response, { delta: { content: PARTIAL_TEXT + text.slice(TRUNCATED_PREFIX.length) }, finish_reason: null });
        return response.end();
      }
      const profile = route[1] ? `-${route[1]}` : '';
      const finish = () => {
        sendEvent(response, { delta: {}, finish_reason: 'stop' });
        response.end('data: [DONE]\n\n');
      };
      sendEvent(response, { delta: { content: `provider-response-${model}${profile}` }, finish_reason: null });
      if (text.startsWith(HOLD_PREFIX)) {
        const ticket = text.slice(HOLD_PREFIX.length);
        if (!released.delete(ticket)) {
          held.set(ticket, finish);
          response.once('close', () => held.delete(ticket));
          return;
        }
      }
      finish();
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.requestTimeout = 10000;
  server.listen(port, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    observations: () => observations.slice(),
    release(ticket) {
      const finish = held.get(ticket);
      if (finish) {
        held.delete(ticket);
        finish();
      } else {
        released.add(ticket);
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  };
}

module.exports = { createProviderFixture };
