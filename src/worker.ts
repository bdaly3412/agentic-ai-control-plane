import type { Pool } from 'pg';
import { finishAttempt, tx } from './db.js';
import type { LockedRun } from './db.js';
import { effectKey, fixtureUrl, parsePayload, validateReceipt } from './task.js';
import type { Payload, Result } from './task.js';

type Outcome = 'succeeded' | 'dead_letter' | 'deferred' | 'lost_lease';
type Barrier = 'claimed' | 'potentially_dispatched' | 'before_checkpoint' | 'checkpointed';
type WorkOptions = { id?: string; leaseMs?: number; onBarrier?: (point: Barrier) => Promise<void> };

// Row selection and generation advance are one transaction, separate from all fixture I/O.
async function claim(pool: Pool, id: string | undefined, leaseMs: number, url: string | undefined) {
  return tx(pool, async (client): Promise<LockedRun | { id: string; outcome: Outcome } | null> => {
    const selected = await client.query<LockedRun>(`SELECT * FROM runs
      WHERE ($1::uuid IS NULL OR id = $1)
        AND (state = 'queued' OR (state = 'running' AND lease_until <= clock_timestamp()))
        AND (fixture_url = $2 OR effect_state = 'checkpointed' OR deadline_at <= clock_timestamp())
      ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [id ?? null, url ?? null]);
    const run = selected.rows[0];
    if (!run) return null;
    if (run.state === 'running') await finishAttempt(client, run.id, run.generation, 'lease_expired');
    const result = await client.query<LockedRun>(`UPDATE runs
      SET state = 'running', generation = generation + 1,
          lease_until = least(deadline_at, clock_timestamp() + $2::integer * interval '1 millisecond')
      WHERE id = $1 AND generation < max_attempts AND deadline_at > clock_timestamp()
      RETURNING *`, [run.id, leaseMs]);
    const claimed = result.rows[0];
    if (claimed) {
      await client.query('INSERT INTO attempts (run_id, generation) VALUES ($1, $2)', [claimed.id, claimed.generation]);
      return claimed;
    }
    if (run.effect_state === 'checkpointed') {
      await client.query("UPDATE runs SET state = 'succeeded', lease_until = NULL WHERE id = $1", [run.id]);
      return { id: run.id, outcome: 'succeeded' };
    }
    await client.query(`UPDATE runs SET state = 'dead_letter', lease_until = NULL,
      reason = CASE WHEN effect_state = 'potentially_dispatched' THEN 'effect_outcome_unknown'
                    WHEN deadline_at <= clock_timestamp() THEN 'deadline_exceeded'
                    ELSE 'attempts_exhausted' END WHERE id = $1`, [run.id]);
    return { id: run.id, outcome: 'dead_letter' };
  });
}

type Mutation = 'dispatch' | 'renew' | 'checkpoint' | 'succeeded' | 'dead_letter' | 'deferred';
const mutations = {
  dispatch: ["effect_state = 'potentially_dispatched'", 'intent'],
  renew: ["lease_until = least(deadline_at, clock_timestamp() + $3::integer * interval '1 millisecond')", 'potentially_dispatched'],
  checkpoint: ["effect_state = 'checkpointed', result = $3::jsonb", 'potentially_dispatched'],
  succeeded: ["state = 'succeeded', lease_until = NULL", 'checkpointed'],
  dead_letter: ["state = 'dead_letter', lease_until = NULL, reason = 'effect_outcome_unknown'", 'potentially_dispatched'],
  deferred: ["state = 'queued', lease_until = NULL", 'intent'],
} as const;

async function mutate(pool: Pool, run: LockedRun, change: Mutation, arg?: number | Result) {
  const [set, expected] = mutations[change];
  return tx(pool, async (client) => {
    // Recheck database time after taking the lock, even if a concurrent writer made no update.
    await client.query('SELECT id FROM runs WHERE id = $1 FOR UPDATE', [run.id]);
    const params = arg === undefined ? [run.id, run.generation] : [run.id, run.generation, arg];
    const result = await client.query<{ remaining_ms: number | null }>(`UPDATE runs SET ${set}
      WHERE id = $1 AND generation = $2 AND state = 'running' AND effect_state = '${expected}'
        AND lease_until > clock_timestamp() AND deadline_at > clock_timestamp()
      RETURNING floor(extract(epoch FROM (lease_until - clock_timestamp())) * 1000)::integer AS remaining_ms`, params);
    const row = result.rows[0];
    if (row && (change === 'succeeded' || change === 'dead_letter' || change === 'deferred')) {
      await finishAttempt(client, run.id, run.generation, change);
    }
    return row;
  });
}

async function receipt(url: string, key: string, payload: Payload, timeout: number, method: 'POST' | 'GET') {
  const response = await fetch(`${url}/effects/${key}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
  });
  if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json' || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('invalid fixture response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 4096) throw new Error('fixture response too large');
      chunks.push(next.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return validateReceipt(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown, key, payload);
}

export async function work(pool: Pool, configuredUrl: string | undefined, { id, leaseMs = 5000, onBarrier }: WorkOptions = {}) {
  if (!Number.isInteger(leaseMs) || leaseMs < 250 || leaseMs > 60_000) throw new Error('invalid lease duration');
  const url = configuredUrl ? fixtureUrl(configuredUrl) : undefined;
  const claimed = await claim(pool, id, leaseMs, url);
  if (!claimed || 'outcome' in claimed) return claimed;
  const run = claimed;
  const reply = (outcome: Outcome) => ({ id: run.id, outcome });
  async function finish(change: 'succeeded' | 'dead_letter' | 'deferred') {
    return reply(await mutate(pool, run, change) ? change : 'lost_lease');
  }
  await onBarrier?.('claimed');
  if (run.effect_state === 'checkpointed') return finish('succeeded');
  if (!url || run.fixture_url !== url) return finish(run.effect_state === 'intent' ? 'deferred' : 'dead_letter');
  const trustedUrl = url;
  const payload = parsePayload(run.payload);
  if (run.effect_key !== effectKey(run.id, payload)) throw new Error('persisted effect key does not match the run and payload');
  const fresh = run.effect_state === 'intent';
  if (fresh) {
    if (!await mutate(pool, run, 'dispatch')) return reply('lost_lease');
    await onBarrier?.('potentially_dispatched');
  }
  async function request(method: 'POST' | 'GET') {
    const renewed = await mutate(pool, run, 'renew', leaseMs);
    const remaining = renewed?.remaining_ms ?? 0;
    if (remaining <= 100) return null;
    try {
      return await receipt(trustedUrl, run.effect_key, payload, Math.min(2000, remaining - 100), method);
    } catch {
      return undefined;
    }
  }
  // Only the worker that committed the intent transition may try POST. A recovery does GET only.
  let result = fresh ? await request('POST') : undefined;
  if (result === undefined) result = await request('GET');
  if (result === null) return reply('lost_lease');
  if (result === undefined) return finish('dead_letter');
  await onBarrier?.('before_checkpoint');
  if (!await mutate(pool, run, 'checkpoint', result)) return reply('lost_lease');
  await onBarrier?.('checkpointed');
  return finish('succeeded');
}
