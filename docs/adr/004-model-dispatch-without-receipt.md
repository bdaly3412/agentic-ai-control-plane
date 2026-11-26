# ADR 004: Do not replay an uncertain model request

**Context.** A chat response can be lost after the provider accepted the request. A model call may have consumed compute or incurred a fee even when no tokens or result reached the worker. Neither chat protocol in this project supplies an authoritative result lookup or a verified replay contract.

**Decision.** Record potential dispatch before the request. Reuse a valid committed checkpoint; otherwise record an unknown effect and stop rather than send the same request again. Keep execution, grading, and accounting coverage independently reported. Model output cannot grant itself permission to invoke a tool or select a new endpoint.

**Rejected.** Treat model requests as harmless reads and automatically retry on lease expiry, timeout, or HTTP 429. Even when no user-visible write is intended, a repeat can use paid resources or produce a different result. A raw transport status is not proof the provider rejected a request before execution.

**Consequence.** The system can fail a run whose model request never left the process. This is an explicit trade-off: it avoids silently betting on a provider guarantee the project cannot establish. The synthetic fixture has a separate positive receipt policy; its recovery behavior is not inherited by model protocols.
