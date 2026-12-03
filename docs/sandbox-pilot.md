# v0.2 sandbox pilot: recovery against a real S3 service

The v0.1 demo proves recovery against a fixture the project wrote. This pilot runs the same journal, ownership checks and receipt recovery against **real service software**: a disposable [SeaweedFS](https://github.com/seaweedfs/seaweedfs) 4.56 instance (pinned image digest in `compose.sandbox.yaml`) speaking the S3 API. It uses synthetic data, loopback networking and per-run throwaway credentials. No model, no cloud account, no external side effect, no local inference.

## Why this service

The question for any service is whether the worker can later obtain **independent, durable evidence that binds the original operation to its result**. An S3 bucket with versioning enabled supplies it:

- Every write to a key gets a unique, service-assigned version ID ([AWS S3 versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html); [PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)). A second write cannot hide behind deduplication: it shows up as a second version.
- The object stores user metadata (`x-amz-meta-cp-effect-key`, `x-amz-meta-cp-payload-sha256`) and a body that are bound to the run's effect key and payload by the *writer*, and re-checked by the *reader*.
- ListObjectVersions and GetObject-by-version are read-only.

Observed on SeaweedFS 4.56 (probe, not a vendor guarantee): signed PUT, bucket versioning, ListObjectVersions, GET `?versionId=`, metadata echo, and a second PUT producing a second version.

### Ruled out

| Option | Why not |
| --- | --- |
| Stripe / hosted SaaS sandboxes | Need credentials the project does not have; external accounts require approval. |
| A bespoke HTTP mock | That is the v0.1 fixture; it cannot be live evidence. A scripted S3 emulator is used only for the CI-safe suite and is labelled as such. |
| MinIO | The official images were not anonymously pullable from the registries tried (`minio/minio` on Docker Hub denied; no manifest at `quay.io/minio/minio:latest`). |
| Gitea issue / "object with the same title" | A title match is not proof; there is no write-bound, immutable key. |
| A second PostgreSQL instance | Real, but it tests the database, not an external-service contract. |

## The operation

`s3-object-v1`: one `PutObject` of `{"message": …}` to key `effects/<effectKey>` in a versioned bucket, with the metadata above. The task is deterministic and needs no LLM.

## Proof lookup (read-only)

A lookup is positive only if **all** hold: the listing for the key's prefix is complete (not truncated) and contains exactly one entry; it is a `Version` (no delete marker), is the latest, has the exact key and a real version ID; the object fetched at that version ID has a body equal to the expected canonical body, matching SHA-256, matching `cp-effect-key` and `cp-payload-sha256` metadata, and a `x-amz-version-id` equal to the listed one; the size matches.

| Situation | Outcome |
| --- | --- |
| One matching version | Checkpoint the result `{objectKey, versionId, etag, sha256}`. |
| Two or more versions, delete marker, wrong metadata or body | `invalid` → run fails `effect_outcome_unknown`. The worker never writes again. |
| No version visible | `invalid` → `effect_outcome_unknown`. A negative lookup is not proof the write never happened. |
| Transport error, 429, 5xx | `transient` → GET-only retry using the existing schedule (1 s, doubling, capped 30 s) within the shared attempt budget (3) and the run deadline. |
| Delayed visibility | **Not polled.** AWS documents strong read-after-write consistency for S3; SeaweedFS's behaviour is only observed here. If a service shows the object late, the run ends unknown rather than guessing. A polling policy would be a separate, explicit change. |

## Scenarios and where they run

Same four scenarios, same assertions, two backends:

| # | Scenario | Emulator (CI-safe, `npm run test:s3`) | Real SeaweedFS (`npm run test:sandbox`) |
| --- | --- | --- | --- |
| 1 | Normal completion | pass | pass |
| 2 | Lost reply → read-only recovery, one write | pass | pass |
| 3a | Mismatched proof (second version appears) → unknown, no rewrite | pass | pass |
| 3b | Missing proof (marker committed, nothing sent) → unknown, no send | pass | pass |
| 4a | One failed lookup → lookup retried, completes | pass | pass |
| 4b | Persistent lookup failure → bounded, unknown, no second write | pass | pass |

How each is made deterministic, with a real PostgreSQL and a real `SIGKILL` of a real worker process:

- **Lost reply (2, 3a, 4):** a forwarding proxy sits between worker and service. It forwards the PUT, lets the **service commit it**, and withholds the reply. The test waits until the *service itself* lists exactly one version and the database still shows `potentially_dispatched` with no result, then kills the worker. This is the only fault injected for the write path, and it is a network-boundary fault: the service behaved normally.
- **Two independent write counts:** the proxy's PUT counter (not the worker's) and the service's version listing. A single resulting object alone would not rule out a deduplicated second request; a second PUT would increment the proxy counter *and* add a version.
- **Mismatched proof (3a):** a separate writer puts a different body under the same key directly in the service. The worker then sees two real versions.
- **Missing proof (3b):** the worker is killed after the journal marker and before any request leaves the process. The service really has zero versions.
- **Temporary lookup failure (4):** the proxy answers the next read requests with `503` without forwarding them. This is a fault injected at the proxy; the service was never asked. What was observed from the service is unchanged: one version, one PUT.

A mutation check supports the assertions: making the worker POST again on recovery makes five of the six scenarios fail against the real service.

## Reproduce

Needs Docker and the disposable test PostgreSQL from the quick start.

```text
# generate throwaway credentials (do not reuse real ones)
export CP_SANDBOX_S3_ACCESS_KEY=$(node -p "require('crypto').randomBytes(8).toString('hex')")
export CP_SANDBOX_S3_SECRET_KEY=$(node -p "require('crypto').randomBytes(24).toString('hex')")
docker compose -f compose.sandbox.yaml -p aacplane-sandbox up -d --wait --wait-timeout 90
export CP_SANDBOX_S3_BASE=http://$(docker compose -f compose.sandbox.yaml -p aacplane-sandbox port seaweedfs 8333)
npm run test:sandbox
docker compose -f compose.sandbox.yaml -p aacplane-sandbox down
```

`npm run test:sandbox` is excluded from `npm test` and CI. Credentials live only in your shell environment; the suite never logs requests, payloads or signatures.

## What an operator should do on an unknown outcome

A run that ends `failed / dead_letter / effect_outcome_unknown` means: *the system could not prove whether the write happened.* It does **not** mean the write did not happen.

1. Do not enqueue a replacement run and do not re-run the task by hand. A replacement has a new run id and effect key; the service cannot recognise it as the same operation, so if the first write did land you now have two.
2. Look in the service first. For this task: list the versions of `effects/<effect_key>` in the bucket (the `status <id>` output shows the key). Zero versions and a verified network path suggests the write never left; one matching version suggests the write landed but proof was incomplete; more than one needs investigation.
3. Decide on the service's side (keep, delete, or re-issue deliberately), then record the decision. The control plane never resolves an unknown outcome by guessing.

## Limits

One service, one operation, one worker. Not a general connector framework and not a production exactly-once guarantee. The proof standard depends on versioning being enabled and on nothing else writing or deleting that key; a deleted version looks like missing proof. Credentials are static and bucket-wide, which is acceptable only for a disposable instance.
