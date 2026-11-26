# Agentic AI Control Plane

A local execution kernel for bounded, versioned tasks. This checkpoint implements one synthetic effect task, a PostgreSQL queue, lease fencing and a receipt-based recovery policy. It is not the MVP: no live model adapters, graders, cost accounting or full telemetry yet. The question it tests is what a worker can safely conclude after losing an acknowledgment, not whether queues or checkpointing are new.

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

`resume` handles one eligible run per invocation, or prints `null` when none is claimed. `cancel <run ID>` wins only before dispatch begins; it cannot undo an in-flight effect. Stop the fixture with Ctrl-C and `docker compose down` to discard the test database.

## How the proof works

The parent test process keeps the synthetic HTTP service and its receipt ledger alive while it kills the worker. Tests wait for an explicit barrier, inspect database and fixture evidence, wait for database-observed lease expiry, and start a replacement. A positive receipt is not the same as another POST. See [testing strategy](docs/testing-strategy.md), [architecture](docs/architecture.md), and [limitations](docs/limitations.md).

Dependencies: `pg` provides PostgreSQL connections and transactions; Drizzle provides typed schema and ordinary queries. TypeScript compiles and checks types; `@types/node` and `@types/pg` supply declarations; ESLint and its TypeScript parser lint source; Vitest runs tests. No HTTP framework or hosted model is required.

## Release gate

The SHA-pinned local workflow recipe is prepared, not remote CI evidence. After a user-authorized first publication, verify the exact published commit (requires GitHub CLI access to that repo):

```bash
sha=$(git rev-parse HEAD)
gh run list --workflow ci.yml --commit "$sha" --json databaseId,headSha,status,conclusion,url
# Replace <run-id> with the matching databaseId:
gh run watch <run-id> --exit-status
gh run view <run-id> --json headSha,status,conclusion,url
```

Acceptance requires a completed, successful run with `headSha` equal to `$sha`, after the remaining MVP gates have been implemented. No case study or exactly-once external execution claim.
