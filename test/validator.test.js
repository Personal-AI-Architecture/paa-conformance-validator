const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { runValidation } = require("../lib/validator.js");

const CONTRACTS = {
  "specs/openapi/gateway-api.yaml": `paths:
  /conversations/messages:
  /conversations:
  /conversations/{id}:
  /conversations/{id}/messages:
components:
  schemas:
    SendMessageRequest:
    ConversationList:
    Conversation:
    ClientSSEStream:
`,
  "specs/openapi/gateway-agent-loop.yaml": "/agent-loop/chat:\nAgentLoopRequest:\nRequestMetadata:\nSSEStream:\nX-Actor-ID\nX-Actor-Permissions\n",
  "specs/openapi/model-api.yaml": "/completions:\nCompletionRequest:\nCompletionStream:\n",
  "specs/schemas/configuration.json": JSON.stringify({ type: "object", required: ["memory_root", "provider_adapter", "auth_mode", "tool_sources"] }),
  "specs/schemas/identity.json": JSON.stringify({ type: "object", required: ["id", "type", "display_name", "status", "created"] }),
  "specs/schemas/message.json": JSON.stringify({ type: "object", required: ["role", "content"] }),
  "specs/schemas/policy.json": JSON.stringify({ type: "object", required: ["subject", "resource", "action", "effect"] }),
  "specs/schemas/tool-definition.json": JSON.stringify({ type: "object", required: ["name", "description", "parameters"] })
};

const CURRENT_CONTRACTS = Object.fromEntries(Object.entries(CONTRACTS).map(([relative, content]) => {
  const currentPath = relative.replace(/^specs\//, "contracts/");
  if (relative.endsWith("gateway-agent-loop.yaml")) {
    return [currentPath, "/agent-loop/chat:\nAgentLoopRequest:\nRequestMetadata:\nSSEStream:\nauth_context:\n"];
  }
  return [currentPath, content];
}));
for (const [name, required] of Object.entries({
  "auth-context": ["actor", "authentication_id", "authenticated_at", "correlation_id"],
  "authentication-result": ["authenticated", "reason", "correlation_id"],
  "authorization-request": ["actor_id", "resource", "action", "correlation_id"],
  "authorization-result": ["allowed", "reason", "audit_id", "correlation_id"],
  "approval-request": ["request_id", "tool_name", "summary", "status", "created_at", "expires_at"],
  "approval-decision": ["request_id", "decision", "decided_at"],
  "audit-record": ["id", "occurred_at", "event", "actor_id", "action", "result", "correlation_id"]
})) {
  CURRENT_CONTRACTS[`contracts/schemas/${name}.json`] = JSON.stringify({ type: "object", required });
}
CURRENT_CONTRACTS["contracts/schemas/tool-definition.json"] = JSON.stringify({
  type: "object", required: ["name", "description", "parameters", "source", "visibility"]
});

function writeContractFixture(root, commit = "a".repeat(40), commands = [], contracts = CONTRACTS) {
  for (const [relative, content] of Object.entries(contracts)) {
    for (const prefix of ["vendor/paa-contracts", "."]) {
      const file = path.join(root, prefix, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
  const sha256 = Object.fromEntries(Object.entries(contracts).map(([relative, content]) => [relative, crypto.createHash("sha256").update(content).digest("hex")]));
  fs.writeFileSync(path.join(root, "paa.lock.json"), JSON.stringify({
    repository: "https://github.com/Personal-AI-Architecture/the-architecture.git",
    ref: "main", commit, source_root: "vendor/paa-contracts",
    contract_files: Object.keys(contracts), sha256
  }));
  fs.writeFileSync(path.join(root, "paa.target.json"), JSON.stringify({ name: "fixture", language: "test", commands }));
}

function fixture(commands = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-fixture-"));
  writeContractFixture(root, undefined, commands);
  return root;
}

function commitFixture(source) {
  execFileSync("git", ["init", "-q", source]);
  execFileSync("git", ["-C", source, "config", "user.email", "validator@example.invalid"]);
  execFileSync("git", ["-C", source, "config", "user.name", "PAA Validator Tests"]);
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", ["-C", source, "commit", "-qm", "fixture"]);
  return { source, commit: execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() };
}

function gitSourceFixture(contracts = CONTRACTS, trace) {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-source-"));
  for (const [relative, content] of Object.entries(contracts)) {
    const file = path.join(source, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  if (trace !== undefined) {
    fs.mkdirSync(path.join(source, "conformance"));
    fs.writeFileSync(path.join(source, "conformance", "acceptance-criteria.md"), trace);
  }
  return commitFixture(source);
}

test("validator rejects a target without a contract lock", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-"));
  const manifestPath = path.join(root, "paa.target.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ name: "missing-lock", language: "test", commands: [] }));

  const result = await runValidation({ manifestPath, runCommands: false });
  assert.equal(result.errors.some((error) => error.includes("Missing contract lock file")), true);
});

test("validator executes target commands from the manifest", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-"));
  const manifestPath = path.join(root, "paa.target.json");
  fs.writeFileSync(path.join(root, "paa.lock.json"), JSON.stringify({}));
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      name: "command-target",
      language: "test",
      commands: [{ name: "portable command", command: "node -e \"process.exit(0)\"" }]
    })
  );

  const result = await runValidation({ manifestPath, runContracts: false });
  assert.deepEqual(result.errors, []);
  assert.equal(result.checks.some((check) => check.name === "target command: portable command" && check.ok), true);
});

test("validator detects contract hash and mirror drift", async () => {
  const root = fixture();
  fs.appendFileSync(path.join(root, "vendor/paa-contracts/specs/schemas/message.json"), "\n");
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), runCommands: false });
  assert.equal(result.errors.some((error) => error.includes("Hash drift in vendored contract")), true);
  assert.equal(result.errors.some((error) => error.includes("Local contract mirror differs")), true);
});

