# Limitations

- One synthetic task, one loopback fixture, one worker implementation. The fixture holds receipts in memory independent of the worker; its own restart loses them. No real model use, hosted account, provider fee measurement or production load evidence.
- No external exactly-once guarantee. Missing or unusable receipts dead-letter rather than replay. A stale process may already have sent a request even though it cannot checkpoint.
- v1 lifecycle still needs a separate failure state/disposition, scheduled backoff and full cancellation semantics. `resume` claims one eligible run per invocation. A transient receipt lookup failure currently dead-letters rather than scheduling a bounded read-only retry. The CLI test covers one credential-bearing database error; provider redaction and stored-span leakage remain unverified.
- OpenAI-compatible Chat Completions, native Ollama, provider contracts, tool admission, metadata spans, redaction proofs, grading and cost coverage are not implemented. No protocol or evaluation metrics to report.
- The checked-in workflow is an unrun remote recipe until the user publishes and the exact commit's result is verified.
