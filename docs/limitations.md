# Limitations

- One worker and a small fixed task registry. The synthetic fixture holds receipts in memory outside the worker; its own restart loses them. Live Ollama uses one local engine through two protocols. No hosted-provider, measured-spend or production load evidence.
- No external exactly-once guarantee. Missing or unusable receipts dead-letter rather than replay. A stale process may already have sent a request even though it cannot checkpoint.
- `resume` claims one eligible run per invocation. Receipt retries are bounded, GET-only and operator-driven; there is no polling service. Cancellation does not undo in-flight work. Migration integrity still depends on preserving the checked-in SQL files.
- Models have no proven receipt or replay contract. The tool-enabled task calls one read-only function and stops; there is no open-ended tool loop. Allowlisted spans are stored locally, with no collector/exporter. The evaluation harness uses scripted HTTP; it is not a live inference benchmark or a model comparison.
- GitHub Actions verifies the specific commit it ran. Local Ollama probes are separate from the automated CI recipe.
