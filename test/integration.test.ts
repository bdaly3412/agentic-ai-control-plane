import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { closeTestDb, setupTestDb } from './database.js';
import { cancel, enqueue, migrate, status } from '../src/db.js';
import { startFixture } from '../src/fixture.js';
import { work } from '../src/worker.js';

const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const exec = promisify(execFile);
let db: Awaited<ReturnType<typeof setupTestDb>>;
let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;

beforeEach(async () => {
  db = await setupTestDb();
  fixture = undefined;
});

afterEach(async () => {
  try {
    await fixture?.close();
  } finally {
    if (db) await closeTestDb(db);
  }
});

async function cli(...args: string[]) {
  const { stdout } = await exec(process.execPath, [cliPath, ...args], {
    env: { ...process.env, DATABASE_URL: db.connection, CP_SCHEMA: db.schema, CP_FAKE_URL: fixture?.url },
    timeout: 6000,
  });
  return JSON.parse(stdout) as unknown;
}

test('built CLI migrates idempotently, runs the versioned task, and reports attempt history', async () => {
  fixture = await startFixture();
  await expect(cli('readiness')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('database_not_ready') });
  await expect(cli('migrate')).resolves.toEqual({ ready: true, migration: 3 });
  await expect(cli('migrate')).resolves.toEqual({ ready: true, migration: 3 });
  await expect(cli('readiness')).resolves.toEqual({ ready: true, migration: 3 });
  await expect(cli('run', 'fake-effect-v1', '--provider', 'not-fake')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--provider fake') });
  const response = await cli('run', 'fake-effect-v1', '--provider', 'fake', '--message', 'cli smoke') as { id: string };
  expect(response).toMatchObject({ id: expect.any(String), outcome: 'succeeded' });
  await expect(cli('status', response.id)).resolves.toMatchObject({
    id: response.id, state: 'succeeded', result: { echoed: 'cli smoke' },
    attempts: [{ generation: 1, outcome: 'succeeded' }],
  });
  await expect(cli('status')).resolves.toMatchObject([{ id: response.id, state: 'succeeded' }]);
  await expect(cli('resume', response.id)).resolves.toBeNull();
  const queued = await enqueue(db.pool, fixture.url, { message: 'cancel CLI' });
  await expect(cli('cancel', queued)).resolves.toEqual({ id: queued, cancelled: true });
  await expect(cli('status', queued)).resolves.toMatchObject({ state: 'cancelled', generation: 0 });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 0 });
}, 15_000);

