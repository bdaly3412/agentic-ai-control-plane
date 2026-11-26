# ADR 002: Treat a missing acknowledgment as unknown

**Decision.** Persist intent and a stable key bound to run, step and payload before the synthetic request. Cross the potentially-dispatched boundary durably before sending. A validated checkpoint is reusable. After that boundary, only a matching positive receipt permits reconciliation in this slice. No receipt, unsupported reconciliation or an ambiguous receipt means dead-letter without sending again. A negative lookup is not proof of nonexecution.

**Alternative.** Replay on timeout or lease expiry. That would confuse a local observation with remote execution, and could commit the effect twice. Even a deduplication key is only useful under the endpoint's proven contract and retention window. This slice does not implement contract-based replay.

**Consequence.** The mark-before-send crash gap can dead-letter a request that never went out. This sacrifices automatic progress rather than silently assuming a duplicate is safe. Attempt outcome, run state and effect certainty are separate facts.
