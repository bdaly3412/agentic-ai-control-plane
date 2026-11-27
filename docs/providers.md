# Provider protocols

The adapters isolate wire formats from execution policy. `openai-compatible` uses `POST /v1/chat/completions`; `ollama` uses `POST /api/chat`. Both explicitly send `stream: false`, and both return the same assistant content, function-call and usage structure. Missing counters are omitted, not reported as zero. Ollama call IDs and totals are not invented. This is a supported subset of each protocol, not a claim of universal compatibility: one assistant response, text and function calls, and complete `stop` or tool-call finishes. Unsupported, truncated and streaming responses fail closed.

`cp probe` is a loopback-only, no-auth connectivity check. It uses a fixed synthetic greeting and prints only protocol, finish reason and any usage counters. It neither needs PostgreSQL nor writes a run. Durable `cp run model-text-v1` and `cp run model-text-length-v1` require `CP_MODEL`, `CP_PROVIDER_URL`, and explicit `CP_PROVIDER_AUTH` (`none` or `bearer-env` with `CP_PROVIDER_AUTH_ENV` naming the token variable). Choose the protocol with `--provider`. Do not use a hosted endpoint for the default local demo. Neither adapter executes tools; the task makes that decision after validation.

## Library configuration

```ts
import { createProvider } from './dist/providers/index.js';

const provider = createProvider({
  kind: 'ollama',
  model: 'qwen2.5-coder:7b',
  baseUrl: 'http://127.0.0.1:11434',
  auth: { kind: 'none' },
});
const result = await provider.chat({ messages: [{ role: 'user', content: 'Say hello.' }] });
```

`baseUrl` is an operator-controlled HTTP(S) origin, not a route or model-selected destination. The defaults are `http://127.0.0.1:11434` (Ollama) and `http://127.0.0.1:8080` (OpenAI-compatible). Authentication is explicit: `{ kind: 'none' }` or `{ kind: 'bearer-env', env: 'NAME_OF_YOUR_TOKEN_VARIABLE' }`. Bearer auth requires HTTPS unless the origin is loopback. Supply credentials only to an endpoint you are authorized to use. No redirects, fallback, or adapter retries; time and decoded response size are bounded. A 429 may carry advisory `retryAfterMs`, but `safeToReexecute` is always false. A syntactically valid tool call is still untrusted and must pass future tool admission and argument-schema checks before execution.

## Evidence and limits

The HTTP contract suite uses scripted local endpoints. On 2026-11-26, both durable greeting commands in the README completed and returned persisted successful provider spans against Ollama 0.34.0 with the installed `qwen2.5-coder:7b` model. That exercises two wire formats on **one local engine**, not a hosted OpenAI integration, model benchmark, or measured spend. The automated tests do not send data to an external provider.