test('migration upgrades populated v1 and v2 rows in place without changing historical attempts', async () => {
  const { pool } = db;
  await pool.query(await readFile(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8'));
  await pool.query('CREATE TABLE cp_migrations (version integer PRIMARY KEY); INSERT INTO cp_migrations VALUES (1)');
  const id = 'b0fdc1f5-e94d-42c8-ac79-dee5afdab80b';
  await pool.query(`INSERT INTO runs (id, task, provider, fixture_url, payload, effect_key,
    effect_state, state, reason, generation, max_attempts, deadline_at)
    VALUES ($1, 'fake-effect-v1', 'fake', 'http://127.0.0.1:9999', '{"message":"old"}', 'old-key',
      'potentially_dispatched', 'dead_letter', 'effect_outcome_unknown', 2, 3, clock_timestamp())`, [id]);
  await pool.query(`INSERT INTO attempts (run_id, generation, outcome, finished_at)
    VALUES ($1, 1, 'lease_expired', clock_timestamp()), ($1, 2, 'dead_letter', clock_timestamp())`, [id]);
  const checkpointId = 'eee44744-0ef4-4321-b33b-8c1d13d12072';
  await pool.query(`INSERT INTO runs (id, task, provider, fixture_url, payload, effect_key,
    effect_state, result, state, generation, max_attempts, lease_until, deadline_at)
    VALUES ($1, 'fake-effect-v1', 'fake', 'http://127.0.0.1:9999', '{"message":"old"}', 'checkpoint-key',
      'checkpointed', '{"echoed":"old"}', 'running', 1, 3, clock_timestamp(), clock_timestamp() + interval '1 minute')`, [checkpointId]);
  await pool.query('INSERT INTO attempts (run_id, generation) VALUES ($1, 1)', [checkpointId]);
  const previous = (await pool.query('SELECT * FROM attempts ORDER BY run_id, generation')).rows;
  const [run, checkpoint] = (await pool.query('SELECT * FROM runs ORDER BY id')).rows;
  await expect(cli('readiness')).rejects.toMatchObject({ code: 1 });
  await pool.query(await readFile(new URL('../migrations/002_run_lifecycle.sql', import.meta.url), 'utf8'));
  await pool.query('INSERT INTO cp_migrations VALUES (2)');
  const v2 = (await pool.query('SELECT * FROM runs ORDER BY id')).rows;
  expect(v2).toEqual([
    { ...run, state: 'failed', disposition: 'dead_letter', next_attempt_at: null },
    { ...checkpoint, disposition: null, next_attempt_at: null },
  ]);
  await expect(cli('readiness')).rejects.toMatchObject({ code: 1 });
  await migrate(pool);
  await expect(cli('readiness')).resolves.toEqual({ ready: true, migration: 3 });
  expect((await pool.query('SELECT * FROM runs ORDER BY id')).rows).toEqual(v2.map((row) => ({ ...row, model_fingerprint: null })));
  expect((await pool.query('SELECT * FROM attempts ORDER BY run_id, generation')).rows).toEqual(previous);
  await expect(work(pool, undefined, { id: checkpointId })).resolves.toEqual({ id: checkpointId, outcome: 'succeeded' });
  await expect(status(pool, checkpointId)).resolves.toMatchObject({
    state: 'succeeded', result: { echoed: 'old' }, generation: 1, attempts: [{ outcome: 'lease_expired' }], spans: [],
  });
});

test('CLI stderr excludes a credential in a failing database connection', async () => {
  const secret = 'sk-fixture-not-a-real-credential';
  const url = new URL(db.connection);
  url.username = secret; // PostgreSQL includes this in the raw authentication failure.
  url.password = secret;
  try {
    await exec(process.execPath, [cliPath, 'readiness'], {
      env: { ...process.env, DATABASE_URL: url.href, CP_SCHEMA: db.schema }, timeout: 6000,
    });
    throw new Error('expected authentication failure');
  } catch (error) {
    expect(error).toMatchObject({ code: 1, stderr: '{"error":"database_not_ready"}\n' });
  }
});

test('an oversized acknowledgment is discarded and recovered by receipt, not another POST', async () => {
  fixture = await startFixture('oversize');
  await migrate(db.pool);
  const id = await enqueue(db.pool, fixture.url, { message: 'bounded receipt' });
  await expect(work(db.pool, fixture.url, { id })).resolves.toEqual({ id, outcome: 'succeeded' });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 1 });
});

async function waitForReceiptRetry(id: string) {
  await db.pool.query(`SELECT pg_sleep(greatest(0, extract(epoch FROM next_attempt_at - clock_timestamp())))
    FROM runs WHERE id = $1`, [id]);
}

test('transient receipt failure persists the schedule across resume and recovers without another POST', async () => {
  fixture = await startFixture('truncate', [503]);
  const { pool } = db;
  await migrate(pool);
  const id = await enqueue(pool, fixture.url, { message: 'retry' });
  await expect(work(pool, fixture.url, { id })).resolves.toEqual({ id, outcome: 'receipt_retry' });
  await expect(work(pool, fixture.url, { id })).resolves.toBeNull();
  await expect(status(pool, id)).resolves.toMatchObject({
    state: 'queued', effectState: 'potentially_dispatched', nextAttemptAt: expect.any(Date),
    generation: 1, leaseUntil: null, reason: null, disposition: null, result: null,
    attempts: [{ generation: 1, outcome: 'receipt_retry', finishedAt: expect.any(Date) }],
  });
  await expect(cancel(pool, id)).resolves.toBe(false);
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 1 });
  await waitForReceiptRetry(id);
  await expect(work(pool, fixture.url.replace(/[^/]+$/, 'a42ed541-bcf6-4871-88a6-82d1e1eca859'), { id })).resolves.toBeNull();
  await expect(status(pool, id)).resolves.toMatchObject({ generation: 1 });
  await expect(cli('resume', id)).resolves.toEqual({ id, outcome: 'succeeded' });
  await expect(status(pool, id)).resolves.toMatchObject({
    state: 'succeeded', effectState: 'checkpointed', result: { echoed: 'retry' }, nextAttemptAt: null,
    attempts: [{ generation: 1, outcome: 'receipt_retry' }, { generation: 2, outcome: 'succeeded' }],
  });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 2 });
}, 10_000);

