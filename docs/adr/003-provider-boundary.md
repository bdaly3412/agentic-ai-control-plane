# ADR 003: Separate provider wire formats from execution policy

**Decision.** Maintain one bounded chat interface with two explicit protocol adapters. Normalize only supported, complete responses after validation. Keep retries and tool execution outside the adapters. Use a separate loopback probe to test real protocol compatibility before adding model-backed durable tasks.

**Alternative.** Route Ollama only through its OpenAI-compatible endpoint. That would reduce code but hide native differences in tool arguments, call identifiers and usage reporting. An automatic provider fallback would silently change where data is sent and could issue another request after an ambiguous result.

**Consequence.** Callers must select both the protocol and model deliberately. HTTP 429 and transport failure are not evidence of rejection before execution. Missing accounting remains unknown. Supporting a new wire feature means extending and testing the contract instead of passing unvalidated fields through.
