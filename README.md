# Agentic AI Control Plane

A local execution kernel for bounded, versioned tasks. It is built to answer a question that comes up as soon as a model-driven task can change something outside its own process: **what should a replacement worker do when the previous worker may have acted, but never saved the acknowledgment?**

Retrying can duplicate the effect. Stopping every interrupted run throws away work that can be recovered. The kernel makes that decision explicit: reuse a validated checkpoint, reconcile a matching receipt, or stop with the effect outcome marked unknown. PostgreSQL fences stale workers out of local writes; it cannot undo or lock a remote effect.

This is intentionally a single-operator CLI and one database. It makes the recovery policy inspectable and reproducible without a broker, hosted service, or paid model. The synthetic effect fixture controls when a request takes effect and when the acknowledgment arrives, so tests can verify both facts independently.

**Current scope:** one PostgreSQL worker runs a synthetic effect task, a model text task, and a model task with one read-only tool. It records attempts, effect certainty, failure disposition and metadata spans. Transient fixture receipt lookups can retry; an ambiguous effect or chat POST never does. A separate scripted evaluation reports execution, grades and accounting coverage independently.

## Quick start

You need Node **24.13.0**, npm **11.8.0**, and a running Docker engine with Compose (start Docker Desktop on Windows). You don't need Ollama or an API key for the demo or tests. Run these commands **inside the cloned repository**. Use one shell throughout: PowerShell and Bash set environment variables differently.

### 1. Build the CLI and start PostgreSQL

These commands work in PowerShell and Bash. If you've already built the project and Compose says PostgreSQL is `Healthy`, skip to step 2.

```text
npm ci --no-audit --no-fund
npm run build
docker compose up -d --wait --wait-timeout 60
```

The ESLint deprecation warning during install is expected with the current lockfile. It does not mean the install failed. Compose starts a disposable PostgreSQL instance on a dynamically assigned loopback port. Use the fixture credentials only with that instance.

### 2. Connect and migrate

**PowerShell (Windows):**

```powershell
$address = docker compose port postgres 5432
if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:[0-9]+$') { throw 'Start PostgreSQL with Docker Compose first.' }
$env:DATABASE_URL = "postgresql://cp:cp-local-fixture@$address/control_plane_test"
$env:CP_TEST_DATABASE_URL = $env:DATABASE_URL
```

<details>
<summary>Bash / Git Bash / WSL</summary>

```bash
address=$(docker compose port postgres 5432)
export DATABASE_URL="postgresql://cp:cp-local-fixture@$address/control_plane_test"
export CP_TEST_DATABASE_URL="$DATABASE_URL"
```

</details>

Then, in the **same terminal**, run:

```text
npm run cp -- migrate
npm run cp -- readiness
```

Both should print `{"ready":true,"migration":3}`. If you open a new terminal or recreate the container, repeat the connection block to pick up the current port. If readiness fails, run `docker compose ps` and check that PostgreSQL is healthy before retrying migration.

### 3. Run your first task (no model required)

In a **second terminal**, open the same repository folder and run `npm run -s cp -- fixture`. Leave it running. Copy the URL it prints (including the final path segment) into the **first terminal**:

**PowerShell:**

```powershell
$env:CP_FAKE_URL = Read-Host 'Paste the fixture URL'
$run = npm run -s cp -- run fake-effect-v1 --provider fake | ConvertFrom-Json
$run
npm run cp -- status $run.id
```

<details>
<summary>Bash / Git Bash / WSL</summary>

```bash
read -r -p 'Paste the fixture URL: ' CP_FAKE_URL
export CP_FAKE_URL
run=$(npm run -s cp -- run fake-effect-v1 --provider fake)
printf '%s\n' "$run"
id=$(node -p 'JSON.parse(process.argv[1]).id' "$run")
npm run cp -- status "$id"
```

</details>

Look for `state: "succeeded"`, `effectState: "checkpointed"`, and one attempt in the status JSON. `resume` handles one eligible run per invocation; it prints `null` when no run is claimed. `cancel` takes a run ID and only wins before dispatch.

### 4. See crash recovery in action

In the first terminal, run `npm run test:crash`. The tests start their own fixture and kill real worker subprocesses. Look for the cases where a matching receipt recovers the run without another POST and where no usable receipt leads to `effect_outcome_unknown`.

For the full checks, run `npm run typecheck`, `npm run lint`, and `npm test -- --reporter=verbose`. Stop the manual fixture with Ctrl+C when done. Keep PostgreSQL for the optional examples below, or run `docker compose down` to discard the local test database.

## Optional: run a local model

After migrating the disposable database, start `ollama serve` if needed. With Ollama on `127.0.0.1:11434` and a model shown by `ollama list` (replace the tag if needed):

**PowerShell:**

```powershell
$env:CP_MODEL = 'qwen2.5-coder:7b'
$env:CP_PROVIDER_URL = 'http://127.0.0.1:11434'
$env:CP_PROVIDER_AUTH = 'none'
```

**Bash / Git Bash:**

```bash
export CP_MODEL=qwen2.5-coder:7b CP_PROVIDER_URL=http://127.0.0.1:11434 CP_PROVIDER_AUTH=none
```

**Either shell:**

```text
npm run cp -- run model-text-v1 --provider ollama --message 'Reply with a brief greeting.'
npm run cp -- run model-text-v1 --provider openai-compatible --message 'Reply with a brief greeting.'
```

Copy an `id` from either result and pass it to `npm run cp -- status` to inspect the run. Both commands use the same local engine through different wire protocols. `model-text-length-v1` allows exactly one `text_length` call; models that don't return a valid call fail rather than invoking another tool. `cp probe` tests a protocol without PostgreSQL. See [provider configuration](docs/providers.md).

## Optional: reproduce the evaluation

With `CP_TEST_DATABASE_URL` still pointing to the disposable database and the project built, run `npm run -s eval:v1 > report.json`. The harness drives the built CLI and PostgreSQL through 12 fixed cases and three replicates, using scripted HTTP, not model inference. See [benchmark methodology](docs/benchmarking.md).

## How the proof works

The parent test process keeps the synthetic HTTP service and its receipt ledger alive while it kills the worker. Tests wait for an explicit barrier, inspect database and fixture evidence, wait for database-observed lease expiry, and start a replacement. A positive receipt is not the same as another POST. See [testing strategy](docs/testing-strategy.md), [architecture](docs/architecture.md), and [limitations](docs/limitations.md).

Dependencies: `pg` provides PostgreSQL connections and transactions; Drizzle provides typed schema and ordinary queries. TypeScript compiles and checks types; `@types/node` and `@types/pg` supply declarations; ESLint and its TypeScript parser lint source; Vitest runs tests. No HTTP framework or hosted model is required.

## Evidence and release status

The [MVP merge passed GitHub Actions](https://github.com/bdaly3412/agentic-ai-control-plane/actions/runs/45922406412) on `5cb4cd5`. To find the CI run for your checkout, copy the full SHA printed by `git rev-parse HEAD` and pass it to `gh run list --workflow ci.yml --commit`:

Look for a completed run with conclusion `success` and a `headSha` matching your checkout. See [limitations](docs/limitations.md) for what CI does not establish.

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
