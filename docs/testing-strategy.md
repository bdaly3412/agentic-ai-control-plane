# Testing strategy

`npm run test:unit` checks synthetic task parsing and fail-closed fixture/receipt validation. `npm run test:integration` and `npm run test:crash` require `CP_TEST_DATABASE_URL` for a dedicated disposable PostgreSQL 17 database; they do not fall back to mocks or skip when the URL is missing. Each test creates a fresh schema and runs the migration as needed, then drops that schema. Use the Compose recipe, not an existing project database.

The crash harness forks a real worker and keeps the fixture and counters in the parent, outside the worker's transaction and process. It checks a checkpoint committed before death; an effect committed at the fixture before acknowledgment; missing, pre-send and mismatched receipts; and a stale worker attempting to checkpoint after a newer generation has claimed. The PID dies non-gracefully in the crash scenarios; the stale-writer scenario instead releases a still-live process. Lease expiry is observed using PostgreSQL time. POSTs, effects and receipt lookups are distinct observations. The fixture is not itself tested for process-restart survival.

The workflow runs each suite as a required command. Adapter contracts and log/trace leakage tests are future gates, not skipped or placeholder tests pretending to pass.