test("validator detects a source mismatch at the locked commit", async () => {
  const { source, commit } = gitSourceFixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-source-target-"));
  writeContractFixture(root, commit);
  fs.appendFileSync(path.join(root, "vendor/paa-contracts/specs/schemas/message.json"), "\n");
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), sourceCheckout: source, runCommands: false });
  assert.equal(result.errors.some((error) => error.includes("Vendored contract differs from")), true);
});

test("validator rejects a malformed target manifest", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-malformed-"));
  fs.writeFileSync(path.join(root, "paa.target.json"), "{not-json");
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), runCommands: false });
  assert.equal(result.errors.some((error) => error.includes("target manifest is not valid JSON")), true);
});

test("validator reports failed target commands", async () => {
  const root = fixture([{ name: "intentional failure", command: "node -e \"process.exit(7)\"" }]);
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), runContracts: false });
  assert.equal(result.errors.some((error) => error.includes("Target command failed: intentional failure (exit 7)")), true);
  assert.equal(result.checks.some((check) => check.name === "target command: intentional failure" && !check.ok), true);
});

test("a timed out manifest command cannot keep the validator waiting on inherited pipes", { skip: process.platform === "win32" }, async (t) => {
  const root = fixture([{
    name: "long-lived command",
    command: `node -e 'const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { detached: true, stdio: "inherit" }); require("node:fs").writeFileSync("detached", String(child.pid)); child.unref(); setInterval(() => {}, 1000)'`
  }]);
  t.after(() => {
    try { process.kill(Number(fs.readFileSync(path.join(root, "detached"), "utf8")), "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  const started = Date.now();
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), runContracts: false, commandTimeoutMs: 250 });
  assert.match(result.errors.join("\n"), /timed out after 250 ms/);
  assert.ok(Date.now() - started < 2000, "the inherited output streams delayed the command timeout");
});

test("interrupting the command CLI stops its active command and skips later commands", { skip: process.platform === "win32" }, async (t) => {
  const root = fixture([
    { command: `exec node -e 'require("node:fs").writeFileSync("started", String(process.pid)); setInterval(() => {}, 1000)'` },
    { command: "touch ran-later" }
  ]);
  const wrapper = spawn(process.execPath, [path.join(__dirname, "../bin/paa-validate.js"),
    "--target", path.join(root, "paa.target.json"), "--commands-only", "--json"]);
  const closed = once(wrapper, "close");
  let output = "";
  wrapper.stdout.on("data", chunk => { output += chunk; });
  const started = path.join(root, "started");
  t.after(() => {
    if (wrapper.exitCode === null) wrapper.kill("SIGKILL");
    if (fs.existsSync(started)) {
      try { process.kill(Number(fs.readFileSync(started, "utf8")), "SIGKILL"); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(started) && Date.now() < deadline) await delay(10);
  const targetPid = Number(fs.readFileSync(started, "utf8"));
  wrapper.kill("SIGTERM");
  const [exit] = await closed;
  assert.equal(exit, 1);
  assert.match(JSON.parse(output).errors.join("\n"), /interrupted/);
  assert.throws(() => process.kill(targetPid, 0), { code: "ESRCH" });
  assert.equal(fs.existsSync(path.join(root, "ran-later")), false);
});

test("validator accepts the canonical contract layout at the selected source ref", async () => {
  const { source, commit } = gitSourceFixture(CURRENT_CONTRACTS);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-current-target-"));
  writeContractFixture(root, commit, [], CURRENT_CONTRACTS);
  const result = await runValidation({
    manifestPath: path.join(root, "paa.target.json"), sourceCheckout: source,
    sourceRef: "HEAD", runCommands: false
  });
  assert.deepEqual(result.errors, []);
});

test("validator rejects an old pin when the selected source ref has moved contracts", async () => {
  const { source, commit } = gitSourceFixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-old-target-"));
  writeContractFixture(root, commit);
  for (const relative of Object.keys(CONTRACTS)) fs.rmSync(path.join(source, relative));
  for (const [relative, content] of Object.entries(CURRENT_CONTRACTS)) {
    const file = path.join(source, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  execFileSync("git", ["-C", source, "add", "-A"]);
  execFileSync("git", ["-C", source, "commit", "-qm", "move contracts"]);
  const result = await runValidation({
    manifestPath: path.join(root, "paa.target.json"), sourceCheckout: source,
    sourceRef: "HEAD", runCommands: false
  });
  assert.equal(result.errors.some((error) => error.includes("Source ref HEAD contract file set differs")), true);
});

test("full validation rejects zero commands and contract-only validation permits omitting commands", async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "paa.target.json");
  const full = await runValidation({ manifestPath });
  assert.match(full.errors.join("\n"), /nonempty commands array/);
  assert.deepEqual(full.checks, [{ name: "target manifest", ok: false }]);

  fs.writeFileSync(manifestPath, JSON.stringify({ name: "fixture", language: "test" }));
  const contracts = await runValidation({ manifestPath, runCommands: false });
  assert.deepEqual(contracts.errors, []);
  assert.ok(contracts.checks.every((check) => check.ok));
});

test("invalid manifest entries are reported before any command can run", async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "paa.target.json");
  const command = { command: "node -e \"require('node:fs').writeFileSync('unexpected', 'ran')\"" };
  for (const invalid of [null, "", { command: " " }, { command: 42 }, { name: "" }]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ name: "fixture", language: "test", commands: [command, invalid] }));
    const result = await runValidation({ manifestPath });
    assert.match(result.errors.join("\n"), /command 2 needs a nonempty command/);
    assert.equal(fs.existsSync(path.join(root, "unexpected")), false);
  }
});

