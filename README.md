# PAA Conformance Validator

Dependency-free, language-neutral validator for the Personal AI Architecture.
It runs pinned contract checks, target commands, and controlled Gateway and
provider probes. Each template supplies a `paa.target.json` manifest.

## Contract and command checks

Run the validator from this checkout. These examples use the workspace's PAA
source checkout and compare the complete pinned OpenAPI and schema file set
with the locally fetched accepted ref.

```bash
node bin/paa-validate.js --target ../../ts-architecture-template/paa.target.json \
  --source-checkout ../../personal-ai-architecture --source-ref origin/main

node bin/paa-validate.js --target ../python-architecture-template/paa.target.json \
  --source-checkout ../../personal-ai-architecture --source-ref origin/main

node bin/paa-validate.js --target ../go-architecture-template/paa.target.json \
  --source-checkout ../../personal-ai-architecture --source-ref origin/main --docker-image golang:1.22-alpine

node bin/paa-validate.js --target ../rust-architecture-template/paa.target.json \
  --source-checkout ../../personal-ai-architecture --source-ref origin/main

node bin/paa-validate.js --target ../java-architecture-template/paa.target.json \
  --source-checkout ../../personal-ai-architecture --source-ref origin/main --docker-image maven:3.9-eclipse-temurin-17-alpine
```

The validator checks the target manifest, lock, vendored and mirrored bytes,
and every command in the manifest. The vendored and mirrored checks can run
without a source checkout. Use `--contracts-only` or `--commands-only` to
isolate either side. The historical `specs/` and current `contracts/` layouts
are supported. A pin with a different file set or contents fails when
`--source-ref` is supplied.

Docker mode requires an image with `sh` and the target toolchain. The template
mounts at `/work` and commands use the current user ID so the operator owns
generated files. The default per-command timeout is five minutes and can be
overridden with `--command-timeout-ms`. Run native builds and live checks
sequentially within a checkout if they share build outputs.

To run each template's native aggregate check from its own checkout, use the
commands below.

| Template | Native aggregate command |
|---|---|
| TypeScript | `npm run check:conformance && npm test && npm run acceptance:check` |
| Python | `python scripts/validate.py --source-checkout <PAA checkout>` |
| Go | `go run ./cmd/validate` |
| Rust | `cargo run --bin paa-validate -- --source-checkout <PAA checkout>` |
| Java | `sh scripts/validate.sh && mvn -q test` |

To add a template, define its name, language, optional root and lock path,
and a nonempty list of commands for its applicable typecheck, unit,
integration, conformance and acceptance checks.

## Live Gateway check

`paa-live-target` starts the manifest's `live.start` command with temporary
owner credentials, Auth state and Memory. It checks authentication, malformed
public requests, SSE events and completion, message and metadata fidelity,
search and pagination, and conversation recovery and continuation after a
restart. If the manifest declares `live.export_path`, it checks authenticated
export, message fidelity, and exclusion of test credentials. The two-MiB
request probe reports whether it observed HTTP 413 at that size. Acceptance of
that sample leaves the configured transport limit to verify separately.

```bash
node bin/paa-live-target.js --target ../../ts-architecture-template/paa.target.json
node bin/paa-live-target.js --target ../java-architecture-template/paa.target.json --docker-image maven:3.9-eclipse-temurin-17-alpine
```

Use `node bin/paa-live.js --url http://127.0.0.1:8000 --api-key <test-token>`
to check a running test service. The command creates test conversations. Use
an HTTPS URL outside loopback.

Docker Gateway checks use OpenSSL to generate a temporary certificate and
verify TLS on the loopback port mapping. A legacy HTTP listener can use the
same loopback mapping and will report Gateway TLS as `without-proof`.

## Live provider check

`paa-provider-target` uses an OpenAI-compatible fixture and synthetic requests.
With `live.preference_path` it checks two models and two provider profiles
without restarting. It verifies actual dispatch and saved provenance,
canonical model and capability errors, context overflow, truncated-stream
recovery, and preference persistence after restart. The concurrency probe
holds a model stream open and checks that an independent conversation can
proceed while a second turn in the active conversation waits or is explicitly
refused. Without `live.preference_path`, the validator tests selection at
startup and reports live swaps as `without-proof`.

```bash
node bin/paa-provider-target.js --target ../../ts-architecture-template/paa.target.json --json
```

The Docker provider fixture uses HTTPS by default and supplies its temporary CA
to the adapter. Use `--docker-provider-http` for adapters requiring HTTP to the
fixture. This flag applies to the synthetic provider connection.

Each live command supports `--json` and exits nonzero for a failed check.
A `without-proof` row records missing evidence, such as whether the owner saw a
destination disclosure before dispatch. Each `proofRoutes` entry identifies a
related PAA test. A portable probe can cover part of that test.

## Criterion evidence

Supply `--source-checkout` to load the acceptance trace at the exact locked
architecture commit. PAA v1.1 has 87 rows. Each criterion starts as
`without-proof` even when the requested commands pass. Depending on its proof
route, evidence may come from portable probes, a native test, an
implementation review, or a deployment or release run.

Pass `--evidence <file.json>` to import reviewed findings. Set `target` to the
manifest name and use full Git commit IDs.

```json
{
  "target": "Example template",
  "target_revision": "<target commit>",
  "architecture_commit": "<PAA lock commit>",
  "criteria": {
    "AC-9.7": {
      "status": "pass",
      "evidence": ["records/arch-25.md sections 2–4"]
    },
    "AC-9.6": {
      "status": "without-proof",
      "evidence": ["Published release verification was outside this template review."]
    }
  }
}
```

The validator checks that the evidence names known criteria and matches the
architecture pin and clean target revision. Reviewers assess the referenced
evidence. A `pass` or `fail` requires at least one reference or proof note.
A failed criterion exits nonzero. Add `--require-evidence` to also fail when
criterion evidence is missing. Keep an untracked evidence file outside the
target checkout.

Run the validator's regression suite with `npm test`.
