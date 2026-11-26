# Contributing

Use the pinned Node/npm versions and disposable PostgreSQL setup in the [quick start](README.md#run-locally-bash--git-bash). Never aim the suite at an existing project database. The CI path requires no model or hosted account.

## Before opening a pull request

1. Keep changes scoped. Describe the expected behavior and the failure mode the change addresses. Add tests that would fail without the fix.
2. For a migration, keep earlier SQL immutable and test both an empty database and an upgrade with representative existing rows. For effect recovery, verify both PostgreSQL state and the fixture's independent POST, effect and receipt counts.
3. Run `npm ci`, `npm run typecheck`, `npm run lint`, `npm run build`, and `npm test` using the disposable database. Include the commands and observed results in the PR. Distinguish local, fake-server, live-model, and GitHub Actions evidence.
4. Update the README or relevant docs with the changed behavior, configuration and limits. Record a durable trade-off in an ADR when the change warrants one. Do not commit credentials, model data, local `.env` files, or generated build output.
5. Use a feature branch and let CI pass before merge. Never weaken a failing check to make it green. If a change affects stored data, explain the rollout and rollback constraints; reverting code alone does not roll back SQL migrations.
