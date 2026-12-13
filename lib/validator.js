const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const { criterionReport, inspectTargetRevision } = require("./criteria.js");
const { targetDescriptor, assertContainerImage } = require("./target-manifest.js");

const GIT_SHA = /^[a-f0-9]{40}$/;

const REQUIRED_GATEWAY_PATHS = [
  "/conversations/messages",
  "/conversations",
  "/conversations/{id}",
  "/conversations/{id}/messages"
];

const REQUIRED_SCHEMAS = {
  "specs/schemas/configuration.json": ["memory_root", "provider_adapter", "auth_mode", "tool_sources"],
  "specs/schemas/identity.json": ["id", "type", "display_name", "status", "created"],
  "specs/schemas/message.json": ["role", "content"],
  "specs/schemas/policy.json": ["subject", "resource", "action", "effect"],
  "specs/schemas/tool-definition.json": ["name", "description", "parameters"]
};

const CURRENT_REQUIRED_SCHEMAS = {
  ...Object.fromEntries(Object.entries(REQUIRED_SCHEMAS).map(([file, required]) => [file.replace(/^specs\//, "contracts/"), required])),
  "contracts/schemas/auth-context.json": ["actor", "authentication_id", "authenticated_at", "correlation_id"],
  "contracts/schemas/authentication-result.json": ["authenticated", "reason", "correlation_id"],
  "contracts/schemas/authorization-request.json": ["actor_id", "resource", "action", "correlation_id"],
  "contracts/schemas/authorization-result.json": ["allowed", "reason", "audit_id", "correlation_id"],
  "contracts/schemas/approval-request.json": ["request_id", "tool_name", "summary", "status", "created_at", "expires_at"],
  "contracts/schemas/approval-decision.json": ["request_id", "decision", "decided_at"],
  "contracts/schemas/audit-record.json": ["id", "occurred_at", "event", "actor_id", "action", "result", "correlation_id"]
};
CURRENT_REQUIRED_SCHEMAS["contracts/schemas/tool-definition.json"] = ["name", "description", "parameters", "source", "visibility"];

function contractLayout(files, errors) {
  if (!Array.isArray(files) || files.length === 0 || files.some((file) => typeof file !== "string")) {
    errors.push("paa.lock.json contract_files must be a nonempty array of paths.");
    return undefined;
  }
  if (files.some((file) => file.includes("\\") || file.includes("\0") || path.posix.normalize(file) !== file)) {
    errors.push("paa.lock.json contract_files must contain normalized repository-relative paths.");
    return undefined;
  }
  const prefix = files.every((file) => file.startsWith("contracts/")) ? "contracts"
    : files.every((file) => file.startsWith("specs/")) ? "specs" : undefined;
  if (!prefix) {
    errors.push("paa.lock.json contract_files must use only specs/ or only contracts/ paths.");
  }
  if (new Set(files).size !== files.length) {
    errors.push("paa.lock.json contract_files contains duplicate paths.");
  }
  return prefix;
}

function readContract(filePath, label, errors) {
  try {
    if (!fs.lstatSync(filePath).isFile()) throw new Error("Expected a regular file.");
    return fs.readFileSync(filePath);
  } catch (error) {
    errors.push(`Cannot read ${label}: ${error.message}`);
    return undefined;
  }
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) {
    return [];
  }

  const files = [];
  const queue = [directory];
  while (queue.length > 0) {
    const current = queue.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(directory, fullPath).split(path.sep).join("/"));
      }
    }
  }
  return files.sort();
}

function readJson(filePath, label, errors) {
  try {
    if (!fs.statSync(filePath).isFile()) throw new Error("Expected a regular file.");
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    errors.push(`${label} is not valid JSON: ${error.message}`);
    return undefined;
  }
}

