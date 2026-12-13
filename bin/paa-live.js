#!/usr/bin/env node
const { runLiveChecks } = require('../lib/live.js');
const usage = 'Usage: paa-live --url <running service> [--api-key <test key>] [--json]';

function parse(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const name = { '--url': 'baseUrl', '--api-key': 'apiKey', '--json': 'json' }[arg];
    if (!name || Object.hasOwn(options, name)) throw new Error(usage);
    if (name === 'json') options.json = true;
    else {
      options[name] = args[++index];
      if (!options[name] || options[name].startsWith('--')) throw new Error(usage);
    }
  }
  options.apiKey ??= process.env.PAA_DEMO_API_KEY;
  if (!options.baseUrl || !options.apiKey) throw new Error(usage);
  const url = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected an HTTP(S) target URL without credentials.');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Use HTTPS for a target URL outside loopback.');
  }
  return options;
}

try {
  const options = parse(process.argv.slice(2));
  runLiveChecks(options).then(result => {
    if (options.json) console.log(JSON.stringify({ scope: 'portable-gateway-runtime', checks: result.checks }, null, 2));
    else for (const check of result.checks) {
      const status = check.status === 'without-proof' ? 'WITHOUT PROOF' : check.ok ? 'PASS' : 'FAIL';
      console.log(`[${status}] ${check.name}${check.detail ? `: ${check.detail}` : ''}`);
    }
    process.exitCode = result.errors.length ? 1 : 0;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
