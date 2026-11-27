# Engineering defence

## Foundation: a real test dependency, isolated from project databases

- **Decision:** provision a fresh PostgreSQL 17 cluster in a dedicated container. Publish only to Windows loopback on an allocated test port; store PGDATA in tmpfs. This runs the same PostgreSQL engine that will enforce claims and constraints. The default setup has no model or hosted inference dependency.
- **Rejected:** reusing an existing database or testing a PostgreSQL guarantee with a mock. Reuse risks unrelated data and migration state; a mock cannot exercise locks, expiry or transactional fencing.
- **Explain:** a green connection check is weaker than a migration against an empty cluster, which in turn is weaker than a kill-and-reclaim test with an independent receipt log.
- **Questions:** What prevents a test URL from targeting a persistent database? What makes the startup check stronger than an open TCP socket? Which aspects of container and runner isolation are assumptions rather than application guarantees?

## Durability: the dispatch/acknowledgment boundary

- **Decision:** persist the potentially-dispatched marker before sending. A replacement can consume a validated checkpoint or reconcile a positive, matching receipt. With neither, preserve uncertainty instead of automatically sending again.
- **Rejected:** use a valid PostgreSQL lease as a reason to repeat a remote request. The previous process can have committed an effect even after ownership changes; the service does not participate in the local database transaction.
- **Explain:** a fencing token can reject the stale process's local write while saying nothing about whether its HTTP request ran.
- **Questions:** How do we prove that a positive receipt refers to precisely this payload? What liveness do we give up in the mark-before-send gap? What happens if the receipt store is lost before recovery?

The comparison is about evidence for this policy, not novelty: durable Activities, provider normalization, checkpointing, and tracing already exist elsewhere. PostgreSQL, pg, Drizzle and Vitest supply infrastructure; the original work is the state and recovery policy and the crash experiments that test it. Implementation is AI-assisted; owner review and later publication acceptance remain separate.

## Receipt retries and provider boundary

- **Decision:** retry only a transient receipt read, with eligibility persisted on the database clock. Record `failed` as a run outcome and `dead_letter` as its disposition. Normalize the two chat protocols outside the worker and test them independently.
- **Rejected:** an adapter retry that reissues the original request. Transport errors and rate limits can leave execution uncertain; repeating a read to learn what happened is not the same as repeating the effect.
- **Explain:** a failed run may still have committed an external effect. A later GET can supply evidence, but cannot change what happened remotely.
- **Questions:** Which errors should consume the recovery budget? Why does a missing usage field differ from a reported zero? At 100× concurrency, what would you measure about claim scans, lock contention, connection pool saturation and receipt latency before changing the architecture?

## Durable models, tools and evaluation

- **Decision:** journal chat requests as potentially costly effects. A task defines whether one narrowly scoped tool is available; the tool validates the whole call before computing. Store telemetry separately from checkpoint values and report grades separately from execution.
- **Rejected:** infer execution from HTTP failure or let a model choose tools dynamically. A transport failure provides no authoritative execution receipt, and model output cannot authorize its own actions.
- **Explain:** a successful checkpoint, a passing grade, and complete cost coverage can all differ for the same task. Preserving those distinctions is more useful than a single success flag.
- **Questions:** How would you verify an endpoint's real replay contract? What still happens to a worker's external request after its lease expires? How would you prove accounting coverage without access to the provider's billing records?
