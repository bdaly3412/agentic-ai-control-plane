# Limitations

- One synthetic durable task, one loopback fixture, one worker implementation. The fixture holds receipts in memory independent of the worker; its own restart loses them. Live protocol probes use one local engine and are not durable task runs. No hosted-provider, measured-spend or production load evidence.
- No external exactly-once guarantee. Missing or unusable receipts dead-letter rather than replay. A stale process may already have sent a request even though it cannot checkpoint.
- `resume` claims one eligible run per invocation. Receipt retries are bounded, GET-only and operator-driven; there is no polling service. Cancellation does not undo in-flight work. Migration integrity still depends on preserving the checked-in SQL files.
- OpenAI-compatible and native Ollama adapters are implemented and tested, but durable provider tasks, tool admission, stored metadata spans, grading and cost coverage are not implemented. The CLI and adapter error tests are not stored-span redaction evidence.
- GitHub Actions verifies the specific commit it ran. Local Ollama probes are separate from the automated CI recipe.
