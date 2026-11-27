# Evaluation v1 — scripted integration rubric

Run `npm run build`, then `node dist/evaluation/cli.js > report.json`. Set `CP_TEST_DATABASE_URL` explicitly to a disposable PostgreSQL database with credentials, literal `127.0.0.1`, an explicit port and a database name ending in `_test`. `DATABASE_URL` is not a fallback. The harness creates and migrates a random `cp_eval_…` schema, drops only that schema, and verifies its removal before printing the report. It does not drop the database. A hard kill, host outage or loss of database access can prevent cleanup; use a disposable database. Errors go to stderr. A complete report with contract mismatches has nonzero exit status and an `issues` array; a command failure that prevents terminal readback aborts rather than fabricating a sample.

## Grade a case

- A case is one task × replicate; `v1/<task-id>/r<replicate>` is stable. The run and worker run UUIDs are separate. All three replicates use identical fixtures, sequentially, with six tasks per adapter. An ephemeral loopback HTTP server serves the scripted responses for the exact validated prompt and protocol only. There is no LLM judge, external inference, or tool execution.
- **Pass (text):** after trimming surrounding whitespace, text equals the reference string exactly, including case and punctuation. **Pass (object):** parse one JSON value and compare it structurally against the reference object; key order and JSON whitespace do not matter, types and extra keys do. No Markdown fences or commentary. **Fail:** terminal execution succeeded, but its answer does not satisfy the rule. **Not graded:** worker execution failed, regardless of fixture text.

| Task | Reference | Scripted control |
| --- | --- | --- |
| `add` | `42` | pass |
| `sort` | `apple,lime,pear` | pass |
| `extract` | `{"id":"A17"}` | pass |
| `convert` | `60` | pass |
| `classify` | `COLD` | pass |
| `structured` | `{"ready":true,"count":2}` | pass (reordered keys) |
| `substring` | `delta` | pass |
| `uppercase` | `MAPLE` | pass |
| `wrong-math` | `9` | fail (returns `8`) |
| `wrong-type` | `{"count":4}` | fail (returns a string-valued field) |
| `http-unavailable` | `unavailable` | not graded (HTTP 503) |
| `malformed-response` | `malformed` | not graded (HTTP 200, invalid JSON) |

## Interpret the report

- **Execution and grade counts are independent.** Latency is wall-clock elapsed from starting `run` through terminal `status` readback, including Node process startup and PostgreSQL, excluding migration and cleanup. p50 and p95 use nearest rank, over every recorded case, including failures. Pass-rate spread is min/max/range across replicates, with all cases in each replicate as its denominator. These are fixture timings, not inference latency or an estimate of model quality.
- **All cost units are synthetic.** Each accepted HTTP call gets one ledger row, including failed calls and any retry, priced at 2 microunits per scripted input token + 3 per scripted output token. One flat fictional local fee of 5 per call is shown separately. The fixture assigns 12 input tokens per call; full text has 4 output tokens, HTTP 503 has 0, and malformed JSON has 2. These are neither tokenization nor actual price, spend, energy, GPU, or measured local infrastructure costs. Persisted provider usage is a separate observation; a failed call can lack persisted usage and still have a known synthetic price in the fixture ledger. The supported scope is scripted chat calls only; PostgreSQL, subprocesses, grading, and any other runtime overhead are outside the pricing fixture.
- **Synthetic cost/pass:** sum of synthetic compute and local fees across all in-scope calls divided by the number of distinct passing cases, not the number of calls. Any missing price or unresolved coverage discrepancy makes total and cost/pass N/A (`null` with a reason); no passes also makes cost/pass N/A. This matrix expects one dispatch and attempt per case; a repeat is a contract issue, not a second grade, and is not silently excluded from accounting.
- **Recovery is separate.** The two matrix failure points are detected provider HTTP failure and malformed response; report counts and dead-letters by point. The matrix does not kill workers or resume runs; recovered counts are explicitly N/A. Use `npm run test:crash` for the separate process-kill/lease-recovery methodology. Do not pool those results with this matrix.
