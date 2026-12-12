import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enqueueS3, migrate } from '../../src/db.js';
import { ensureBucket, listVersions, put } from '../../src/s3.js';
import type { S3Target } from '../../src/s3.js';
import { closeTestDb, setupTestDb } from '../database.js';
import { startProxy } from './proxy.js';

vi.setConfig({ testTimeout: 40_000 });

const workerPath = fileURLToPath(new URL('../worker.mjs', import.meta.url));
const lease = 3000;
export type Backend = { name: string; base: string; accessKey: string; secretKey: string };

/** The same four recovery scenarios run against the scripted emulator (CI) and a real SeaweedFS (sandbox). */
export function defineScenarios(backend: () => Backend, title: string) {
  describe(title, () => {
    let db: Awaited<ReturnType<typeof setupTestDb>>;
    let proxy: Awaited<ReturnType<typeof startProxy>>;
    let direct: S3Target;
    const children = new Map<ChildProcess, Promise<[number | null, NodeJS.Signals | null]>>();

    beforeEach(async () => {
      const { base, accessKey, secretKey } = backend();
      const bucket = `cp-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
      direct = { url: `${base}/${bucket}`, accessKey, secretKey };
      await ensureBucket(direct);
      proxy = await startProxy(base, bucket);
      db = await setupTestDb();
      await migrate(db.pool);
    });

    afterEach(async () => {
      for (const [child, exited] of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
      children.clear();
      // The worker may only ever PUT the one object and GET; any DELETE/POST/other request is a failure.
      const other = proxy?.counts.other ?? 0;
      expect(other).toBe(0);
      try { await proxy?.close(); } finally { if (db) await closeTestDb(db); }
    });

    const target = (): S3Target => ({ url: proxy.url, accessKey: direct.accessKey, secretKey: direct.secretKey });

    function worker(id: string, pause = '') {
      const { url, accessKey, secretKey } = target();
      const child = fork(workerPath, [id, pause], {
        env: { ...process.env, DATABASE_URL: db.connection, CP_SCHEMA: db.schema, CP_S3_URL: url, CP_S3_ACCESS_KEY: accessKey,
          CP_S3_SECRET_KEY: secretKey, CP_TEST_LEASE_MS: String(lease), CP_FAKE_URL: '' },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const messages: unknown[] = [];
      child.on('message', (message) => messages.push(message));
      const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('exit', (code, signal) => resolve([code, signal])));
      children.set(child, exited);
      return { child, exited, messages };
    }

    async function until(probe: () => boolean | Promise<boolean>) {
      const stop = performance.now() + 8000;
      while (!(await probe())) {
        if (performance.now() >= stop) throw new Error('timed out waiting for observed condition');
        await sleep(20);
      }
    }
    const runRow = async (id: string) => (await db.pool.query('SELECT * FROM runs WHERE id = $1', [id])).rows[0];
    const history = async (id: string) => (await db.pool.query('SELECT generation, outcome FROM attempts WHERE run_id = $1 ORDER BY generation', [id])).rows;
    const expired = (id: string) => until(async () => (await db.pool.query('SELECT lease_until <= clock_timestamp() AS e FROM runs WHERE id = $1', [id])).rows[0]?.e === true);
    const versions = async (key: string) => (await listVersions(direct, key)).length;
    async function kill(process: ReturnType<typeof worker>) {
      expect(process.child.kill('SIGKILL')).toBe(true);
      expect(await process.exited).toEqual([null, 'SIGKILL']);
    }
    // Run replacement workers until the run reaches a terminal state or `limit` workers have run.
    async function drain(id: string, limit = 6) {
      for (let i = 0; i < limit; i++) {
        const next = worker(id);
        expect(await next.exited).toEqual([0, null]);
        const row = await runRow(id);
        if (row.state === 'succeeded' || row.state === 'failed') return row;
        await sleep(300);
      }
      return runRow(id);
    }
    // Start a worker whose PUT the service commits but whose reply never arrives; return once the SERVICE shows the write.
    async function acceptedButUnacknowledged(id: string, key: string) {
      proxy.state.mode = 'hold_put_reply';
      const first = worker(id);
      await until(async () => (await versions(key)) === 1);
      const row = await runRow(id);
      expect(row).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 1, result: null });
      expect(proxy.counts.puts).toBe(1);
      await kill(first);
      proxy.state.mode = 'normal';
      await expired(id);
      return row;
    }

    test('1. normal completion: one write, matching result stored', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const only = worker(id);
      expect(await only.exited).toEqual([0, null]);
      const row = await runRow(id);
      expect(row).toMatchObject({ state: 'succeeded', effect_state: 'checkpointed', generation: 1 });
      const [entry] = await listVersions(direct, row.effect_key);
      expect(await versions(row.effect_key)).toBe(1);
      expect(row.result).toMatchObject({ objectKey: `effects/${row.effect_key}`, versionId: entry?.versionId });
      expect(proxy.counts.puts).toBe(1);
    });

    test('2. lost reply: killed after the service accepted the write, recovers by read-only lookup, one write', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const { effect_key: key } = await runRow(id);
      expect(await versions(key)).toBe(0);
      await acceptedButUnacknowledged(id, key);
      const gets = proxy.counts.lists + proxy.counts.gets;
      const row = await drain(id);
      expect(row).toMatchObject({ state: 'succeeded', effect_state: 'checkpointed', generation: 2 });
      const [entry] = await listVersions(direct, key);
      expect(row.result).toMatchObject({ versionId: entry?.versionId });
      expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'succeeded' }]);
      // Independent evidence: the proxy saw exactly one PUT, and the service holds exactly one version of the key.
      expect(proxy.counts.puts).toBe(1);
      expect(await versions(key)).toBe(1);
      expect(proxy.counts.lists + proxy.counts.gets).toBeGreaterThan(gets);
    });

    test('3a. mismatched proof: a second version appears, the worker stops with an unknown outcome and never rewrites', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const { effect_key: key } = await runRow(id);
      await acceptedButUnacknowledged(id, key);
      // Someone else wrote a different body under the same key: the service now has two versions.
      expect(await put(direct, key, { message: 'tampered' }, 3000)).toBe('sent');
      expect(await versions(key)).toBe(2);
      const row = await drain(id);
      expect(row).toMatchObject({ state: 'failed', disposition: 'dead_letter', reason: 'effect_outcome_unknown', effect_state: 'potentially_dispatched', result: null });
      expect(proxy.counts.puts).toBe(1);
      expect(await versions(key)).toBe(2);
    });

    test('3b. missing proof: marker committed but nothing reached the service, worker stops unknown and does not send', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const { effect_key: key } = await runRow(id);
      const first = worker(id, 'potentially_dispatched');
      await until(() => first.messages.includes('potentially_dispatched'));
      expect(await runRow(id)).toMatchObject({ state: 'running', effect_state: 'potentially_dispatched', generation: 1 });
      expect(proxy.counts.puts).toBe(0);
      await kill(first);
      await expired(id);
      const row = await drain(id);
      expect(row).toMatchObject({ state: 'failed', disposition: 'dead_letter', reason: 'effect_outcome_unknown', result: null });
      expect(proxy.counts.puts).toBe(0);
      expect(await versions(key)).toBe(0);
    });

    test('4a. temporary lookup failure: only the lookup is retried, then the run completes', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const { effect_key: key } = await runRow(id);
      await acceptedButUnacknowledged(id, key);
      proxy.state.lookupFailures.push(503);
      const row = await drain(id);
      expect(row).toMatchObject({ state: 'succeeded', effect_state: 'checkpointed', generation: 3 });
      expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'receipt_retry' }, { generation: 3, outcome: 'succeeded' }]);
      expect(proxy.counts.failedReads).toBe(1);
      expect(proxy.counts.puts).toBe(1);
      expect(await versions(key)).toBe(1);
    });

    test('4b. persistent lookup failure: retries stop at the attempt budget, unknown outcome, no second write', async () => {
      const id = await enqueueS3(db.pool, proxy.url, { message: 'proof' });
      const { effect_key: key } = await runRow(id);
      await acceptedButUnacknowledged(id, key);
      proxy.state.lookupFailures.push(503, 503, 503, 503, 503, 503);
      const row = await drain(id);
      expect(row).toMatchObject({ state: 'failed', disposition: 'dead_letter', reason: 'effect_outcome_unknown', generation: 3, result: null });
      expect(await history(id)).toEqual([{ generation: 1, outcome: 'lease_expired' }, { generation: 2, outcome: 'receipt_retry' }, { generation: 3, outcome: 'dead_letter' }]);
      expect(proxy.counts.failedReads).toBe(2); // one failed lookup per recovery generation, never more
      expect(proxy.counts.puts).toBe(1);
      expect(await versions(key)).toBe(1);
    });
  });
}