test('repeated transient receipt failures exhaust the shared attempt budget with increasing DB-clock backoff', async () => {
  fixture = await startFixture('truncate', ['drop', 429, 500]);
  const { pool } = db;
  await migrate(pool);
  const id = await enqueue(pool, fixture.url, { message: 'exhausted' });
  for (const [generation, delay] of [[1, 1], [2, 2]] as const) {
    await expect(work(pool, fixture.url, { id })).resolves.toEqual({ id, outcome: 'receipt_retry' });
    const { rows } = await pool.query(`SELECT extract(epoch FROM (next_attempt_at - finished_at))::float8 AS delay
      FROM runs JOIN attempts ON runs.id = attempts.run_id AND runs.generation = attempts.generation WHERE id = $1`, [id]);
    expect(rows[0]?.delay).toBeGreaterThan(delay - 0.5);
    expect(rows[0]?.delay).toBeLessThanOrEqual(delay);
    await expect(status(pool, id)).resolves.toMatchObject({ generation });
    await waitForReceiptRetry(id);
  }
  await expect(work(pool, fixture.url, { id })).resolves.toEqual({ id, outcome: 'failed' });
  await expect(work(pool, fixture.url, { id })).resolves.toBeNull();
  await expect(status(pool, id)).resolves.toMatchObject({
    state: 'failed', disposition: 'dead_letter', reason: 'effect_outcome_unknown',
    generation: 3, effectState: 'potentially_dispatched', result: null, nextAttemptAt: null,
    attempts: [{ outcome: 'receipt_retry' }, { outcome: 'receipt_retry' }, { outcome: 'dead_letter' }],
  });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 3 });
}, 10_000);

test('the deadline terminalizes a scheduled retry without another receipt request', async () => {
  fixture = await startFixture('truncate', [503]);
  const { pool } = db;
  await migrate(pool);
  const id = await enqueue(pool, fixture.url, { message: 'deadline' });
  await expect(work(pool, fixture.url, { id })).resolves.toEqual({ id, outcome: 'receipt_retry' });
  await pool.query('UPDATE runs SET deadline_at = statement_timestamp(), next_attempt_at = statement_timestamp() WHERE id = $1', [id]);
  await expect(work(pool, undefined, { id })).resolves.toEqual({ id, outcome: 'failed' });
  await expect(status(pool, id)).resolves.toMatchObject({
    state: 'failed', reason: 'effect_outcome_unknown', disposition: 'dead_letter', generation: 1,
    nextAttemptAt: null, effectState: 'potentially_dispatched', result: null, attempts: [{ outcome: 'receipt_retry' }],
  });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 1 });
});

