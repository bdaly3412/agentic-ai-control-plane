import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Payload, Result } from './task.js';
import type { ModelResult, ModelTask } from './model.js';
import type { ProviderKind } from './providers/index.js';
import type { S3Result } from './s3.js';

export const runs = pgTable('runs', {
  id: uuid().primaryKey(),
  task: text().$type<'fake-effect-v1' | 's3-object-v1' | ModelTask>().notNull(),
  provider: text().$type<'fake' | 's3-sandbox' | ProviderKind>().notNull(),
  fixtureUrl: text('fixture_url'),
  modelFingerprint: text('model_fingerprint'),
  payload: jsonb().$type<Payload>().notNull(),
  effectKey: text('effect_key').notNull(),
  effectState: text('effect_state').$type<'intent' | 'potentially_dispatched' | 'checkpointed'>().notNull().default('intent'),
  result: jsonb().$type<Result | S3Result | ModelResult>(),
  state: text().$type<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'>().notNull().default('queued'),
  disposition: text().$type<'dead_letter'>(),
  reason: text().$type<'effect_outcome_unknown' | 'attempts_exhausted' | 'deadline_exceeded' | 'tool_denied'>(),
  generation: integer().notNull().default(0),
  maxAttempts: integer('max_attempts').notNull(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const attempts = pgTable('attempts', {
  runId: uuid('run_id').notNull().references(() => runs.id),
  generation: integer().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  outcome: text().$type<'lease_expired' | 'succeeded' | 'dead_letter' | 'cancelled' | 'deferred' | 'receipt_retry'>(),
}, (table) => [primaryKey({ columns: [table.runId, table.generation] })]);

export type Run = typeof runs.$inferSelect;
