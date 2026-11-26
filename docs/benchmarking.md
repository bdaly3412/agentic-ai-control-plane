# Evaluation methodology

The versioned [fixture matrix and rubric](../evals/v1/) exercise the CLI, worker, PostgreSQL, and both protocol adapters with scripted local HTTP. They do not benchmark an LLM. Run from the repository root with Node/npm pinned as in the README and `CP_TEST_DATABASE_URL` set to the disposable Compose database:

```bash
npm run build
npm run -s eval:v1 > report.json
```

The harness migrates a new isolated schema, runs twelve fixed cases three times, reads each run back by ID, and removes the schema on normal exit. It uses no hosted model, credentials, or LLM judge. The JSON report names run, fixture, configuration and grader versions and includes case-level samples. An unexpected outcome or request-accounting mismatch makes the evaluator exit nonzero. Do not commit raw local reports by default.

- **Execution vs grading:** a valid response can complete execution and still fail an exact or deterministic rubric check. Provider failures are not graded. The report includes per-replicate success counts and spread; this small scripted sample does not support reliability claims.
- **Latency:** end-to-end from CLI launch through status readback, including process startup and database work. Report p50, p95 and the sample size; do not interpret these as model latency.
- **Accounting:** the fixture logs calls independently. The synthetic priced variant attributes compute and fees for all covered calls, including calls in failed attempts, and divides by passing task–replicate pairs counted once. Incomplete coverage or no passing cases yields N/A. Token coverage and local provider fees are not total real compute cost. All reported amounts are synthetic units, not measured spend.
- **Failure points:** the matrix includes terminal provider-failure controls and reports those separately. Process-kill recovery is a separate test methodology (`npm run test:crash` plus the durable model integration suite); its outcomes are not averaged into evaluation grades or latency percentiles.

## Reference result

On 2026-11-26 on Windows with Node 24.13.0 and disposable PostgreSQL 17.11, `npm run -s eval:v1` reported 30 successful executions and 6 failures over 36 scripted cases. Grading recorded 24 passes, 6 failures and 6 not graded. Every replicate passed 8 of 12 cases. End-to-end p50/p95 was 820/858 ms (36 samples), descriptive of this local CLI workload only. The fixture accounted for 36 requests, including 3 HTTP 503 and 3 invalid JSON controls, with no repeated request. Complete synthetic coverage produced 1,422 microunits across 24 passes (59.25 per pass), not measured spend.
