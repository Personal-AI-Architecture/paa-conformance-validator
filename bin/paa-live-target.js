#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify, isDeepStrictEqual } = require('node:util');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { runLiveChecks, runSwapChecks, runProviderFailureChecks,
  message, sendMessage, requireStream, detailFrom, savedAssistant, messageText, streamedText } = require('../lib/live.js');
const { assertConversationList, assertGatewayError } = require('../lib/gateway-events.js');
const { targetDescriptor, assertContainerImage } = require('../lib/target-manifest.js');
const { createTestCertificate, createLiveRequest } = require('../lib/live-transport.js');
const { archiveHasConversation, memoryFileHasConversation } = require('../lib/live-persistence.js');

const runCommand = promisify(execFile);
const MODEL_ENV = ['PAA_MODEL_API_BASE_URL', 'PAA_MODEL_ID', 'PAA_MODEL_CONTEXT_LIMIT',
  'PAA_MODEL_API_KEY', 'PAA_MODEL_PROFILES_JSON', 'PAA_DEFAULT_PROVIDER'];

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function targetEnvironment(environment, variables, providerCa) {
  const env = Object.fromEntries(Object.entries(environment)
    .filter(([name]) => !/^(PAA|RUNTIME)_/.test(name) && name !== 'NODE_TLS_REJECT_UNAUTHORIZED'));
  for (const name of MODEL_ENV) {
    if (environment[name] !== undefined) env[name] = environment[name];
  }
  return Object.assign(env, variables, {
    RUNTIME_PROVIDER_ADAPTER: environment.RUNTIME_PROVIDER_ADAPTER ?? 'mock', RUNTIME_AUTH_MODE: 'enforced'
  }, providerCa ? { NODE_EXTRA_CA_CERTS: providerCa, SSL_CERT_FILE: providerCa } : {});
}

function launchTarget(command, args, root, env, redact) {
  const child = spawn(command, args ?? [], {
    cwd: root, env, shell: !args, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const target = { child, output: '', ended: false };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { target.output = redact(target.output + chunk).slice(-8000); });
  }
  target.done = new Promise(resolve => {
    const finish = reason => {
      target.ended = true;
      target.reason = reason;
      resolve();
    };
    child.once('error', error => finish(redact(error.message)));
    child.once('close', (code, signal) => {
      if (!target.ended) finish(signal ?? `exit ${code}`);
    });
  });
  return target;
}

function signalTarget(child, signal) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function stopTarget(target, containerName, env) {
  if (!target) return;
  const container = containerName && target.child.pid;
  try {
    if (container) {
      try { await runCommand('docker', ['stop', '--time', '1', containerName], { env, timeout: 4000 }); }
      catch {} // Force removal verifies the final state after the attached client exits.
    }
    signalTarget(target.child, 'SIGTERM');
    await Promise.race([target.done, delay(1500, undefined, { ref: false })]);
    // The shell can exit before a descendant that kept the same process group.
    signalTarget(target.child, 'SIGKILL');
    await Promise.race([target.done, delay(1500, undefined, { ref: false })]);
    if (!target.ended) throw new Error('Starter did not stop.');
  } finally {
    if (container) {
      try { await runCommand('docker', ['rm', '-f', containerName], { env, timeout: 4000 }); }
      catch (error) {
        if (!error.stderr?.includes('No such container')) throw error;
      }
    }
  }
}

function canProbeLegacyHttp(error) {
  return error.code === 'PAA_LIVE_TIMEOUT' ||
    (error.code === 'EPROTO' && /wrong version number|packet length too long|http request/i.test(error.message));
}

async function probeReadiness(request, baseUrl) {
  const health = await request(baseUrl, '/health', { timeout: 350 });
  if (health.status === 200) return undefined;
  if (![404, 405].includes(health.status)) return `/health returned HTTP ${health.status}`;
  const conversations = await request(baseUrl, '/conversations', { timeout: 350 });
  return conversations.status === 401 ? undefined : `/conversations returned HTTP ${conversations.status}`;
}

