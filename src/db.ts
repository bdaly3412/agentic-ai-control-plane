import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { attempts, runs } from './schema.js';
import type { Run } from './schema.js';
import { effectKey, fixtureUrl, parsePayload, provider, task } from './task.js';
import type { Payload } from './task.js';
import type { ModelSelection, ModelTask } from './model.js';
import { runSpans } from './spans.js';
import { s3Provider, s3Task, s3Url } from './s3.js';

const migrations = ['001_initial.sql', '002_run_lifecycle.sql', '003_model_runs_and_spans.sql', '004_s3_sandbox_task.sql'];

export function openDb(connection: string | undefined, schema = 'public') {
  if (!connection) throw new Error('DATABASE_URL is required');
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('invalid CP_SCHEMA');
  const url = new URL(connection);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('DATABASE_URL must be a PostgreSQL URL');
  // pg gives URL parameters precedence over Pool options; enforce the selected schema on the URL.
  url.searchParams.set('options', `-c search_path=${schema}`);
  return new Pool({ connectionString: url.href, connectionTimeoutMillis: 3000 });
}

export async function tx<T>(pool: Pool, body: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const value = await body(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(pool: Pool) {
  await tx(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('agentic-ai-control-plane:' || current_schema()))");
    await client.query('CREATE TABLE IF NOT EXISTS cp_migrations (version integer PRIMARY KEY)');
    const result = await client.query<{ version: number }>('SELECT version FROM cp_migrations ORDER BY version');
    if (result.rows.length > migrations.length || result.rows.some(({ version }, i) => version !== i + 1)) {
      throw new Error('unsupported migration history');
    }
    for (const [i, file] of migrations.entries()) {
      if (i < result.rows.length) continue;
      await client.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
      await client.query('INSERT INTO cp_migrations (version) VALUES ($1)', [i + 1]);
    }
  });
}

export async function readiness(pool: Pool) {
  const result = await pool.query<{ version: number }>(`SELECT version FROM cp_migrations
    WHERE to_regclass('runs') IS NOT NULL AND to_regclass('attempts') IS NOT NULL
      AND to_regclass('run_spans') IS NOT NULL ORDER BY version`);
  if (result.rows.length !== migrations.length || result.rows.some(({ version }, i) => version !== i + 1)) {
    throw new Error('database migration is not ready');
  }
  return { ready: true, migration: migrations.length };
}

export async function enqueue(pool: Pool, url: string, input: Payload) {
  const id = randomUUID();
  const payload = parsePayload(input);
  await drizzle(pool).insert(runs).values({
    id, task, provider, fixtureUrl: fixtureUrl(url), payload, effectKey: effectKey(id, payload),
    maxAttempts: 3, deadlineAt: sql`clock_timestamp() + interval '5 minutes'`,
  });
  return id;
}

export async function enqueueS3(pool: Pool, url: string, input: Payload) {
  const id = randomUUID();
  const payload = parsePayload(input);
  await drizzle(pool).insert(runs).values({
    id, task: s3Task, provider: s3Provider, fixtureUrl: s3Url(url), payload, effectKey: effectKey(id, payload, s3Task),
    maxAttempts: 3, deadlineAt: sql`clock_timestamp() + interval '5 minutes'`,
  });
  return id;
}

export async function enqueueModel(pool: Pool, modelTask: ModelTask, selection: ModelSelection, input: Payload) {
  const id = randomUUID();
  const payload = parsePayload(input);
  await drizzle(pool).insert(runs).values({ id, task: modelTask, provider: selection.kind,
    modelFingerprint: selection.fingerprint, payload, effectKey: effectKey(id, payload, modelTask),
    maxAttempts: 3, deadlineAt: sql`clock_timestamp() + interval '5 minutes'` });
  return id;
}

export async function status(pool: Pool, id?: string) {
  const db = drizzle(pool);
  if (!id) return db.select().from(runs).orderBy(asc(runs.createdAt), asc(runs.id));
  const [run] = await db.select().from(runs).where(eq(runs.id, id));
  if (!run) return null;
  return { ...run, attempts: await db.select().from(attempts).where(eq(attempts.runId, id)).orderBy(asc(attempts.generation)),
    spans: await runSpans(pool, id) };
}

export type LockedRun = {
  id: string;
  state: Run['state'];
  effect_state: Run['effectState'];
  task: Run['task'];
  provider: Run['provider'];
  fixture_url: string | null;
  model_fingerprint: string | null;
  payload: Payload;
  effect_key: string;
  generation: number;
  max_attempts: number;
};

export async function finishAttempt(client: PoolClient, id: string, generation: number, outcome: NonNullable<typeof attempts.$inferSelect.outcome>) {
  const result = await client.query(`UPDATE attempts SET outcome = $3, finished_at = clock_timestamp()
    WHERE run_id = $1 AND generation = $2 AND outcome IS NULL`, [id, generation, outcome]);
  if (result.rowCount !== 1) throw new Error('attempt invariant: expected one open attempt');
}

export async function cancel(pool: Pool, id: string) {
  return tx(pool, async (client) => {
    const selected = await client.query<LockedRun>('SELECT * FROM runs WHERE id = $1 FOR UPDATE', [id]);
    const run = selected.rows[0];
    if (!run || !['queued', 'running'].includes(run.state) || run.effect_state !== 'intent') return false;
    await client.query("UPDATE runs SET state = 'cancelled', lease_until = NULL WHERE id = $1", [id]);
    if (run.state === 'running') await finishAttempt(client, id, run.generation, 'cancelled');
    return true;
  });
}
