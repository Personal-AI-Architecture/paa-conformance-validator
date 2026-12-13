const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { runLiveTarget } = require('../bin/paa-live-target.js');
const { targetDescriptor, assertContainerImage } = require('../lib/target-manifest.js');
const { createTestCertificate, createLiveRequest } = require('../lib/live-transport.js');
const { archiveHasConversation, memoryFileHasConversation } = require('../lib/live-persistence.js');

const saved = {
  id: 'conv-1',
  messages: [
    { id: 'message-1', role: 'user', content: [{ type: 'text', text: 'Question' }] },
    { id: 'message-2', role: 'assistant', content: [{ type: 'text', text: 'Answer' }], model: 'selected', provider: 'local' }
  ]
};

function start(server, context) {
  context.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('live request preserves methods and headers and keeps credentials on the target origin', async context => {
  let dispatches = 0;
  const port = await start(http.createServer((request, response) => {
    dispatches++;
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: '/destination' }).end();
      return;
    }
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => response.end(JSON.stringify({ method: request.method, token: request.headers['x-api-key'], text })));
  }), context);
  const request = createLiveRequest();
  const base = `http://127.0.0.1:${port}`;
  const options = { method: 'PUT', headers: { 'X-API-Key': 'synthetic-key' }, body: 'é' };
  const result = await request(base, '/accepted', options);
  assert.deepEqual(JSON.parse(result.text), { method: 'PUT', token: 'synthetic-key', text: options.body });
  assert.equal((await request(base, '/redirect', options)).status, 302);
  await assert.rejects(request(base, 'https://example.invalid/', options), /target origin/);
  await assert.rejects(request(base, `http://name:pass@127.0.0.1:${port}/`, options), /target origin/);
  assert.equal(dispatches, 2);
});

test('live request aborts when a target sends no response', async context => {
  const port = await start(http.createServer(() => {}), context);
  const response = createLiveRequest()(`http://127.0.0.1:${port}`, '/paused', { timeout: 50 });
  await assert.rejects(response, /timed out/);
});