async function waitReady({ target, request, port, mode, signal, redact }) {
  const loopback = `http://127.0.0.1:${port}`;
  const baseUrl = mode === 'host' ? loopback : `https://127.0.0.1:${port}`;
  let failure;
  const deadline = performance.now() + 60000;
  while (!target.ended && performance.now() < deadline) {
    signal?.throwIfAborted();
    try {
      failure = await probeReadiness(request, baseUrl);
      if (!failure) return baseUrl;
    } catch (error) {
      if (/^(ERR_TLS_CERT_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/.test(error.code ?? '')) {
        throw new Error(`Starter TLS certificate validation failed. ${redact(error.message)}`);
      }
      if (mode === 'docker' && canProbeLegacyHttp(error)) {
        // Legacy listeners may ignore TLS bytes entirely. Probe unauthenticated health on the loopback mapping only.
        try {
          if (!await probeReadiness(request, loopback)) return loopback;
        } catch {}
      }
      failure = error.message;
    }
    await Promise.race([target.done, delay(200, undefined, { signal })]);
  }
  const details = [target.reason, failure, target.output.trim().slice(-4000)].filter(Boolean).join('\n');
  throw new Error(`Starter did not become ready.${details ? `\n${redact(details)}` : ''}`);
}

function inspectMemory(directory, conversation, secrets) {
  let readable = false;
  let secretFree = true;
  let files = 0;
  const pending = [directory];
  while (pending.length) {
    const parent = pending.pop();
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      const location = path.join(parent, entry.name);
      if (entry.isDirectory()) pending.push(location);
      if (entry.isFile()) {
        const content = fs.readFileSync(location, 'utf8');
        files += 1;
        readable ||= memoryFileHasConversation(content, conversation);
        secretFree &&= !containsAny(content, secrets);
      }
    }
  }
  return { readable, secretFree, files };
}

