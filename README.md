# Agentic AI Control Plane

A local execution kernel for bounded, versioned tasks. It is built to answer a question that comes up as soon as a model-driven task can change something outside its own process: **what should a replacement worker do when the previous worker may have acted, but never saved the acknowledgment?**

Retrying can duplicate the effect. Stopping every interrupted run throws away work that can be recovered. The kernel makes that decision explicit: reuse a validated checkpoint, reconcile a matching receipt, or stop with the effect outcome marked unknown. PostgreSQL fences stale workers out of local writes; it cannot undo or lock a remote effect.

This is intentionally a single-operator CLI and one database. It makes the recovery policy inspectable and reproducible without a broker, hosted service, or paid model. The synthetic effect fixture controls when a request takes effect and when the acknowledgment arrives, so tests can verify both facts independently.

**Current scope:** one PostgreSQL worker runs a synthetic effect task, a model text task, and a model task with one read-only tool. It records attempts, effect certainty, failure disposition and metadata spans. Transient fixture receipt lookups can retry; an ambiguous effect or chat POST never does. A separate scripted evaluation reports execution, grades and accounting coverage independently.

## Run locally (Bash / Git Bash)

Use Node **24.13.0**, npm **11.8.0**, and Docker with Compose. `compose.yaml` provisions an isolated PostgreSQL **17.11** on a dynamically allocated loopback port. The fixture credentials below are only for this disposable database. Never target an existing project database. If the pinned image isn't cached, Compose downloads it.

```bash
npm ci --no-audit --no-fund
npm run typecheck
npm run lint
npm run build
docker compose up -d --wait --wait-timeout 60
address=$(docker compose port postgres 5432)
export CP_TEST_DATABASE_URL="postgresql://cp:cp-local-fixture@$address/control_plane_test"
export DATABASE_URL="$CP_TEST_DATABASE_URL"
npm run cp -- migrate
npm run cp -- readiness
npm test -- --reporter=verbose
```

For an interactive demo, start `npm run cp -- fixture` in another terminal and leave it running. Copy its printed URL into the original shell:

```bash
export CP_FAKE_URL='<URL printed by the fixture>'
npm run cp -- run fake-effect-v1 --provider fake
npm run cp -- status
npm run cp -- status '<run ID from run>'
npm run cp -- resume '<run ID from run>'
```

`resume` handles one eligible run per invocation, or prints `null` when none is claimed. `cancel <run ID>` wins only before dispatch begins; it cannot undo an in-flight effect. You can stop the fixture with Ctrl-C after this demo. Keep PostgreSQL running for the optional examples below, then `docker compose down` to discard it.

### Run a durable model task locally

After migrating the disposable database, start `ollama serve` if needed. With Ollama on `127.0.0.1:11434` and a model shown by `ollama list` (replace the tag if needed):

```bash
export CP_MODEL=qwen2.5-coder:7b CP_PROVIDER_URL=http://127.0.0.1:11434 CP_PROVIDER_AUTH=none
npm run cp -- run model-text-v1 --provider ollama --message 'Reply with a brief greeting.'
npm run cp -- run model-text-v1 --provider openai-compatible --message 'Reply with a brief greeting.'
npm run cp -- status '<run ID>'
```

Both commands use the same local engine through different wire protocols. `model-text-length-v1` allows exactly one `text_length` call; models that don't return a valid call fail rather than invoking another tool. `cp probe` is available for testing a protocol without PostgreSQL. See [provider configuration](docs/providers.md).

### Reproduce the evaluation

With `CP_TEST_DATABASE_URL` still pointing to the disposable database and the project built, run `npm run -s eval:v1 > report.json`. The harness drives the built CLI and PostgreSQL through 12 fixed cases and three replicates, using scripted HTTP, not model inference. See [benchmark methodology](docs/benchmarking.md).

## How the proof works

The parent test process keeps the synthetic HTTP service and its receipt ledger alive while it kills the worker. Tests wait for an explicit barrier, inspect database and fixture evidence, wait for database-observed lease expiry, and start a replacement. A positive receipt is not the same as another POST. See [testing strategy](docs/testing-strategy.md), [architecture](docs/architecture.md), and [limitations](docs/limitations.md).

Dependencies: `pg` provides PostgreSQL connections and transactions; Drizzle provides typed schema and ordinary queries. TypeScript compiles and checks types; `@types/node` and `@types/pg` supply declarations; ESLint and its TypeScript parser lint source; Vitest runs tests. No HTTP framework or hosted model is required.

## Evidence and release status

The [first durability checkpoint passed GitHub Actions](https://github.com/bdaly3412/agentic-ai-control-plane/actions/runs/45908737343) on commit `fa361fcac5333ed3708e74df673250de4e4ac07d`. That run covered the synthetic slice, not hosted inference or production load. To verify a newer checkout against its exact CI run:

```bash
sha=$(git rev-parse HEAD)
gh run list --workflow ci.yml --commit "$sha" --json databaseId,headSha,status,conclusion,url
# Replace <run-id> with the matching databaseId:
gh run watch <run-id> --exit-status
gh run view <run-id> --json headSha,status,conclusion,url
```

Acceptance requires a completed, successful run with `headSha` equal to `$sha`. See [limitations](docs/limitations.md) for what CI does not establish.

## Documentation

- [Architecture](docs/architecture.md) — lifecycle, journal, ownership, and recovery.
- [Testing strategy](docs/testing-strategy.md) — real PostgreSQL, crash barriers, and what is counted.
- [Security](docs/security.md) — trust boundaries, data handling, and limits.
- [Telemetry](docs/telemetry.md) — persisted span fields and GenAI mapping.
- [Providers](docs/providers.md) — protocol differences, local probes, and library configuration.
- [Benchmarking](docs/benchmarking.md) — fixture matrix, grading, timing and synthetic cost coverage.
- [Engineering defence](docs/DEFENCE.md) — design choices and rejected alternatives.
- [Architecture decisions](docs/adr/) — decision records for changes with lasting consequences.
- [Contributing](CONTRIBUTING.md) — how to test, document, and review a change.