test("manifest and lock type errors are returned as validation failures", async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "paa.target.json");
  fs.writeFileSync(manifestPath, "null");
  const noManifest = await runValidation({ manifestPath });
  assert.match(noManifest.errors.join("\n"), /manifest must be a JSON object/);
  fs.writeFileSync(manifestPath, JSON.stringify({ name: "fixture", language: "test" }));
  const lockFile = path.join(root, "paa.lock.json");
  const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  fs.writeFileSync(lockFile, JSON.stringify({ ...lock, contract_files: ["specs/../outside"] }));
  const unsafePaths = await runValidation({ manifestPath, runCommands: false });
  assert.match(unsafePaths.errors.join("\n"), /normalized repository-relative paths/);
  fs.writeFileSync(lockFile, JSON.stringify({ ...lock, source_root: [] }));
  const invalidRoot = await runValidation({ manifestPath, runCommands: false });
  assert.match(invalidRoot.errors.join("\n"), /source_root must be vendor\/paa-contracts/);
});

test("contract checks reject missing OpenAPI pins and non-file mirrors as structured failures", async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, "paa.target.json");
  const relative = "specs/openapi/model-api.yaml";
  const lockFile = path.join(root, "paa.lock.json");
  const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  fs.rmSync(path.join(root, "vendor/paa-contracts", relative));
  fs.writeFileSync(lockFile, JSON.stringify({ ...lock, contract_files: lock.contract_files.filter((file) => file !== relative) }));
  const withoutPin = await runValidation({ manifestPath, runCommands: false });
  assert.match(withoutPin.errors.join("\n"), /lock is missing required OpenAPI contract: specs\/openapi\/model-api\.yaml/);

  const brokenMirror = path.join(root, "specs", "schemas", "message.json");
  fs.rmSync(brokenMirror);
  fs.mkdirSync(brokenMirror);
  const unreadable = await runValidation({ manifestPath, runCommands: false });
  assert.match(unreadable.errors.join("\n"), /Cannot read local contract mirror specs\/schemas\/message\.json: Expected a regular file/);
});