function containsAny(text, values) {
  if (values.some(value => text.includes(value))) return true;
  try {
    const normalized = JSON.stringify(JSON.parse(text));
    return values.some(value => normalized.includes(JSON.stringify(value).slice(1, -1)));
  } catch { return false; }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function parseSuccessfulJson(response) {
  return response.status === 200 ? parseJson(response.text) : undefined;
}

function assertExportDenied(response, conversationId) {
  assert([401, 403].includes(response.status), `expected HTTP 401 or 403, got ${response.status}`);
  const error = parseJson(response.text);
  assertGatewayError(error);
  const codes = response.status === 401 ? ['unauthenticated', 'unauthorized'] : ['forbidden'];
  assert(codes.includes(error.code), `unexpected Gateway error code ${error.code} for HTTP ${response.status}`);
  assert(!['conversation_records', 'conversations', 'entries', 'history', 'protected_credentials'].some(key => Object.hasOwn(error, key)) &&
    !containsAny(response.text, [conversationId]), 'the denied response included Memory data');
}

function formatCheck(check) {
  const status = check.status === 'without-proof' ? 'WITHOUT PROOF' : check.ok ? 'PASS' : 'FAIL';
  return `[${status}] ${check.name}${check.detail ? `: ${check.detail}` : ''}`;
}

async function runLiveTarget({ manifestPath, dockerImage, environment = process.env,
  expectedSelection, observeProvider, releaseProvider, log = console.log, signal }) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const { root, start, preferencePath, exportPath } = targetDescriptor(manifest, manifestPath, { requireLive: true });
  assertContainerImage(dockerImage);
  const scenarios = environment.PAA_LIVE_SWAP_SCENARIOS === undefined ? undefined
    : JSON.parse(environment.PAA_LIVE_SWAP_SCENARIOS);
  if (scenarios !== undefined && (!preferencePath || !Array.isArray(scenarios) || !scenarios.length ||
      !scenarios.every(scenario => scenario && ['model', 'provider', 'expectedText']
        .every(name => typeof scenario[name] === 'string' && scenario[name].trim())))) {
    throw new Error('Live swaps require a preference path and scenarios with model, provider, and expectedText strings.');
  }
  const providerCa = environment.PAA_TEST_PROVIDER_CA_FILE && path.resolve(environment.PAA_TEST_PROVIDER_CA_FILE);
  const port = await unusedPort();
  const key = crypto.randomBytes(24).toString('hex');
  const secrets = [key, environment.PAA_MODEL_API_KEY].filter(Boolean);
  const redact = value => secrets.reduce((message, secret) => message.replaceAll(secret, '[redacted]'), value);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'paa-live-target-'));
  const memoryRoot = path.join(workspace, 'memory');
  const authRoot = path.join(workspace, 'auth');
  const containerName = dockerImage && `paa-live-${crypto.randomBytes(8).toString('hex')}`;
  const network = { PAA_HOST: dockerImage ? '0.0.0.0' : '127.0.0.1', PAA_PORT: String(port), PAA_DEMO_API_KEY: key };
  const checks = [];
  const add = check => {
    if (check.detail) check = { ...check, detail: redact(check.detail) };
    check = { status: check.ok ? 'pass' : 'fail', ...check };
    checks.push(check);
    log(formatCheck(check));
  };
  const check = async (name, run) => {
    try { await run(); add({ name, ok: true }); }
    catch (error) { add({ name, ok: false, detail: error.message }); }
  };
  let target;
  let env;
  try {
    fs.mkdirSync(memoryRoot);
    fs.mkdirSync(authRoot);
    let gatewayCa;
    let dockerArgs;
    if (dockerImage) {
      const { certFile, keyFile } = createTestCertificate(workspace);
      gatewayCa = fs.readFileSync(certFile);
      env = targetEnvironment(environment, {
        ...network, RUNTIME_MEMORY_ROOT: '/paa-memory', PAA_AUTH_STATE_ROOT: '/paa-auth',
        PAA_TLS_CERT_FILE: '/paa-test-cert.pem', PAA_TLS_KEY_FILE: '/paa-test-key.pem'
      }, providerCa && '/paa-provider-ca.pem');
      const names = [...Object.keys(network), ...MODEL_ENV, 'RUNTIME_PROVIDER_ADAPTER', 'RUNTIME_AUTH_MODE', 'RUNTIME_MEMORY_ROOT',
        'PAA_AUTH_STATE_ROOT', 'PAA_TLS_CERT_FILE', 'PAA_TLS_KEY_FILE'];
      dockerArgs = [
        'run', '--rm', '--init', '--name', containerName, '-p', `127.0.0.1:${port}:${port}`,
        '--add-host', 'host.docker.internal:host-gateway',
        ...(typeof process.getuid === 'function' ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
        '-e', 'HOME=/tmp', '-e', 'MAVEN_CONFIG=/tmp/.m2', '-e', 'JAVA_TOOL_OPTIONS=-Duser.home=/tmp',
        '-e', 'GOCACHE=/tmp/paa-go-cache',
        ...names.filter(name => env[name] !== undefined).flatMap(name => ['-e', name]),
        '-v', `${root}:/work`, '-v', `${memoryRoot}:/paa-memory`, '-v', `${authRoot}:/paa-auth`,
        '-v', `${certFile}:/paa-test-cert.pem:ro`, '-v', `${keyFile}:/paa-test-key.pem:ro`,
        ...(providerCa ? ['-v', `${providerCa}:/paa-provider-ca.pem:ro`, '-e', 'NODE_EXTRA_CA_CERTS', '-e', 'SSL_CERT_FILE'] : []),
        '-w', '/work', dockerImage, 'sh', '-c', start
      ];
    } else {
      env = targetEnvironment(environment, { ...network, RUNTIME_MEMORY_ROOT: memoryRoot, PAA_AUTH_STATE_ROOT: authRoot }, providerCa);
    }
    const request = createLiveRequest(gatewayCa, signal);
    const launch = async () => {
      signal?.throwIfAborted();
      target = launchTarget(dockerImage ? 'docker' : start, dockerArgs, root, env, redact);
      return waitReady({ target, request, port, mode: dockerImage ? 'docker' : 'host', signal, redact });
    };
    const stop = async () => {
      await stopTarget(target, containerName, env);
      target = undefined;
    };
    let baseUrl = await launch();
    if (dockerImage) {
      add(baseUrl.startsWith('https:')
        ? { name: 'Docker Gateway accepts verified TLS on its published port', ok: true }
        : { name: 'Docker Gateway TLS', ok: true, status: 'without-proof',
          detail: 'The legacy listener only answered HTTP on the Docker loopback mapping.' });
    }
    const expectedText = environment.PAA_LIVE_EXPECT_TEXT ?? null;
    const live = await runLiveChecks({ baseUrl, apiKey: key, request, expectedText, expectedSelection, observeProvider });
    live.checks.forEach(add);

    if (scenarios) {
      const args = { baseUrl, apiKey: key, preferencePath, scenarios, request, observeProvider };
      const swap = await runSwapChecks(args);
      swap.checks.forEach(add);
      if (observeProvider) {
        const failure = await runProviderFailureChecks({ ...args, releaseProvider });
        failure.checks.forEach(add);
      }
    }

    const owner = { headers: { 'X-API-Key': key } };
    const conversationPath = live.conversationId && `/conversations/${encodeURIComponent(live.conversationId)}`;
    const before = conversationPath && parseSuccessfulJson(await request(baseUrl, conversationPath, owner));
    if (conversationPath) {
      await stop();
      const { readable, secretFree, files } = inspectMemory(memoryRoot, before, secrets);
      add({ name: 'owner can read conversation files while server is stopped', ok: readable });
      add({ name: 'owner Memory files do not contain test credentials', ok: secretFree,
        ...(files ? {} : { status: 'without-proof', detail: 'No regular Memory files were available to inspect.' }) });
      const previousProtocol = new URL(baseUrl).protocol;
      baseUrl = await launch();
      if (new URL(baseUrl).protocol !== previousProtocol) throw new Error('Starter changed transport after restart.');
      const restarted = await request(baseUrl, conversationPath, owner);
      const detail = parseSuccessfulJson(restarted);
      const intact = detail?.id === live.conversationId && before?.messages?.length >= 2 && isDeepStrictEqual(detail, before);
      add({ name: 'conversation survives restart', ok: Boolean(intact),
        ...(intact ? {} : { detail: `HTTP ${restarted.status}. Saved conversation must match the original.` }) });
      await check('authenticated list includes the restarted conversation', async () => {
        const listed = await request(baseUrl, '/conversations', owner);
        assert.equal(listed.status, 200, `expected HTTP 200, got ${listed.status}`);
        const list = parseSuccessfulJson(listed);
        assertConversationList(list);
        assert(list.conversations.some(item => item.id === live.conversationId), 'the saved conversation is missing from the list');
      });
      if (exportPath) {
        await check('owner Memory export refuses unauthenticated and forged actor requests', async () => {
          const unauthenticated = await request(baseUrl, exportPath);
          assertExportDenied(unauthenticated, live.conversationId);
          const spoofed = await request(baseUrl, exportPath, { headers: { 'X-Actor-ID': 'local-owner', 'X-Actor-Permissions': '*' } });
          assertExportDenied(spoofed, live.conversationId);
        });
        await check('authenticated Memory export retains saved messages after restart and excludes test credentials', async () => {
          const exported = await request(baseUrl, exportPath, owner);
          assert.equal(exported.status, 200, `expected HTTP 200, got ${exported.status}`);
          const noStore = exported.headers.get('cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store');
          assert(noStore, 'export lacks Cache-Control: no-store');
          assert(!containsAny(exported.text, secrets), 'export contains test credentials');
          assert(intact && archiveHasConversation(parseSuccessfulJson(exported), before),
            'export does not contain the original saved messages with their IDs, content, and provenance');
        });
      } else {
        add({ name: 'owner Memory export', ok: true, status: 'without-proof', detail: 'Manifest does not declare live.export_path.' });
      }
      if (scenarios) {
        const expected = scenarios.at(-1);
        const saved = parseSuccessfulJson(await request(baseUrl, preferencePath, owner));
        add({ name: 'owner preferences survive restart',
          ok: saved?.model === expected.model && saved?.active_provider_profile === expected.provider });
      }
      await check('restarted conversation accepts an append without replacing saved messages', async () => {
        assert(intact, 'original messages must be readable before appending');
        const send = (route, options) => request(baseUrl, route, options);
        const next = message('Continue the restarted conversation.');
        const stream = requireStream(await sendMessage(send, `${conversationPath}/messages`, owner.headers, next), 'done');
        assert.equal(stream.id, live.conversationId, 'append returned a different conversation ID');
        const updated = detailFrom(await send(conversationPath, owner), live.conversationId);
        assert(isDeepStrictEqual(updated.messages.slice(0, before.messages.length), before.messages), 'append changed original messages');
        const appended = { ...updated, messages: updated.messages.slice(before.messages.length) };
        assert(appended.messages.some(item => item.role === 'user' && isDeepStrictEqual(item.content, next.content)),
          'append did not save the new owner message');
        assert.equal(messageText(savedAssistant(appended, stream)), streamedText(stream.events), 'saved append differs from the stream');
      });
    } else {
      add({ name: 'conversation persistence and Memory export', ok: true, status: 'without-proof',
        detail: 'Starter did not return a saved conversation to verify.' });
    }
  } catch (error) {
    add({ name: 'live target execution', ok: false, detail: error.message });
  } finally {
    try {
      await stopTarget(target, containerName, env);
      fs.rmSync(workspace, { recursive: true, force: true });
    } catch (error) {
      add({ name: 'live target cleanup', ok: false, detail: error.message });
    }
  }
  return { checks, errors: checks.filter(check => !check.ok) };
}

function optionsFromArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--json') {
      options.json = true;
      continue;
    }
    const name = { '--target': 'manifestPath', '--docker-image': 'dockerImage' }[flag];
    const value = args[index + 1];
    if (!name || !value || value.startsWith('--') || options[name]) return undefined;
    options[name] = value;
    index += 1;
  }
  return options.manifestPath ? options : undefined;
}

async function main() {
  const options = optionsFromArgs(process.argv.slice(2));
  if (!options) {
    console.error('Usage: paa-live-target --target <paa.target.json> [--docker-image <image>] [--json]');
    process.exitCode = 2;
    return;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Live target check interrupted.'));
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, interrupt);
  try {
    const result = await runLiveTarget({ ...options, signal: controller.signal, ...(options.json ? { log: () => {} } : {}) });
    if (options.json) console.log(JSON.stringify(result));
    if (result.errors.length) process.exitCode = 1;
  } catch (error) {
    if (options.json) console.log(JSON.stringify({ checks: [], errors: [{ name: 'live target setup', ok: false, detail: error.message }] }));
    else console.error(error.message);
    process.exitCode = 1;
  } finally {
    for (const name of ['SIGINT', 'SIGTERM']) process.removeListener(name, interrupt);
  }
}

if (require.main === module) main();
module.exports = { runLiveTarget };
