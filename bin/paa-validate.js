#!/usr/bin/env node

const path = require("node:path");
const { runValidation } = require("../lib/validator.js");

const USAGE = "Usage: paa-validate --target <paa.target.json> [--source-checkout <paa checkout>] [--source-ref <accepted ref>] [--docker-image <image>] [--command-timeout-ms <ms>] [--commands-only|--contracts-only] [--evidence <file.json>] [--require-evidence] [--json]";
const VALUE_FLAGS = new Set(["--target", "--source-checkout", "--source-ref", "--docker-image", "--command-timeout-ms", "--evidence"]);
const BOOLEAN_FLAGS = new Set(["--commands-only", "--contracts-only", "--require-evidence", "--json"]);

function parseArguments(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (options.has(flag)) throw new Error(`Duplicate option: ${flag}.`);
    if (BOOLEAN_FLAGS.has(flag)) {
      options.set(flag, true);
    } else if (VALUE_FLAGS.has(flag)) {
      const value = argv[++index];
      if (!value?.trim() || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      options.set(flag, value);
    } else {
      throw new Error(`Unknown option: ${flag}.`);
    }
  }
  if (!options.has("--target")) throw new Error("--target is required.");
  if (options.has("--commands-only") && options.has("--contracts-only")) {
    throw new Error("Select only one of --commands-only and --contracts-only.");
  }
  if (options.has("--source-ref") && options.has("--commands-only")) {
    throw new Error("--source-ref requires contract validation.");
  }
  if ((options.has("--docker-image") || options.has("--command-timeout-ms")) && options.has("--contracts-only")) {
    throw new Error("--docker-image and --command-timeout-ms require command validation.");
  }
  if (!options.has("--source-checkout") && (options.has("--source-ref") || options.has("--evidence") || options.has("--require-evidence"))) {
    throw new Error("--source-ref, --evidence and --require-evidence require --source-checkout.");
  }
  const timeout = options.get("--command-timeout-ms");
  if (timeout !== undefined && (!/^\d+$/.test(timeout) || Number(timeout) < 1 || Number(timeout) > 2_147_483_647)) {
    throw new Error("--command-timeout-ms requires a positive integer no larger than 2147483647.");
  }
  return options;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--help") {
    console.log(USAGE);
    return;
  }
  let options;
  try {
    options = parseArguments(argv);
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const resolvePath = (flag) => options.has(flag) ? path.resolve(options.get(flag)) : undefined;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, interrupt);
  let result;
  try {
    result = await runValidation({
      manifestPath: resolvePath("--target"),
      sourceCheckout: resolvePath("--source-checkout"),
      sourceRef: options.get("--source-ref"),
      commandImage: options.get("--docker-image"),
      commandTimeoutMs: options.has("--command-timeout-ms") ? Number(options.get("--command-timeout-ms")) : undefined,
      evidenceFile: resolvePath("--evidence"),
      requireEvidence: options.has("--require-evidence"),
      runContracts: !options.has("--commands-only"),
      runCommands: !options.has("--contracts-only"),
      signal: controller.signal
    });
  } finally {
    for (const name of ["SIGINT", "SIGTERM"]) process.removeListener(name, interrupt);
  }

  if (options.has("--json")) {
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.errors.length > 0 ? 1 : 0;
    return;
  }

  for (const check of result.checks) {
    console.log(`[${check.ok ? "PASS" : "FAIL"}] ${check.name}`);
    if (!check.ok && check.detail) {
      console.error(check.detail);
    }
  }

  if (result.criteria) {
    for (const criterion of result.criteria) {
      const status = criterion.status === "without-proof" ? "WITHOUT PROOF" : criterion.status.toUpperCase();
      console.log(`[${status}] ${criterion.id} (${criterion.scope})`);
      for (const evidence of criterion.evidence) console.log(`  ${evidence}`);
    }
  } else {
    console.log(`Criterion results unavailable. ${result.criterion_trace.reason}`);
  }

  if (result.errors.length > 0) {
    console.error("PAA validation failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Requested validation checks passed for ${result.target}.`);
}

main().catch((error) => {
  console.error(`PAA validator failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