function checkContractSource({ vendored, lock, sourceCheckout, sourceRef, layout, errors }) {
  if (!sourceCheckout) {
    if (sourceRef) errors.push("--source-ref requires --source-checkout.");
    return;
  }

  if (!fs.existsSync(path.join(sourceCheckout, ".git"))) {
    errors.push(`PAA source checkout is not a Git repository: ${sourceCheckout}`);
    return;
  }

  function listSourceFiles(ref) {
    return execFileSync("git", ["-C", sourceCheckout, "ls-tree", "-r", "--name-only", ref, "--", `${layout}/openapi`, `${layout}/schemas`], { encoding: "utf8" })
      .trim().split("\n").filter(Boolean).sort();
  }

  const lockedFiles = [...lock.contract_files].sort();
  try {
    if (listSourceFiles(lock.commit).join("\n") !== lockedFiles.join("\n")) {
      errors.push(`Pinned PAA source ${lock.commit} contract file set differs from paa.lock.json.`);
    }
  } catch (error) {
    errors.push(`Unable to check pinned PAA source tree ${lock.commit}: ${error.message}`);
  }

  for (const [relativeFile, vendorBytes] of vendored) {
    try {
      const sourceBytes = execFileSync("git", ["-C", sourceCheckout, "show", `${lock.commit}:${relativeFile}`]);
      if (!sourceBytes.equals(vendorBytes)) {
        errors.push(`Vendored contract differs from ${lock.commit}:${relativeFile}.`);
      }
    } catch (error) {
      errors.push(`Unable to read pinned PAA source ${relativeFile}: ${error.message}`);
    }
  }

  if (!sourceRef || !layout) return;
  try {
    const acceptedCommit = execFileSync("git", ["-C", sourceCheckout, "rev-parse", "--verify", "--end-of-options", `${sourceRef}^{commit}`], { encoding: "utf8" }).trim();
    const sourceFiles = listSourceFiles(acceptedCommit);
    if (sourceFiles.join("\n") !== lockedFiles.join("\n")) {
      errors.push(`Source ref ${sourceRef} contract file set differs from the pinned template. Re-pin before claiming current PAA alignment.`);
      return;
    }
    for (const [relativeFile, vendorBytes] of vendored) {
      const sourceBytes = execFileSync("git", ["-C", sourceCheckout, "show", `${acceptedCommit}:${relativeFile}`]);
      if (!sourceBytes.equals(vendorBytes)) {
        errors.push(`Pinned template contract differs from ${sourceRef}:${relativeFile}.`);
      }
    }
  } catch (error) {
    errors.push(`Unable to check PAA source ref ${sourceRef}: ${error.message}`);
  }
}

