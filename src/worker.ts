import type { Pool } from 'pg';
import { finishAttempt, tx } from './db.js';
import type { LockedRun } from './db.js';
import { effectKey, fixtureUrl, parsePayload, task, validateReceipt } from './task.js';
import type { Payload, Result } from './task.js';
import { modelRequest, modelResult } from './model.js';
import type { ModelResult, ModelSelection } from './model.js';
import type { ChatResult } from './providers/index.js';
import { lookup as s3Lookup, put as s3Put, s3Task } from './s3.js';
import type { S3Result, S3Target } from './s3.js';
import { endSpans, recordToolSpan, startSpan } from './spans.js';
import type { SpanOutcome, SpanStep, ToolSpan, Usage } from './spans.js';

type Outcome = 'succeeded' | 'failed' | 'receipt_retry' | 'lost_lease';
type Barrier = 'claimed' | 'potentially_dispatched' | 'before_checkpoint' | 'checkpointed';
type WorkOptions = { id?: string; leaseMs?: number; models?: readonly ModelSelection[]; s3?: S3Target; onBarrier?: (point: Barrier) => Promise<void> };

// Row selection and generation advance are one transaction, separate from all HTTP I/O.
async function claim(pool: Pool, id: string | undefined, leaseMs: number | undefined, urls: string[], fingerprints: string[]) {
  return tx(pool, async (client): Promise<LockedRun | { id: string; outcome: Outcome } | null> => {
    const selected = await client.query<LockedRun>(`SELECT * FROM runs
      WHERE ($1::uuid IS NULL OR id = $1)
        AND (state = 'queued' OR (state = 'running' AND lease_until <= clock_timestamp()))
        AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
        AND (task || '|' || fixture_url = ANY($2::text[]) OR model_fingerprint = ANY($3::text[])
          OR effect_state = 'checkpointed' OR deadline_at <= clock_timestamp()
          OR (model_fingerprint IS NOT NULL AND effect_state = 'potentially_dispatched'))
      ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [id ?? null, urls, fingerprints]);
    const run = selected.rows[0];
    if (!run) return null;
    const uncertainModel = run.task !== task && run.task !== s3Task && run.effect_state === 'potentially_dispatched';
    if (run.state === 'running') {
      await finishAttempt(client, run.id, run.generation, 'lease_expired');
      await endSpans(client, run, null, 'interrupted');
    }
    // Only a fixture can reconcile a potential dispatch; no model replacement attempt is started.
    if (!uncertainModel) {
      const result = await client.query<LockedRun>(`UPDATE runs
        SET state = 'running', generation = generation + 1, next_attempt_at = NULL,
            lease_until = least(deadline_at, clock_timestamp() + $2::integer * interval '1 millisecond')
        WHERE id = $1 AND generation < max_attempts AND deadline_at > clock_timestamp()
          AND (task || '|' || fixture_url = ANY($3::text[]) OR model_fingerprint = ANY($4::text[]))
        RETURNING *`, [run.id, leaseMs ?? (run.task === task || run.task === s3Task ? 5000 : 32_000), urls, fingerprints]);
      const claimed = result.rows[0];
      if (claimed) {
        await client.query('INSERT INTO attempts (run_id, generation) VALUES ($1, $2)', [claimed.id, claimed.generation]);
        return claimed;
      }
    }
    if (run.effect_state === 'checkpointed') {
      await client.query("UPDATE runs SET state = 'succeeded', lease_until = NULL WHERE id = $1", [run.id]);
      return { id: run.id, outcome: 'succeeded' };
    }
    await client.query(`UPDATE runs SET state = 'failed', disposition = 'dead_letter', lease_until = NULL, next_attempt_at = NULL,
      reason = CASE WHEN effect_state = 'potentially_dispatched' THEN 'effect_outcome_unknown'
                    WHEN deadline_at <= clock_timestamp() THEN 'deadline_exceeded'
                    ELSE 'attempts_exhausted' END WHERE id = $1`, [run.id]);
    return { id: run.id, outcome: 'failed' };
  });
}

type Mutation = 'dispatch' | 'renew' | 'observe' | 'checkpoint' | 'succeeded' | 'failed' | 'denied' | 'receipt_retry';
const mutations = {
  dispatch: ["effect_state = 'potentially_dispatched'", 'intent'],
  renew: ["lease_until = least(deadline_at, clock_timestamp() + $3::integer * interval '1 millisecond')", 'potentially_dispatched'],
  observe: ['lease_until = lease_until', 'potentially_dispatched'],
  checkpoint: ["effect_state = 'checkpointed', result = $3::jsonb", 'potentially_dispatched'],
  succeeded: ["state = 'succeeded', lease_until = NULL", 'checkpointed'],
  failed: ["state = 'failed', disposition = 'dead_letter', lease_until = NULL, reason = 'effect_outcome_unknown'", 'potentially_dispatched'],
  denied: ["state = 'failed', disposition = 'dead_letter', lease_until = NULL, reason = 'tool_denied'", 'potentially_dispatched'],
  receipt_retry: [`state = 'queued', lease_until = NULL, next_attempt_at = least(deadline_at,
    clock_timestamp() + least(30, power(2, least(generation - 1, 5))) * interval '1 second')`, 'potentially_dispatched'],
} as const;

type SpanEvent = { step: SpanStep; outcome?: SpanOutcome; usage?: Usage };

async function mutate(pool: Pool, run: LockedRun, change: Mutation, arg?: number | Result | S3Result | ModelResult,
  span?: SpanEvent, tool?: ToolSpan) {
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
    if (row && span) {
      if (span.outcome === undefined) await startSpan(client, run, span.step);
      else await endSpans(client, run, span.step, span.outcome, span.usage);
    }
    if (row && tool) await recordToolSpan(client, run, tool);
    if (row && (change === 'succeeded' || change === 'failed' || change === 'denied' || change === 'receipt_retry')) {
      await finishAttempt(client, run.id, run.generation, change === 'failed' || change === 'denied' ? 'dead_letter' : change);
    }
    return row;
  });
}

async function receipt(url: string, key: string, payload: Payload, timeout: number, method: 'POST' | 'GET'): Promise<Result | 'transient' | 'invalid'> {
  let response: Response;
  try {
    response = await fetch(`${url}/effects/${key}`, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
    });
  } catch {
    return 'transient';
  }
  if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json' || !response.body) {
    void response.body?.cancel().catch(() => {});
    return response.status === 429 || response.status >= 500 ? 'transient' : 'invalid';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 4096) {
        void reader.cancel().catch(() => {});
        return 'invalid';
      }
      chunks.push(next.value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return 'transient';
  } finally {
    reader.releaseLock();
  }
  try {
    return validateReceipt(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown, key, payload);
  } catch {
    return 'invalid';
  }
}

export async function work(pool: Pool, configuredUrl: string | undefined, { id, leaseMs, models = [], s3, onBarrier }: WorkOptions = {}) {
  if (leaseMs !== undefined && (!Number.isInteger(leaseMs) || leaseMs < 250 || leaseMs > 60_000)) throw new Error('invalid lease duration');
  const url = configuredUrl ? fixtureUrl(configuredUrl) : undefined;
  // Bind each target to its task so a row can only be claimed by a worker configured for that exact task + target.
  const urls = [url === undefined ? undefined : `${task}|${url}`, s3 ? `${s3Task}|${s3.url}` : undefined].filter((value): value is string => value !== undefined);
  const claimed = await claim(pool, id, leaseMs, urls, models.map(({ fingerprint }) => fingerprint));
  if (!claimed || 'outcome' in claimed) return claimed;
  const run = claimed;
  const reply = (outcome: Outcome) => ({ id: run.id, outcome });
  async function finish(change: 'succeeded' | 'failed' | 'denied' | 'receipt_retry', span?: SpanEvent, tool?: ToolSpan) {
    if (!await mutate(pool, run, change, undefined, span, tool)) return reply('lost_lease');
    return reply(change === 'denied' ? 'failed' : change);
  }
  await onBarrier?.('claimed');
  if (run.effect_state === 'checkpointed') return finish('succeeded');
  const payload = parsePayload(run.payload);
  if (run.effect_key !== effectKey(run.id, payload, run.task)) throw new Error('persisted effect key does not match the run and payload');
  const fresh = run.effect_state === 'intent';
  const isModel = run.task !== task && run.task !== s3Task;
  const selection = isModel ? models.find(({ kind, fingerprint }) => kind === run.provider && fingerprint === run.model_fingerprint) : undefined;
  if (isModel && (!selection || !fresh)) throw new Error('claim invariant: expected matching model intent');
  const target = run.task === s3Task ? s3?.url : url;
  if (!isModel && (!target || run.fixture_url !== target)) throw new Error('claim invariant: expected matching fixture');
  if (fresh) {
    if (!await mutate(pool, run, 'dispatch', undefined, isModel ? { step: 'provider' } : undefined)) return reply('lost_lease');
    await onBarrier?.('potentially_dispatched');
  }
  async function checkpoint(result: Result | S3Result | ModelResult, span?: SpanEvent, tool?: ToolSpan) {
    await onBarrier?.('before_checkpoint');
    if (!await mutate(pool, run, 'checkpoint', result, span, tool)) return reply('lost_lease');
    await onBarrier?.('checkpointed');
    return finish('succeeded');
  }
  if (run.task !== task && run.task !== s3Task && selection) {
    const renewalStarted = performance.now();
    const renewed = await mutate(pool, run, 'renew', leaseMs ?? 32_000);
    const remaining = (renewed?.remaining_ms ?? 0) - Math.ceil(performance.now() - renewalStarted);
    if (remaining <= 100) return reply('lost_lease');
    let chat: ChatResult;
    try {
      chat = await selection.adapter.chat(modelRequest(run.task, payload), AbortSignal.timeout(remaining - 100));
    } catch {
      return finish('failed', { step: 'provider', outcome: 'unknown' });
    }
    const span = { step: 'provider', outcome: 'succeeded', usage: chat.usage } as const;
    const startedAt = new Date();
    const started = performance.now();
    const result = modelResult(run.task, chat);
    const latencyMs = Math.round(performance.now() - started);
    if (!result) return finish('denied', span, { step: 'tool_policy', startedAt, latencyMs });
    return checkpoint(result, span, 'length' in result ? { step: 'text_length', startedAt, latencyMs } : undefined);
  }
  const trustedUrl = url ?? '';
  async function request(method: 'POST' | 'GET') {
    const step = method === 'POST' ? 'fixture_post' : 'fixture_get';
    const renewed = await mutate(pool, run, 'renew', leaseMs ?? 5000, { step });
    const remaining = renewed?.remaining_ms ?? 0;
    if (remaining <= 100) return null;
    const timeout = Math.min(2000, remaining - 100);
    const result = s3 && run.task === s3Task
      ? method === 'POST' ? await s3Put(s3, run.effect_key, payload, timeout) : await s3Lookup(s3, run.effect_key, payload, timeout)
      : await receipt(trustedUrl, run.effect_key, payload, timeout, method);
    const outcome = typeof result !== 'string' || result === 'sent' ? 'succeeded' : result;
    return await mutate(pool, run, 'observe', undefined, { step, outcome }) ? result : null;
  }
  // Only the worker that committed the intent transition may try POST. A recovery does GET only.
  let result = fresh ? await request('POST') : undefined;
  if (result === undefined || result === 'sent' || result === 'invalid' || result === 'transient') result = await request('GET');
  if (result === null) return reply('lost_lease');
  if (result === 'transient') return finish(run.generation < run.max_attempts ? 'receipt_retry' : 'failed');
  if (result === 'invalid' || result === 'sent') return finish('failed');
  return checkpoint(result);
}
