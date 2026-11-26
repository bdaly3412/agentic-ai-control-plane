# Security boundaries

This is a single-operator local experiment, not a hosted isolation boundary. The operator controls the database and synthetic service. A process with direct database access can bypass application checks; generation fencing constrains worker writes, not a database administrator or the remote endpoint. A synthetic receipt is trusted only when verified against the intended stable key and payload; the fixture deliberately does not prove any third-party receipt contract.

Bind disposable PostgreSQL and synthetic HTTP services to loopback. Use the fixture password only with the disposable instance. Do not use a production, shared, or existing project database. Do not place real secrets in source, fixtures or `.env.example`. Use only bounded synthetic data for the effect journal; raw HTTP or config exceptions, credentials, tool bodies and prompts must not be printed as diagnostic metadata.

No hosted providers, shell tools, dynamic extensions, or model-selected endpoints in this slice. Future provider response validation, outbound policy, tool admission and log/trace redaction need their own proofs before release. No production security claim.

Synthetic receipt responses are limited to 4 KiB of decoded body and must be JSON with the expected key and payload. The CLI prints fixed failure codes rather than raw driver errors; one subprocess integration test verifies stderr for a credential-bearing authentication failure. `status` is an operator-facing checkpoint read, not telemetry, and currently includes synthetic payload and result fields. Do not enter secrets as task messages.
