#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { runLiveTarget } = require('./paa-live-target.js');
const { createTestCertificate } = require('../lib/live-transport.js');
const { createProviderFixture } = require('../test/fixtures/openai-provider.js');

const usage = 'Usage: paa-provider-target --target <paa.target.json> [--docker-image <image>] [--docker-provider-http] [--json]';

function parse(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const option = { '--target': 'target', '--docker-image': 'image', '--docker-provider-http': 'providerHttp', '--json': 'json' }[args[index]];
    if (!option || Object.hasOwn(options, option)) throw new Error(usage);
    if (option === 'json' || option === 'providerHttp') options[option] = true;
    else {
      options[option] = args[++index];
      if (!options[option] || options[option].startsWith('--')) throw new Error(usage);
    }
  }
  if (!options.target || (options.providerHttp && !options.image)) throw new Error(usage);
  return options;
}

function display(check) {
  const status = check.status === 'without-proof' ? 'WITHOUT PROOF' : check.ok ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
}

async function main({ target, image, providerHttp, json }, signal) {
  const manifestPath = path.resolve(target);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'paa-model-fixture-'));
  const authorization = randomBytes(24).toString('hex');
  const checks = [];
  let provider;
  try {
    signal.throwIfAborted();
    const certificate = image && !providerHttp ? createTestCertificate(temporary) : undefined;
    provider = await createProviderFixture({
      host: image ? '0.0.0.0' : '127.0.0.1',
      authorization,
      ...(certificate ? { tls: { cert: fs.readFileSync(certificate.certFile), key: fs.readFileSync(certificate.keyFile) } } : {})
    });
    const origin = `${certificate ? 'https' : 'http'}://${image ? 'host.docker.internal' : '127.0.0.1'}:${provider.port}`;
    const liveSwap = Boolean(manifest.live?.preference_path);
    const modelA = 'paa-fixture-model-a';
    const modelB = 'paa-fixture-model-b';
    const profiles = Object.fromEntries(['alpha', 'beta'].map(name => [name, {
      base_url: `${origin}/${name}/v1`, api_key_env: 'PAA_MODEL_API_KEY',
      model_context_limits: { [modelA]: 8192, [modelB]: 8192 }
    }]));
    const scenarios = [[modelA, 'alpha'], [modelB, 'alpha'], [modelB, 'beta']].map(([model, profile]) => ({
      model, provider: profile, expectedText: `provider-response-${model}-${profile}`,
      destination: origin, location: image ? 'remote' : 'local', contextLimit: 8192
    }));
    if (!liveSwap) {
      checks.push({
        name: 'live model and provider swaps', status: 'without-proof', ok: true,
        detail: 'The target has no live.preference_path. Two startup model selections will be exercised.',
        proofRoutes: ['SWAP-1b', 'SWAP-2']
      });
    }
    for (const modelId of liveSwap ? [modelA] : [modelA, modelB]) {
      signal.throwIfAborted();
      const result = await runLiveTarget({
        manifestPath, dockerImage: image, log: () => {}, signal,
        expectedSelection: { model: modelId, provider: liveSwap ? 'alpha' : 'local' },
        observeProvider: provider.observations, releaseProvider: provider.release,
        environment: {
          ...process.env,
          RUNTIME_AUTH_MODE: 'enforced', RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
          PAA_MODEL_API_BASE_URL: `${origin}${liveSwap ? '/alpha' : ''}/v1`,
          PAA_MODEL_ID: modelId, PAA_MODEL_CONTEXT_LIMIT: '8192',
          PAA_MODEL_API_KEY: authorization, PAA_DEFAULT_PROVIDER: liveSwap ? 'alpha' : 'local',
          PAA_MODEL_PROFILES_JSON: liveSwap ? JSON.stringify(profiles) : undefined,
          PAA_LIVE_SWAP_SCENARIOS: liveSwap ? JSON.stringify(scenarios) : undefined,
          PAA_LIVE_EXPECT_TEXT: `provider-response-${modelId}${liveSwap ? '-alpha' : ''}`,
          PAA_TEST_PROVIDER_CA_FILE: certificate?.certFile
        }
      });
      checks.push(...result.checks.map(check => liveSwap ? check : { ...check, name: `${modelId}: ${check.name}` }));
    }
  } catch (error) {
    checks.push({ name: 'live provider harness', ok: false, status: 'fail', detail: error.message });
  } finally {
    try { await provider?.close(); }
    finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }
  if (json) console.log(JSON.stringify({ target: manifest.name, scope: 'portable-provider-runtime', checks }, null, 2));
  else checks.forEach(display);
  if (checks.some(check => !check.ok)) process.exitCode = 1;
}

try {
  const options = parse(process.argv.slice(2));
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Live provider check interrupted.'));
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, interrupt);
  main(options, controller.signal)
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => {
      for (const name of ['SIGINT', 'SIGTERM']) process.removeListener(name, interrupt);
    });
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
