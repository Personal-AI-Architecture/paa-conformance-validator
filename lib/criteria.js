const { execFileSync } = require("node:child_process");
const { readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");

const TRACE_PATH = "conformance/acceptance-criteria.md";
const GIT_SHA = /^[a-f0-9]{40}$/;
const STATUSES = new Set(["pass", "fail", "without-proof"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function inspectTargetRevision(targetRoot) {
  try {
    const checkout = git(targetRoot, ["rev-parse", "--show-toplevel"]).trim();
    const revision = git(checkout, ["rev-parse", "--verify", "HEAD"]).trim();
    const dirty = git(checkout, ["status", "--porcelain", "--untracked-files=normal"]).trim() !== "";
    return { checkout, revision, dirty };
  } catch {
    return { revision: null, dirty: null };
  }
}

function inputsTracked(checkout, files) {
  try {
    const trackedPaths = files.map((file) => path.relative(checkout, realpathSync(file)));
    git(checkout, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", ...trackedPaths]);
    return true;
  } catch {
    return false;
  }
}

function unavailable(reason) {
  return { status: "unavailable", reason };
}

function loadTrace(sourceCheckout, architectureCommit) {
  if (!sourceCheckout) return unavailable("Supply --source-checkout to load the pinned acceptance criteria.");
  if (!GIT_SHA.test(architectureCommit || "")) return unavailable("The contract lock has no valid architecture commit.");
  let markdown;
  try {
    markdown = git(sourceCheckout, ["show", `${architectureCommit}:${TRACE_PATH}`]);
  } catch {
    return unavailable(`Cannot read ${TRACE_PATH} at the pinned architecture commit.`);
  }
  const criteria = [];
  const ids = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    if (!/^\s*\|\s*AC-/.test(line)) continue;
    const row = /^\s*\|\s*(AC-\d+\.\d+)\s*\|\s*(implementation|repo)\s*\|\s*([^|]+)\s*\|\s*$/.exec(line);
    if (!row || ids.has(row[1])) return unavailable("The pinned acceptance trace contains a malformed or duplicate criterion.");
    const [, id, scope, links] = row;
    const proofRoutes = [...links.matchAll(/\[([^\]]+)]\(([^)]+)\)/g)]
      .map(([, name, path]) => ({ name, path }));
    if (!proofRoutes.length) return unavailable(`The pinned acceptance trace does not specify a proof route for ${id}.`);
    ids.add(id);
    criteria.push({ id, scope, proof_routes: proofRoutes, status: "without-proof", evidence: [] });
  }
  if (!criteria.length) return unavailable("The pinned acceptance trace contains no criteria.");
  return { status: "available", path: TRACE_PATH, criteria };
}

function readEvidence(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read criterion evidence JSON: ${error.message}`);
  }
}

function applyEvidence(file, trace, target, architectureCommit, before, revision, inputs, errors) {
  if (trace.status !== "available") {
    errors.push("Criterion evidence requires a readable pinned acceptance trace.");
    return;
  }
  let claims;
  try {
    claims = readEvidence(file);
  } catch (error) {
    errors.push(error.message);
    return;
  }
  if (!isRecord(claims) || !isRecord(claims.criteria)) {
    errors.push("Criterion evidence must be an object with a criteria map.");
    return;
  }
  if (claims.target !== target || claims.architecture_commit !== architectureCommit) {
    errors.push("Criterion evidence target and architecture_commit must match the target manifest and lock.");
    return;
  }
  if (!GIT_SHA.test(revision.revision || "") || claims.target_revision !== revision.revision || revision.dirty !== false ||
      before?.revision !== revision.revision || before?.dirty !== false) {
    errors.push("Criterion evidence must match the current target Git revision with a clean target worktree.");
    return;
  }
  if (!inputsTracked(revision.checkout, inputs)) {
    errors.push("Criterion evidence requires the target manifest and lock to be tracked in that Git worktree.");
    return;
  }
  const criteria = new Map(trace.criteria.map((item) => [item.id, item]));
  for (const [id, claim] of Object.entries(claims.criteria)) {
    if (!criteria.has(id)) {
      errors.push(`Criterion evidence refers to unknown criterion ${id}.`);
      continue;
    }
    if (!isRecord(claim) || !STATUSES.has(claim.status) || !Array.isArray(claim.evidence) ||
        claim.evidence.some((item) => typeof item !== "string" || !item.trim()) ||
        (claim.status !== "without-proof" && claim.evidence.length === 0)) {
      errors.push(`Criterion evidence for ${id} needs a valid status and evidence for any pass or fail.`);
      continue;
    }
    Object.assign(criteria.get(id), { status: claim.status, evidence: claim.evidence });
    if (claim.status === "fail") errors.push(`Criterion ${id} has failed evidence.`);
  }
}

function criterionReport({ target, targetRoot, manifestPath, lockFile, sourceCheckout, architectureCommit, before, evidenceFile, errors }) {
  const revision = inspectTargetRevision(targetRoot);
  const trace = loadTrace(sourceCheckout, architectureCommit);
  if (evidenceFile !== undefined) {
    applyEvidence(evidenceFile, trace, target, architectureCommit, before, revision, [manifestPath, lockFile], errors);
  }
  const { criteria = null, ...criterionTrace } = trace;
  return {
    target_revision: revision.revision,
    target_dirty: revision.dirty,
    architecture_commit: architectureCommit ?? null,
    criterion_trace: criterionTrace,
    criteria
  };
}

module.exports = { criterionReport, inspectTargetRevision };
