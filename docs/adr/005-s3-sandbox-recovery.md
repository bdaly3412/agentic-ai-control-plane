# ADR 005: Prove recovery against a versioned S3 object

**Decision.** Add one narrow task, `s3-object-v1`, that writes one object to a versioned bucket on a loopback S3 service. Reuse the effect journal, generation fencing and bounded receipt-retry policy unchanged. Recovery after the potentially-dispatched marker uses only a read-only lookup. The lookup accepts a result only when the bucket holds exactly one version of the key whose body and stored metadata bind it to the run's effect key and payload. Anything else is `effect_outcome_unknown`.

**Alternatives.** Match on "an object with this key exists": a deduplicating or overwriting service would hide a second write. Use a conditional write (`If-None-Match`) as the safety net: it would turn a second write into a rejected request and remove the evidence we want to count. Add a generic connector framework: out of scope; this pilot is a proof, not a platform.

**Consequence.** No change to the recovery guarantee: no replay, a negative lookup is unknown, retries are GET-only. The proof depends on bucket versioning and on no other writer or deleter of the key. Delayed visibility is not polled. The task adds a migration widening the task/provider check and a small adapter; no new runtime dependency (SigV4 is implemented with `node:crypto`).
