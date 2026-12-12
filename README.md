# Agentic AI Control Plane

## What problem does this solve?

**An AI task can do something successfully and still lose the reply that says it worked.** Imagine an assistant asks another service to create a support ticket. The service creates it, but the assistant crashes before saving the reply. If it tries again after restarting, it could create a duplicate. If it gives up on every interrupted task, it can leave recoverable work unfinished. A timeout alone doesn't tell it which choice is safe.

This project demonstrates a better rule: **check what you know before acting again.** It records what it intends to do before sending a request. After a restart, it reuses a result it already saved, checks for matching proof from a service that offers it, or stops and reports that the outcome is unknown. It can retry a temporary failure while *looking up* proof; it does not resend a request that may already have taken effect.

The support ticket is an example, not a live integration. The demo uses a local test service so you can interrupt a run and check exactly what happened, without a paid model, account, or external side effect.

## What you can do with it

| Try this | What it shows |
| --- | --- |
| Run a demo task and look up its ID | See what the task intended, what it saved, and how many attempts it took. |
| Run the crash tests | See a saved result reused, a lost reply recovered from proof, and an uncertain outcome stopped without sending the request again. The tests also check that an older worker can't overwrite the result after losing ownership. |
| Run a local model task | Use Ollama through either its own API or its OpenAI-compatible API. A separate task can ask the model for one narrowly scoped read-only action: count characters as Unicode code points. The model can't choose arbitrary tools. |
| Run the scripted evaluation | See the difference between a task that finished, an answer that passed grading, and a run with enough information to calculate a cost. The prices are synthetic, not actual spend. |

This is a local command-line tool backed by PostgreSQL, not a hosted service or a guarantee that every external action happens exactly once. Start with the no-model demo below; the [architecture](docs/architecture.md) explains how the safeguards work.

## Quick start

You need Node **24.13.0**, npm **11.8.0**, and a running Docker engine with Compose (start Docker Desktop on Windows). You don't need Ollama or an API key for the demo or tests. Run these commands **inside the cloned repository**. Use one shell throughout: PowerShell and Bash set environment variables differently.

[Start PostgreSQL](#1-build-the-cli-and-start-postgresql) · [Connect and migrate](#2-connect-and-migrate) · [Run a task](#3-run-your-first-task-no-model-required) · [Test recovery](#4-see-crash-recovery-in-action) · [Common errors](#common-errors)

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

In a **second terminal**, open the same repository folder and run `npm run -s cp -- fixture`. Leave it running. It prints one URL, starting with `http://127.0.0.1:`. Copy the entire URL, including the final path segment.

**PowerShell:**

In the **first terminal**, run the block below. When you see `Paste only the fixture URL:`, paste the plain URL and press Enter. Do not paste the next command at the prompt, and omit any `@url:`, backticks or quotes around the URL.

```powershell
$env:CP_FAKE_URL = (Read-Host 'Paste only the fixture URL').Trim()
if ($env:CP_FAKE_URL -notmatch '^http://127\.0\.0\.1:[0-9]+/[0-9a-f-]{36}$') { throw 'Copy the full plain URL from the running fixture.' }
$runJson = npm run -s cp -- run fake-effect-v1 --provider fake
if ($LASTEXITCODE -ne 0 -or -not $runJson) { throw 'Run did not return an ID. See Common errors below.' }
$run = $runJson | ConvertFrom-Json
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

In the first terminal, run `npm run test:crash -- --reporter=verbose`. The tests start their own fixture and kill real worker subprocesses. The default reporter prints only a file-level summary; `--reporter=verbose` lists each case by name, including where a matching receipt recovers the run without another POST and where no usable receipt leaves `effect_outcome_unknown`.

For the full checks, run `npm run typecheck`, `npm run lint`, and `npm test -- --reporter=verbose`. Stop the manual fixture with Ctrl+C when done. Keep PostgreSQL for the optional examples below, or run `docker compose down` to discard the local test database.

## Common errors

| What you see | What to do |
| --- | --- |
| PowerShell says `address=$(...)` is not recognized | That's Bash syntax. Use the PowerShell block in [step 2](#2-connect-and-migrate). You don't need to reinstall or recreate a healthy database. |
| A prompt waits for input, or you pasted a command into it | Press Ctrl+C if it is still waiting. Run step 3 again. `Read-Host` displays the text in quotes as its prompt; it does not assign that text. At the prompt, paste only the fixture URL and press Enter. |
| `command_failed` when running `fake-effect-v1` | Run `npm run cp -- readiness` in the same terminal. If it succeeds, check that the fixture is still running and `CP_FAKE_URL` is its latest full URL. If readiness fails, use the next row. |
| `database_not_ready`, or tests say `CP_TEST_DATABASE_URL` is missing | Start PostgreSQL with `docker compose up -d --wait --wait-timeout 60`, then repeat [step 2](#2-connect-and-migrate) in the terminal running the commands. A new terminal does not inherit variables from another open terminal, and a recreated container may have a new port. |
| `PropertyNotFoundException` when reading `$run.id` | The run command returned no usable result. Fix the preceding error and run step 3 again; don't call `status` without a run ID if you want to inspect that specific run. |
| Run status says `effect_outcome_unknown` | The worker could not establish what happened remotely. Inspect `reason`, `attempts`, and `spans`. Do not enqueue a replacement to force a retry: that creates a new run and could duplicate an effect. The crash suite deliberately exercises this outcome. |
| `npm ci` reports the ESLint deprecation warning | If `npm ci` finishes successfully, continue. If Windows reports `EPERM` while replacing `node_modules`, stop any running tests in that checkout and retry the install. |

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
- [Sandbox pilot](docs/sandbox-pilot.md) — recovery against a real S3 service, and what to do on an unknown outcome.
- [Benchmarking](docs/benchmarking.md) — fixture matrix, grading, timing and synthetic cost coverage.
- [Engineering defence](docs/DEFENCE.md) — design choices and rejected alternatives.
- [Architecture decisions](docs/adr/) — decision records for changes with lasting consequences.
- [Contributing](CONTRIBUTING.md) — how to test, document, and review a change.
