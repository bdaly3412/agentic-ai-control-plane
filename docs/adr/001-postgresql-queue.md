# ADR 001: Claim and fence work in PostgreSQL

**Decision.** Use one PostgreSQL 17 database for runs, attempts and effect intent. Claim eligible work in a short transaction using `FOR UPDATE SKIP LOCKED`; record the attempt and advance a per-run generation atomically. Guard local worker mutations with the current generation and the database lease clock. No network call belongs inside that transaction.

**Alternative.** A broker provides delivery and scheduling, but would add another failure boundary between delivery and the journal. Holding a row lock across the request would keep a database connection and lock hostage without making an external effect transactional.

**Consequence.** Replacement workers can reclaim without trusting the old process's clock. Fencing protects local state, not external effects. `SKIP LOCKED` is a contention mechanism, not a fairness guarantee. Database outage stops admission and recovery.
