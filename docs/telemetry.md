# Run and step metadata

`cp status <run-id>` shows the run state, effect state, attempt history and stored spans. The run record also contains bounded input and checkpoint data needed by the execution contract; do not use full status output as a log stream. A span is a separate, allowlisted record under one attempt generation. It contains timing, step, outcome and available token counters, not prompt text, tool arguments, endpoint URLs, credentials or raw errors.

## Field mapping (local schema v1)

Mapping pinned to the [OpenTelemetry semantic conventions v1.36.0 GenAI span definition](https://github.com/open-telemetry/semantic-conventions/blob/v1.36.0/docs/gen-ai/gen-ai-spans.md). This is a mapping reference, not exporter or semantic-convention compliance.

| Stored field | Mapping |
| --- | --- |
| Provider step | CLIENT span, `gen_ai.operation.name=chat` |
| `startedAt`, `latencyMs` | Start time and duration. Provider duration is marker-to-close, not network-only latency. |
| `usage.inputTokens`, `usage.outputTokens` | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` where reported |
| `usage.totalTokens` | `cp.usage.total_tokens` where reported |
| `version`, `generation`, `step`, `outcome` | `cp.span.version`, `cp.attempt.generation`, `cp.step`, `cp.outcome` |

Open spans may lack duration and outcome. A crash closes them during recovery where applicable. Missing usage remains unknown and is not interpreted as zero compute, spend, or external execution.