test('concurrent claims skip a locked first row and claim each available run once', async () => {
  const { pool } = db;
  fixture = await startFixture();
  await migrate(pool);
  const first = await enqueue(pool, fixture.url, { message: 'first' });
  const second = await enqueue(pool, fixture.url, { message: 'second' });
  const lock = await pool.connect();
  await lock.query('BEGIN');
  try {
    await lock.query('SELECT id FROM runs WHERE id = $1 FOR UPDATE', [first]);
    const responses = await Promise.all([work(pool, fixture.url), work(pool, fixture.url)]);
    expect(responses).toEqual(expect.arrayContaining([{ id: second, outcome: 'succeeded' }, null]));
    expect(await status(pool, first)).toMatchObject({ state: 'queued', attempts: [] });
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await expect(work(pool, fixture.url)).resolves.toEqual({ id: first, outcome: 'succeeded' });
  expect(fixture.counts).toEqual({ posts: 2, effects: 2, reads: 0 });
});

test('attempt budget and deadline independently dead-letter undispatched runs', async () => {
  const { pool } = db;
  fixture = await startFixture();
  await migrate(pool);
  const exhausted = await enqueue(pool, fixture.url, { message: 'attempts' });
  await expect(work(pool, undefined, { id: exhausted })).resolves.toBeNull();
  await expect(status(pool, exhausted)).resolves.toMatchObject({ generation: 0, state: 'queued', attempts: [] });
  for (let i = 0; i < 3; i++) {
    await expect(work(pool, fixture.url, { id: exhausted, onBarrier: async () => { throw new Error('worker interrupted'); } })).rejects.toThrow('worker interrupted');
    await pool.query('UPDATE runs SET lease_until = clock_timestamp() WHERE id = $1', [exhausted]);
  }
  await expect(work(pool, fixture.url, { id: exhausted })).resolves.toEqual({ id: exhausted, outcome: 'failed' });
  expect(await status(pool, exhausted)).toMatchObject({ state: 'failed', disposition: 'dead_letter', generation: 3, reason: 'attempts_exhausted', attempts: [
    { generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'lease_expired' }, { generation: 3, outcome: 'lease_expired' },
  ] });
  const expired = await enqueue(pool, fixture.url, { message: 'deadline' });
  await pool.query('UPDATE runs SET deadline_at = clock_timestamp() WHERE id = $1', [expired]);
  await expect(work(pool, fixture.url, { id: expired })).resolves.toEqual({ id: expired, outcome: 'failed' });
  await expect(status(pool, expired)).resolves.toMatchObject({ state: 'failed', disposition: 'dead_letter', generation: 0, reason: 'deadline_exceeded', attempts: [] });
  expect(fixture.counts).toEqual({ posts: 0, effects: 0, reads: 0 });
});

test('cancellation races the durable dispatch marker and cannot cancel after it', async () => {
  const { pool } = db;
  fixture = await startFixture();
  await migrate(pool);
  const early = await enqueue(pool, fixture.url, { message: 'early' });
  const late = await enqueue(pool, fixture.url, { message: 'late' });
  const earlyWorker = work(pool, fixture.url, { id: early, onBarrier: async (point) => {
    if (point === 'claimed') expect(await cancel(pool, early)).toBe(true);
  } });
  await expect(earlyWorker).resolves.toEqual({ id: early, outcome: 'lost_lease' });
  expect(await status(pool, early)).toMatchObject({ state: 'cancelled', attempts: [{ outcome: 'cancelled' }] });
  expect(fixture.counts.posts).toBe(0);
  const lateWorker = work(pool, fixture.url, { id: late, onBarrier: async (point) => {
    if (point === 'potentially_dispatched') expect(await cancel(pool, late)).toBe(false);
  } });
  await expect(lateWorker).resolves.toEqual({ id: late, outcome: 'succeeded' });
  expect(fixture.counts.posts).toBe(1);
});

test.each([
  { mode: 'truncate', outcome: 'succeeded', effects: 1 },
  { mode: 'drop_without_receipt', outcome: 'failed', effects: 0 },
  { mode: 'hold_without_receipt', outcome: 'failed', effects: 0 },
] as const)('a $mode transport outcome never causes an extra POST', async ({ mode, outcome, effects }) => {
  fixture = await startFixture(mode);
  await migrate(db.pool);
  const id = await enqueue(db.pool, fixture.url, { message: 'transport' });
  await expect(work(db.pool, fixture.url, { id, leaseMs: 700 })).resolves.toEqual({ id, outcome });
  const expected = effects ? { effectState: 'checkpointed', result: { echoed: 'transport' } } : { disposition: 'dead_letter', effectState: 'potentially_dispatched', reason: 'effect_outcome_unknown', result: null };
  expect(await status(db.pool, id)).toMatchObject({ state: outcome, ...expected });
  expect(fixture.counts).toEqual({ posts: 1, effects, reads: 1 });
});

test('database constraints keep lifecycle, disposition and receipt schedule consistent', async () => {
  const { pool } = db;
  fixture = await startFixture();
  await migrate(pool);
  const id = await enqueue(pool, fixture.url, { message: 'invariant' });
  await expect(pool.query("UPDATE runs SET state = 'succeeded' WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query("UPDATE runs SET disposition = 'dead_letter' WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query("UPDATE runs SET state = 'failed' WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query("UPDATE runs SET next_attempt_at = clock_timestamp() WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' });
  await expect(pool.query("UPDATE runs SET effect_state = 'potentially_dispatched' WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' });
  expect(await status(pool, id)).toMatchObject({ state: 'queued', effectState: 'intent', result: null });
});