test('TLS trust is restricted to the test certificate and requires a matching hostname', async context => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore', timeout: 2000 }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    context.skip('OpenSSL is required to exercise the Docker TLS setup.');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paa-test-cert-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { certFile, keyFile } = createTestCertificate(directory);
  const cert = fs.readFileSync(certFile);
  const port = await start(https.createServer({ cert, key: fs.readFileSync(keyFile) }, (_, response) => {
    response.end('healthy');
  }), context);
  const base = `https://127.0.0.1:${port}`;
  const trusted = await createLiveRequest(cert)(base, '/health');
  assert.equal(trusted.text, 'healthy');
  await assert.rejects(createLiveRequest()(base, '/health'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  const certificate = new (require('node:crypto').X509Certificate)(cert);
  assert.equal(certificate.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(certificate.checkHost('host.docker.internal'), 'host.docker.internal');
  assert.equal(certificate.checkHost('unrelated.example'), undefined);
});

test('owner export accepts the templates’ documented record layouts', () => {
  const { id, messages } = saved;
  const python = {
    id,
    messages: messages.map(({ role, content }) => ({ role, content })),
    message_details: messages.map(({ id, model, provider }) => ({ id, model, provider }))
  };
  const typescript = { key: `conversations/${id}`, value: {
    conversation_id: id,
    messages: messages.map(({ role, content }) => ({ role, content })),
    metadata: { message_index: messages.map(({ id, ...fields }) => ({ message_id: id, ...fields })) }
  } };
  const go = { [id]: { ID: id, Messages: messages.map(({ id, role, content, model, provider }) => ({
    ID: id, Message: { role, content }, Model: model, Provider: provider
  })) } };
  const rust = { [id]: { id, messages: messages.map(({ id, role, content, model, provider }) => ({
    id, message: { role, content }, model, provider
  })) } };
  const java = { [id]: saved };
  for (const records of [[python], go, rust, java]) {
    assert.equal(archiveHasConversation({ conversation_records: records }, saved), true);
  }
  assert.equal(archiveHasConversation({ conversations: [typescript] }, saved), true);
  for (const file of [{ conversations: [python] }, typescript, go, rust, java]) {
    assert.equal(memoryFileHasConversation(JSON.stringify(file), saved), true);
  }
});

test('owner export rejects IDs in unrelated text, changed content, and reordered messages', () => {
  const falseRecord = structuredClone(saved);
  falseRecord.messages[0].id = 'unrelated';
  falseRecord.metadata = { search_index: 'message-1' };
  assert.equal(archiveHasConversation({ conversation_records: [falseRecord] }, saved), false);
  assert.equal(memoryFileHasConversation(`Log mentions ${JSON.stringify(saved)}`, saved), false);
  const changed = structuredClone(saved);
  changed.messages[0].content[0].text = 'Different question';
  assert.equal(archiveHasConversation({ conversation_records: [changed] }, saved), false);
  const inaccurateModel = structuredClone(saved);
  inaccurateModel.messages[1].model = 'different-model';
  assert.equal(archiveHasConversation({ conversation_records: [inaccurateModel] }, saved), false);
  const reversed = { ...saved, messages: [...saved.messages].reverse() };
  assert.equal(archiveHasConversation({ conversation_records: [reversed] }, saved), false);
  const index = saved.messages.map(({ id, ...body }) => ({ message_id: id, ...body }));
  const indexed = { value: { conversation_id: saved.id, messages: saved.messages, metadata: { message_index: index } } };
  assert.equal(archiveHasConversation({ conversations: [indexed] }, saved), true);
  index[1].content = [{ type: 'text', text: 'Another answer' }];
  assert.equal(archiveHasConversation({ conversations: [indexed] }, saved), false);
  assert.equal(archiveHasConversation({ conversations: [saved, saved] }, saved), false);
});

test('target descriptor handles optional live entry points and rejects unsafe configuration', () => {
  const manifestPath = path.join(os.tmpdir(), 'paa.target.json');
  const description = targetDescriptor({ root: 'subdir', live: { start: 'node start.js', export_path: '/owner/export' } }, manifestPath);
  assert.equal(description.root, path.join(os.tmpdir(), 'subdir'));
  assert.equal(description.exportPath, '/owner/export');
  assert.equal(targetDescriptor({}, manifestPath).start, undefined);
  assert.throws(() => targetDescriptor({}, manifestPath, { requireLive: true }), /live.start/);
  assert.throws(() => targetDescriptor({ root: [] }, manifestPath), /nonempty path/);
  for (const invalid of [[], '/\\external.example', '//elsewhere.invalid/', 'https://example.invalid', '/export#x']) {
    assert.throws(() => targetDescriptor({ live: { start: 'node start.js', export_path: invalid } }, manifestPath), /target origin/);
  }
  assert.doesNotThrow(() => assertContainerImage('registry.example:5000/template@sha256:abcd'));
  assert.throws(() => assertContainerImage('--privileged'), /valid image reference/);
});

test('a starter that exits early leaves no isolated state or credentials in the report', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paa-test-target-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'starter');
  fs.mkdirSync(root);
  const manifestPath = path.join(directory, 'paa.target.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ root: 'starter', live: { start: 'node fail.cjs' } }));
  fs.writeFileSync(path.join(root, 'fail.cjs'), `
    const fs = require('node:fs');
    const { PAA_DEMO_API_KEY, RUNTIME_MEMORY_ROOT, PAA_AUTH_STATE_ROOT } = process.env;
    fs.writeFileSync('roots.json', JSON.stringify([RUNTIME_MEMORY_ROOT, PAA_AUTH_STATE_ROOT]));
    console.error('Synthetic startup failure:', PAA_DEMO_API_KEY, process.env.PAA_MODEL_API_KEY);
    process.exitCode = 42;
  `);
  const result = await runLiveTarget({ manifestPath, log: () => {},
    environment: { ...process.env, PAA_MODEL_API_KEY: 'fixture-token-secret' } });
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].detail, /exit 42[\s\S]*Synthetic startup failure: \[redacted\] \[redacted\]/);
  const roots = JSON.parse(fs.readFileSync(path.join(root, 'roots.json')));
  for (const targetPath of roots) {
    assert.equal(fs.existsSync(targetPath), false);
    assert.equal(fs.existsSync(path.dirname(targetPath)), false);
  }
});

test('restart checks work without /health and detect a private archive attached to an auth error', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paa-test-restart-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const manifestPath = path.join(directory, 'paa.target.json');
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'restart-gateway.js'), path.join(directory, 'gateway.js'));
  fs.writeFileSync(manifestPath, JSON.stringify({ live: { start: 'node gateway.js', export_path: '/export' } }));
  const result = await runLiveTarget({ manifestPath, log: () => {} });
  const checks = Object.fromEntries(result.checks.map(check => [check.name, check]));
  for (const name of ['conversation survives restart', 'authenticated list includes the restarted conversation',
    'authenticated Memory export retains saved messages after restart and excludes test credentials',
    'restarted conversation accepts an append without replacing saved messages']) {
    assert.equal(checks[name]?.ok, true, JSON.stringify(checks[name] ?? result.errors));
  }
  const denial = checks['owner Memory export refuses unauthenticated and forged actor requests'];
  assert.equal(denial.ok, false);
  assert.match(denial.detail, /denied response included Memory data/);
});
