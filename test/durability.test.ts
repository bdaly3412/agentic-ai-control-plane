import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { enqueue as insertRun, migrate } from '../src/db.js';
import { startFixture } from '../src/fixture.js';
import { closeTestDb, setupTestDb } from './database.js';

// A case can observe several distinct barriers. Keep each barrier's 4s bound,
// but give the subprocess case itself enough time for all phases and cleanup.
vi.setConfig({ testTimeout: 15_000 });

const workerPath = fileURLToPath(new URL('./worker.mjs', import.meta.url));
let db: Awaited<ReturnType<typeof setupTestDb>>;
let fixture: Awaited<ReturnType<typeof startFixture>>;
const children = new Map<ChildProcess, Promise<[number | null, NodeJS.Signals | null]>>();

beforeEach(async () => {
  db = await setupTestDb();
  await migrate(db.pool);
});

afterEach(async () => {
  for (const [child, exited] of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  children.clear();
  try {
    await fixture?.close();
  } finally {
    if (db) await closeTestDb(db);
  }
});

function worker(id: string, pause = '') {
  const child = fork(workerPath, [id, pause], {
    env: { ...process.env, DATABASE_URL: db.connection, CP_SCHEMA: db.schema, CP_FAKE_URL: fixture.url },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const messages: unknown[] = [];
  child.on('message', (message) => messages.push(message));
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('exit', (code, signal) => resolve([code, signal])));
  children.set(child, exited);
  return { child, exited, messages };
}

async function until(probe: () => boolean | Promise<boolean>) {
  const stop = performance.now() + 4000;
  while (!(await probe())) {
    if (performance.now() >= stop) throw new Error('timed out waiting for observed barrier');
    await sleep(15);
  }
}

async function expired(id: string) {
  await until(async () => (await db.pool.query('SELECT lease_until <= clock_timestamp() AS expired FROM runs WHERE id = $1', [id])).rows[0]?.expired === true);
}

async function runRow(id: string) {
  return (await db.pool.query('SELECT * FROM runs WHERE id = $1', [id])).rows[0];
}

async function history(id: string) {
  return (await db.pool.query('SELECT generation, outcome FROM attempts WHERE run_id = $1 ORDER BY generation', [id])).rows;
}

async function enqueue(mode?: Parameters<typeof startFixture>[0]) {
  fixture = await startFixture(mode);
  return insertRun(db.pool, fixture.url, { message: 'proof' });
}

async function kill(process: ReturnType<typeof worker>) {
  expect(process.child.kill('SIGKILL')).toBe(true);
  expect(await process.exited).toEqual([null, 'SIGKILL']);
}

test('SIGKILL after a committed checkpoint reuses it without requests', async () => {
  const id = await enqueue();
  const first = worker(id, 'checkpointed');
  await until(() => first.messages.includes('checkpointed'));
  expect(await runRow(id)).toMatchObject({ state: 'running', effect_state: 'checkpointed', generation: 1, result: { echoed: 'proof' } });
  expect(fixture.counts).toMatchObject({ posts: 1, effects: 1, reads: 0 });
  await kill(first);
  await expired(id);
  const replacement = worker(id);
  expect(await replacement.exited).toEqual([0, null]);
  expect(await runRow(id)).toMatchObject({ state: 'succeeded', generation: 2, result: { echoed: 'proof' } });
  expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'succeeded' }]);
  expect(fixture.counts).toMatchObject({ posts: 1, effects: 1, reads: 0 });
});

test('SIGKILL after the fixture commits before ack recovers its positive receipt once', async () => {
  const id = await enqueue('hold_after_effect');
  const first = worker(id);
  await until(() => fixture.counts.effects === 1);
  const row = await runRow(id);
  expect(row).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 1, result: null });
  expect(fixture.receipt(row.effect_key)).toEqual({ effectKey: row.effect_key, payload: { message: 'proof' }, result: { echoed: 'proof' } });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 0 });
  await kill(first);
  await expired(id);
  expect(await worker(id).exited).toEqual([0, null]);
  expect(await runRow(id)).toMatchObject({ state: 'succeeded', effect_state: 'checkpointed', generation: 2, result: { echoed: 'proof' } });
  expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'succeeded' }]);
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 1 });
});

test.each([
  { name: 'after POST without a receipt', mode: 'hold_without_receipt', pause: '', posts: 1, effects: 0 },
  { name: 'after the marker but before POST', mode: 'normal', pause: 'potentially_dispatched', posts: 0, effects: 0 },
  { name: 'after an effect with a mismatched receipt', mode: 'corrupt_receipt', pause: '', posts: 1, effects: 1 },
] as const)('SIGKILL $name dead-letters the unknown without dispatching again', async ({ mode, pause, posts, effects }) => {
  const id = await enqueue(mode);
  const first = worker(id, pause);
  await until(() => pause ? first.messages.includes(pause) : fixture.counts.posts === posts && fixture.counts.effects === effects);
  const row = await runRow(id);
  expect(row).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 1, result: null });
  if (!effects) expect(fixture.receipt(row.effect_key)).toBeUndefined();
  expect(fixture.counts).toEqual({ posts, effects, reads: 0 });
  await kill(first);
  await expired(id);
  expect(await worker(id).exited).toEqual([0, null]);
  expect(await runRow(id)).toMatchObject({ state: 'failed', disposition: 'dead_letter', effect_state: 'potentially_dispatched', reason: 'effect_outcome_unknown', generation: 2, result: null });
  expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'dead_letter' }]);
  const repeated = worker(id);
  expect(await repeated.exited).toEqual([0, null]);
  expect(repeated.messages).toContainEqual({ outcome: null });
  expect(fixture.counts).toEqual({ posts, effects, reads: 1 });
});

test('a live stale worker cannot checkpoint while the replacement holds an unexpired lease', async () => {
  const id = await enqueue();
  const stale = worker(id, 'before_checkpoint');
  await until(() => stale.messages.includes('before_checkpoint'));
  expect(await runRow(id)).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 1, result: null });
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 0 });
  await expired(id);
  const replacement = worker(id, 'before_checkpoint');
  await until(() => replacement.messages.includes('before_checkpoint'));
  expect(stale.child.exitCode).toBeNull();
  expect(await runRow(id)).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 2, result: null });
  stale.child.send('release');
  expect(await stale.exited).toEqual([0, null]);
  expect(stale.messages).toContainEqual({ outcome: { id, outcome: 'lost_lease' } });
  const active = await db.pool.query('SELECT generation, result, effect_state, lease_until > clock_timestamp() AS active FROM runs WHERE id = $1', [id]);
  expect(active.rows[0]).toEqual({ generation: 2, result: null, effect_state: 'potentially_dispatched', active: true });
  replacement.child.send('release');
  expect(await replacement.exited).toEqual([0, null]);
  expect(await runRow(id)).toMatchObject({ state: 'succeeded', generation: 2, result: { echoed: 'proof' } });
  expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'succeeded' }]);
  expect(fixture.counts).toEqual({ posts: 1, effects: 1, reads: 1 });
});