test("contract validation checks the complete set of files against the pinned source tree", async (t) => {
  const { source, commit } = gitSourceFixture({ ...CURRENT_CONTRACTS, "contracts/schemas/additional.json": "{}" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-source-target-"));
  t.after(() => {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  writeContractFixture(root, commit, [], CURRENT_CONTRACTS);
  const result = await runValidation({ manifestPath: path.join(root, "paa.target.json"), sourceCheckout: source, runCommands: false });
  assert.match(result.errors.join("\n"), /Pinned PAA source .* contract file set differs/);
});

const TRACE = [
  "| Criterion | Scope | Proof route |",
  "| --- | --- | --- |",
  "| AC-5.4 | implementation | [ARCH-5](arch-tests.md#provider-failure) |",
  "| AC-16.4 | repo | [ARCH-35](arch-tests.md#reporting) |",
  ""
].join("\n");

function evidenceFixture(t) {
  const { source, commit } = gitSourceFixture(CURRENT_CONTRACTS, TRACE);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paa-validator-evidence-target-"));
  t.after(() => {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  writeContractFixture(root, commit, [{ command: "node -e \"process.exit(0)\"" }], CURRENT_CONTRACTS);
  const { commit: targetRevision } = commitFixture(root);
  return {
    root, source, commit, manifestPath: path.join(root, "paa.target.json"),
    evidenceFile: path.join(source, "evidence.json"),
    writeEvidence(criteria, overrides) {
      const evidence = { target: "fixture", architecture_commit: commit, target_revision: targetRevision, criteria, ...overrides };
      fs.writeFileSync(this.evidenceFile, JSON.stringify(evidence));
    }
  };
}

test("the pinned acceptance trace reports every criterion without proof when commands alone pass", async (t) => {
  const { manifestPath, source, commit } = evidenceFixture(t);
  const result = await runValidation({ manifestPath, sourceCheckout: source });
  assert.deepEqual(result.errors, []);
  assert.ok(result.checks.some((check) => check.ok && check.name.startsWith("target command:")));
  assert.equal(result.architecture_commit, commit);
  assert.equal(result.criterion_trace.status, "available");
  assert.deepEqual(result.criteria, [
    { id: "AC-5.4", scope: "implementation", proof_routes: [{ name: "ARCH-5", path: "arch-tests.md#provider-failure" }], status: "without-proof", evidence: [] },
    { id: "AC-16.4", scope: "repo", proof_routes: [{ name: "ARCH-35", path: "arch-tests.md#reporting" }], status: "without-proof", evidence: [] }
  ]);
});

test("the accepted source ref and its working copy cannot replace the locked acceptance trace", async (t) => {
  const { manifestPath, source, commit } = evidenceFixture(t);
  const tracePath = path.join(source, "conformance/acceptance-criteria.md");
  fs.writeFileSync(tracePath, TRACE.replace("AC-5.4", "AC-99.1"));
  execFileSync("git", ["-C", source, "commit", "-qam", "change criterion trace"]);
  fs.writeFileSync(tracePath, TRACE.replace("AC-5.4", "AC-99.2"));
  const result = await runValidation({ manifestPath, sourceCheckout: source, sourceRef: "HEAD", runCommands: false });
  assert.deepEqual(result.errors, []);
  assert.equal(result.architecture_commit, commit);
  assert.deepEqual(result.criteria.map((criterion) => criterion.id), ["AC-5.4", "AC-16.4"]);
});

test("explicit evidence marks only its supplied criteria and records failure despite passing commands", async (t) => {
  const data = evidenceFixture(t);
  const { manifestPath, source, evidenceFile } = data;
  data.writeEvidence({ "AC-5.4": { status: "pass", evidence: ["Log verifies terminal provider_error."] } });
  const passing = await runValidation({ manifestPath, sourceCheckout: source, evidenceFile });
  assert.deepEqual(passing.errors, []);
  assert.deepEqual(passing.criteria.map((criterion) => criterion.status), ["pass", "without-proof"]);
  const incomplete = await runValidation({ manifestPath, sourceCheckout: source, evidenceFile, requireEvidence: true, runCommands: false });
  assert.match(incomplete.errors.join("\n"), /missing for 1 of 2 criteria/);
  data.writeEvidence({
    "AC-5.4": { status: "pass", evidence: ["Log verifies terminal provider_error."] },
    "AC-16.4": { status: "pass", evidence: ["Review verified criterion reporting."] }
  });
  const complete = await runValidation({ manifestPath, sourceCheckout: source, evidenceFile, requireEvidence: true, runCommands: false });
  assert.deepEqual(complete.errors, []);
  data.writeEvidence({ "AC-5.4": { status: "fail", evidence: ["The provider returned no canonical failure event."] } });
  const failing = await runValidation({ manifestPath, sourceCheckout: source, evidenceFile });
  assert.match(failing.errors.join("\n"), /AC-5.4 has failed evidence/);
  assert.equal(failing.criteria[0].status, "fail");
  assert.ok(failing.checks.every((check) => check.ok));
});

test("evidence rejects unverified passes, unknown criterion IDs and stale snapshots", async (t) => {
  const data = evidenceFixture(t);
  const { root, manifestPath, source, evidenceFile } = data;
  const validate = () => runValidation({ manifestPath, sourceCheckout: source, evidenceFile, runCommands: false });
  data.writeEvidence({ "AC-5.4": { status: "pass", evidence: [] }, "AC-99.1": { status: "pass", evidence: ["invented"] } });
  let result = await validate();
  assert.match(result.errors.join("\n"), /AC-5\.4 needs a valid status and evidence/);
  assert.match(result.errors.join("\n"), /unknown criterion AC-99\.1/);
  assert.ok(result.criteria.every((criterion) => criterion.status === "without-proof"));
  data.writeEvidence({ "AC-5.4": { status: "pass", evidence: ["old snapshot log"] } }, { target_revision: "0".repeat(40) });
  assert.match((await validate()).errors.join("\n"), /match the current target Git revision/);
  data.writeEvidence({ "AC-5.4": { status: "pass", evidence: ["log"] } });
  fs.writeFileSync(path.join(root, "untracked-source.txt"), "new implementation");
  result = await validate();
  assert.match(result.errors.join("\n"), /clean target worktree/);
  assert.equal(result.target_dirty, true);
  assert.ok(result.criteria.every((criterion) => criterion.status === "without-proof"));
});

test("evidence requires the manifest and lock to belong to the target revision", async (t) => {
  const data = evidenceFixture(t);
  const { root, manifestPath, source, evidenceFile } = data;
  const alternateManifest = path.join(source, "alternate-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  fs.writeFileSync(alternateManifest, JSON.stringify({ ...manifest, root }));
  data.writeEvidence({ "AC-5.4": { status: "pass", evidence: ["log"] } });
  const result = await runValidation({ manifestPath: alternateManifest, sourceCheckout: source, evidenceFile, runCommands: false });
  assert.match(result.errors.join("\n"), /manifest and lock to be tracked/);
  assert.equal(result.target_dirty, false);
  assert.equal(result.criteria[0].status, "without-proof");
});

test("CLI rejects invalid options and emits a JSON report for the pinned criteria", (t) => {
  const { manifestPath, source } = evidenceFixture(t);
  const cli = path.join(__dirname, "../bin/paa-validate.js");
  const base = [cli, "--target", manifestPath, "--source-checkout", source];
  for (const extra of [
    ["--typo"], ["--source-ref"], ["--commands-only", "--contracts-only"],
    ["--contracts-only", "--docker-image", "node"], ["--target", manifestPath]
  ]) {
    const result = spawnSync(process.execPath, [...base, ...extra], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
  }
  const json = spawnSync(process.execPath, [...base, "--json"], { encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.criteria.length, 2);
  assert.equal(report.criteria[0].status, "without-proof");
  assert.ok(report.checks.every((check) => check.ok));

  const withoutSource = spawnSync(process.execPath, [cli, "--target", manifestPath, "--contracts-only", "--json"], { encoding: "utf8" });
  assert.equal(withoutSource.status, 0, withoutSource.stderr);
  assert.equal(JSON.parse(withoutSource.stdout).criterion_trace.status, "unavailable");
});