function checkContracts({ targetRoot, lock, sourceCheckout, sourceRef }) {
  const errors = [];
  const mirrorRoot = targetRoot;
  const layout = contractLayout(lock.contract_files, errors);

  if (lock.repository !== "https://github.com/Personal-AI-Architecture/the-architecture.git") {
    errors.push("paa.lock.json repository must point to the PAA architecture repository.");
  }
  if (lock.ref !== "main") {
    errors.push("paa.lock.json ref must be main.");
  }
  if (typeof lock.commit !== "string" || !GIT_SHA.test(lock.commit)) {
    errors.push("paa.lock.json commit must be a full 40-character SHA.");
  }
  if (lock.source_root !== "vendor/paa-contracts") {
    errors.push("paa.lock.json source_root must be vendor/paa-contracts.");
  }
  if (errors.length) return errors;

  const vendorRoot = path.join(targetRoot, lock.source_root);
  const files = lock.contract_files;
  let actualFiles;
  try {
    actualFiles = listFiles(vendorRoot);
  } catch (error) {
    errors.push(`Cannot list vendored contracts: ${error.message}`);
    return errors;
  }
  const expectedFiles = [...files].sort();
  if (actualFiles.join("\n") !== expectedFiles.join("\n")) {
    errors.push(`Vendored contract file set differs from paa.lock.json.`);
  }

  const mirrors = new Map();
  const vendored = new Map();
  for (const relativeFile of files) {
    const vendorPath = path.join(vendorRoot, relativeFile);
    const mirrorPath = path.join(mirrorRoot, relativeFile);
    const vendorBytes = readContract(vendorPath, `vendored contract ${relativeFile}`, errors);
    const mirrorBytes = readContract(mirrorPath, `local contract mirror ${relativeFile}`, errors);
    if (vendorBytes) vendored.set(relativeFile, vendorBytes);
    if (vendorBytes && crypto.createHash("sha256").update(vendorBytes).digest("hex") !== lock.sha256?.[relativeFile]) {
      errors.push(`Hash drift in vendored contract: ${relativeFile}.`);
    }
    if (vendorBytes && mirrorBytes && !vendorBytes.equals(mirrorBytes)) {
      errors.push(`Local contract mirror differs from vendored source: ${relativeFile}.`);
    }
    mirrors.set(relativeFile, mirrorBytes?.toString("utf8"));
  }

  for (const name of ["gateway-api", "gateway-agent-loop", "model-api"]) {
    const contract = `${layout}/openapi/${name}.yaml`;
    if (!mirrors.has(contract)) errors.push(`Contract lock is missing required OpenAPI contract: ${contract}.`);
  }
  const gatewayApi = mirrors.get(`${layout}/openapi/gateway-api.yaml`) ?? "";
  const agentLoop = mirrors.get(`${layout}/openapi/gateway-agent-loop.yaml`) ?? "";
  const model = mirrors.get(`${layout}/openapi/model-api.yaml`) ?? "";

  for (const route of REQUIRED_GATEWAY_PATHS) {
    const escaped = route.replace(/[{}]/g, "\\$&");
    if (!new RegExp(`^  ${escaped}:`, "m").test(gatewayApi)) {
      errors.push(`Gateway API path is missing: ${route}.`);
    }
  }
  if (/^  \/chat:/m.test(gatewayApi) || /conversation_id\}/.test(gatewayApi)) {
    errors.push("Gateway API contains a non-PAA route or path parameter.");
  }
  for (const marker of ["SendMessageRequest", "ConversationList", "Conversation", "ClientSSEStream"]) {
    if (!new RegExp(`^    ${marker}:\\s*$`, "m").test(gatewayApi)) {
      errors.push(`Gateway schema is missing: ${marker}.`);
    }
  }
  const agentLoopMarkers = layout === "contracts"
    ? ["/agent-loop/chat:", "AgentLoopRequest:", "RequestMetadata:", "SSEStream:", "auth_context:"]
    : ["/agent-loop/chat:", "AgentLoopRequest:", "RequestMetadata:", "SSEStream:", "X-Actor-ID", "X-Actor-Permissions"];
  for (const marker of agentLoopMarkers) {
    if (!agentLoop.includes(marker)) {
      errors.push(`Gateway-Agent Loop contract is missing: ${marker}.`);
    }
  }
  for (const marker of ["/completions:", "CompletionRequest:", "CompletionStream:"]) {
    if (!model.includes(marker)) {
      errors.push(`Model API contract is missing: ${marker}.`);
    }
  }
  if (/^  \/model\/chat\/completions:/m.test(model)) {
    errors.push("Model API promotes a provider-native route into the PAA contract.");
  }

  const schemas = layout === "contracts" ? CURRENT_REQUIRED_SCHEMAS : REQUIRED_SCHEMAS;
  for (const [relativeFile, requiredKeys] of Object.entries(schemas)) {
    if (!mirrors.has(relativeFile)) {
      errors.push(`Contract lock is missing required schema: ${relativeFile}.`);
    }
    const text = mirrors.get(relativeFile);
    if (text === undefined) continue;
    let schema;
    try {
      schema = JSON.parse(text);
    } catch (error) {
      errors.push(`${relativeFile} is not valid JSON: ${error.message}`);
      continue;
    }
    if (!isRecord(schema) || schema.type !== "object") {
      errors.push(`${relativeFile} must define an object schema.`);
      continue;
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of requiredKeys) {
      if (!required.includes(key)) {
        errors.push(`${relativeFile} is missing required field: ${key}.`);
      }
    }
  }

  checkContractSource({ vendored, lock, sourceCheckout, sourceRef, layout, errors });
  return errors;
}

