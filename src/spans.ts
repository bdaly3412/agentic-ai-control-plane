import type { Pool, PoolClient } from 'pg';
import type { ChatResult } from './providers/index.js';

export type SpanStep = 'provider' | 'text_length' | 'tool_policy' | 'fixture_post' | 'fixture_get';
export type SpanOutcome = 'succeeded' | 'unknown' | 'denied' | 'interrupted' | 'transient' | 'invalid';
export type Usage = ChatResult['usage'];
export type ToolSpan = { step: 'text_length' | 'tool_policy'; startedAt: Date; latencyMs: number };

type Attempt = { id: string; generation: number };

// Call only in the same transaction as the authoritative run fence/row lock.
export async function startSpan(client: PoolClient, run: Attempt, step: SpanStep) {
  await client.query('INSERT INTO run_spans (run_id, generation, step) VALUES ($1, $2, $3)', [run.id, run.generation, step]);
}

export async function recordToolSpan(client: PoolClient, run: Attempt, span: ToolSpan) {
  await client.query(`INSERT INTO run_spans (run_id, generation, step, started_at, latency_ms, outcome)
    VALUES ($1, $2, $3, $4, $5, $6)`,
  [run.id, run.generation, span.step, span.startedAt, span.latencyMs, span.step === 'tool_policy' ? 'denied' : 'succeeded']);
}

export async function endSpans(client: PoolClient, run: Attempt, step: SpanStep | null, outcome: SpanOutcome, usage: Usage = {}) {
  const result = await client.query(`UPDATE run_spans SET outcome = $4,
    latency_ms = greatest(0, extract(epoch FROM (clock_timestamp() - started_at)) * 1000)::bigint,
    input_tokens = $5, output_tokens = $6, total_tokens = $7
    WHERE run_id = $1 AND generation = $2 AND ($3::text IS NULL OR step = $3) AND outcome IS NULL`,
  [run.id, run.generation, step, outcome, usage.inputTokens ?? null, usage.outputTokens ?? null, usage.totalTokens ?? null]);
  if (step !== null && result.rowCount !== 1) throw new Error('span invariant: expected one open span');
}

export async function runSpans(pool: Pool, id: string) {
  const { rows } = await pool.query<{ version: number; generation: number; step: SpanStep; startedAt: Date;
    latencyMs: number | null; outcome: SpanOutcome | null; input: string | null; output: string | null; total: string | null }>(`
    SELECT version, generation, step, started_at AS "startedAt", latency_ms::float8 AS "latencyMs", outcome,
      input_tokens::text AS input, output_tokens::text AS output, total_tokens::text AS total
    FROM run_spans WHERE run_id = $1 ORDER BY generation, started_at, step`, [id]);
  return rows.map(({ input, output, total, ...span }) => ({ ...span, ...(span.step === 'provider' ? { usage: {
    ...(input === null ? {} : { inputTokens: Number(input) }),
    ...(output === null ? {} : { outputTokens: Number(output) }),
    ...(total === null ? {} : { totalTokens: Number(total) }),
  } } : {}) }));
}