const DEFAULT_COMMAND_TIMEOUT = 300_000;

function executeCommand(command, args, options, timeout, abortSignal) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      ...options, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"]
    });
    let detail = "";
    let stopped;
    const append = (chunk) => { detail = (detail + chunk).slice(-4000); };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => append(error.message));
    const stop = (reason) => {
      stopped = reason;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") append(error.message);
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const interrupt = () => stop("interrupted");
    const timer = setTimeout(() => stop(`timed out after ${timeout} ms`), timeout);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", interrupt);
      resolve({ code, signal, stopped, detail: detail.trim() });
    });
    if (abortSignal?.aborted) interrupt();
    else abortSignal?.addEventListener("abort", interrupt, { once: true });
  });
}

async function runTargetCommands({ targetRoot, commands, commandImage, commandTimeoutMs, signal }) {
  const errors = [];
  const checks = [];
  for (const entry of commands) {
    if (signal?.aborted) {
      errors.push("Target command validation was interrupted.");
      break;
    }
    const name = entry.name || entry.command;
    const container = commandImage && `paa-command-${crypto.randomBytes(8).toString("hex")}`;
    const result = commandImage
      ? await executeCommand("docker", [
          "run", "--rm", "--init", "--name", container,
          ...(typeof process.getuid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
          "-e", "HOME=/tmp", "-e", "MAVEN_CONFIG=/tmp/.m2", "-e", "JAVA_TOOL_OPTIONS=-Duser.home=/tmp", "-e", "GOCACHE=/tmp/paa-go-cache",
          "-e", "PAA_VALIDATOR_TARGET=/work",
          "-v", `${targetRoot}:/work`, "-w", "/work",
          commandImage, "sh", "-c", entry.command
        ], {}, commandTimeoutMs, signal)
      : await executeCommand(entry.command, [], {
          cwd: targetRoot,
          shell: true,
          env: { ...process.env, PAA_VALIDATOR_TARGET: targetRoot }
        }, commandTimeoutMs, signal);
    const outcome = result.stopped ?? result.signal ?? `exit ${result.code ?? "unknown"}`;
    let detail = result.detail;
    if (container && result.stopped) {
      const cleanup = spawnSync("docker", ["rm", "-f", container], { encoding: "utf8", timeout: 4000 });
      if (cleanup.status !== 0 && !cleanup.stderr?.includes("No such container")) {
        errors.push(`Unable to remove target container ${container}: ${cleanup.error?.message ?? cleanup.stderr?.trim()}.`);
      }
    }
    const ok = !result.stopped && result.code === 0;
    if (!ok) detail = [outcome, detail].filter(Boolean).join("\n");
    checks.push({ name: `target command: ${name}`, ok, detail: ok ? undefined : detail });
    if (!ok) {
      errors.push(`Target command failed: ${name} (${outcome}).`);
    }
    if (signal?.aborted) break;
  }
  return { checks, errors };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value) {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function checkManifest(manifest, runCommands, errors) {
  if (!isRecord(manifest)) {
    errors.push("Target manifest must be a JSON object.");
    return;
  }
  if (!isNonemptyString(manifest.name)) errors.push("Target manifest must define name as a nonempty string.");
  if (!isNonemptyString(manifest.language)) errors.push("Target manifest must define language as a nonempty string.");
  if (manifest.contracts !== undefined && (!isRecord(manifest.contracts) ||
      (manifest.contracts.lock_file !== undefined && !isNonemptyString(manifest.contracts.lock_file)))) {
    errors.push("Target manifest contracts must be an object with a valid optional lock_file path.");
  }
  if (manifest.commands === undefined && !runCommands) return;
  if (!Array.isArray(manifest.commands) || (runCommands && manifest.commands.length === 0)) {
    errors.push(runCommands
      ? "Target manifest must define a nonempty commands array when validating commands."
      : "Target manifest commands must be an array when provided.");
    return;
  }
  for (const [index, entry] of manifest.commands.entries()) {
    if (!isRecord(entry) || !isNonemptyString(entry.command) ||
        (entry.name !== undefined && !isNonemptyString(entry.name))) {
      errors.push(`Target manifest command ${index + 1} needs a nonempty command and a valid optional name.`);
    }
  }
}

async function runValidation({
  manifestPath, sourceCheckout, sourceRef, commandImage, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT,
  evidenceFile, requireEvidence = false, runContracts = true, runCommands = true, signal
}) {
  const errors = [];
  const manifest = readJson(manifestPath, "target manifest", errors);
  let targetRoot;
  if (!errors.length) {
    checkManifest(manifest, runCommands, errors);
    if (isRecord(manifest)) {
      try { ({ root: targetRoot } = targetDescriptor(manifest, manifestPath)); }
      catch (error) { errors.push(error.message); }
    }
    try { assertContainerImage(commandImage); }
    catch (error) { errors.push(error.message); }
    if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1 || commandTimeoutMs > 2_147_483_647) {
      errors.push("Command timeout must be a positive integer no larger than 2147483647 ms.");
    }
  }
  const checks = [{ name: "target manifest", ok: errors.length === 0 }];
  const target = isNonemptyString(manifest?.name) ? manifest.name : path.basename(path.dirname(manifestPath));
  if (errors.length) {
    return {
      target, checks, errors, target_revision: null, target_dirty: null, architecture_commit: null,
      criteria: null, criterion_trace: { status: "unavailable", reason: "Target manifest is invalid." }
    };
  }

  const before = evidenceFile === undefined ? undefined : inspectTargetRevision(targetRoot);
  const lockLabel = manifest.contracts?.lock_file || "paa.lock.json";
  const lockFile = path.join(targetRoot, lockLabel);
  const lock = fs.existsSync(lockFile) ? readJson(lockFile, lockLabel, errors) : undefined;
  if (lock === undefined && !errors.length) {
    errors.push(`Missing contract lock file: ${path.relative(targetRoot, lockFile)}.`);
  } else if (lock !== undefined && !isRecord(lock)) {
    errors.push("Contract lock file must be a JSON object.");
  }
  if (runContracts && isRecord(lock)) {
    const contractErrors = checkContracts({ targetRoot, lock, sourceCheckout, sourceRef });
    checks.push({
      name: sourceCheckout ? "contract source and schema alignment" : "vendored contract lock and mirror alignment",
      ok: contractErrors.length === 0
    });
    errors.push(...contractErrors);
  }

  if (runCommands && isRecord(lock)) {
    const commandResult = await runTargetCommands({ targetRoot, commands: manifest.commands, commandImage, commandTimeoutMs, signal });
    checks.push(...commandResult.checks);
    errors.push(...commandResult.errors);
  }

  const report = criterionReport({
    target, targetRoot, manifestPath, lockFile, sourceCheckout,
    architectureCommit: typeof lock?.commit === "string" && GIT_SHA.test(lock.commit) ? lock.commit : null,
    before, evidenceFile, errors
  });
  if (requireEvidence) {
    if (!report.criteria) errors.push("Complete evidence requires a readable pinned acceptance trace.");
    else {
      const missing = report.criteria.filter(criterion => criterion.status === "without-proof");
      if (missing.length) errors.push(`Required criterion evidence is missing for ${missing.length} of ${report.criteria.length} criteria.`);
    }
  }
  return { target, checks, errors, ...report };
}

module.exports = {
  checkContracts,
  runValidation
};
