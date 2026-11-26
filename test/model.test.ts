import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { closeTestDb, setupTestDb } from './database.js';
import { enqueueModel, migrate, status } from '../src/db.js';
import { modelSelection, modelText } from '../src/model.js';
import { work } from '../src/worker.js';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const workerPath = fileURLToPath(new URL('./worker.mjs', import.meta.url));
let db: Awaited<ReturnType<typeof setupTestDb>>;
let server: ReturnType<typeof createServer> | undefined;

beforeEach(async () => {
  db = await setupTestDb();
  await migrate(db.pool);
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  await closeTestDb(db);
});

async function fixture(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no test fixture address');
  return `http://127.0.0.1:${address.port}`;
}

function childEnv(config: Record<string, string | undefined> = {}) {
  return { ...process.env, DATABASE_URL: db.connection, CP_SCHEMA: db.schema,
    CP_FAKE_URL: undefined, CP_MODEL: undefined, CP_PROVIDER_URL: undefined, CP_PROVIDER_AUTH: undefined,
    CP_PROVIDER_AUTH_ENV: undefined, ...config };
}

function cli(args: string[], config: Record<string, string | undefined> = {}) {
  return exec(process.execPath, [cliPath, ...args], { timeout: 6000, env: childEnv(config) });
}

const json = (res: ServerResponse, value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const config = (url: string) => ({ CP_MODEL: 'fixture-model', CP_PROVIDER_URL: url, CP_PROVIDER_AUTH: 'none' });
const openaiText = (content: string) => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
const openaiCalls = (...calls: { name: string; args: string }[]) => ({ choices: [{ finish_reason: 'tool_calls', message: {
  role: 'assistant', content: null, tool_calls: calls.map(({ name, args }, i) => ({
    id: `call_${i}`, type: 'function', function: { name, arguments: args },
  })),
} }] });
const modelArgs = (task: string = modelText, prompt = 'prompt-marker') => ['run', task, '--provider', 'openai-compatible', '--message', prompt];

test.each(['openai-compatible', 'ollama'])('built CLI persists %s text and provider usage', async (kind) => {
  const requests: unknown[] = [];
  const url = await fixture((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, body: JSON.parse(body) });
      const message = { role: 'assistant', content: 'model text' };
      json(res, kind === 'ollama' ? { done: true, done_reason: 'stop', message, prompt_eval_count: 0, eval_count: 3 }
        : { choices: [{ finish_reason: 'stop', message }], usage: { prompt_tokens: 0, completion_tokens: 3, total_tokens: 3 } });
    });
  });
  const run = await cli(['run', 'model-text-v1', '--provider', kind, '--message', 'prompt-marker'], config(url));
  const { id, outcome } = JSON.parse(run.stdout);
  expect(outcome).toBe('succeeded');
  expect(run.stderr).toBe('');
  expect(requests).toEqual([{ method: 'POST', path: kind === 'ollama' ? '/api/chat' : '/v1/chat/completions',
    body: { model: 'fixture-model', stream: false, messages: [{ role: 'user', content: 'prompt-marker' }] } }]);
  expect(JSON.parse((await cli(['status', id])).stdout)).toMatchObject({ state: 'succeeded', result: { text: 'model text' },
    attempts: [{ generation: 1, outcome: 'succeeded' }], spans: [{ generation: 1, version: 1, step: 'provider', outcome: 'succeeded',
      latencyMs: expect.any(Number), usage: kind === 'ollama' ? { inputTokens: 0, outputTokens: 3 } : { inputTokens: 0, outputTokens: 3, totalTokens: 3 } }] });
});

test.each([
  { label: 'allowed', task: 'model-text-length-v1', calls: [{ name: 'text_length', args: '{"text":"a😀"}' }], outcome: 'succeeded' },
  { label: 'not invited', task: modelText, calls: [{ name: 'text_length', args: '{"text":"no"}' }], outcome: 'denied' },
  { label: 'fixture write name', task: 'model-text-length-v1', calls: [{ name: 'fake-effect-v1', args: '{"text":"no"}' }], outcome: 'denied' },
  { label: 'malformed arguments', task: 'model-text-length-v1', calls: [{ name: 'text_length', args: '{"text":432}' }], outcome: 'denied' },
  { label: 'duplicate calls', task: 'model-text-length-v1', calls: Array.from({ length: 2 }, () => ({ name: 'text_length', args: '{"text":"no"}' })), outcome: 'denied' },
  { label: 'invalid wire JSON', task: 'model-text-length-v1', calls: [{ name: 'text_length', args: 'invalid:' }], outcome: 'unknown' },
])('one model request with $label tool output', async ({ task, calls, outcome }) => {
  const requests: { method?: string; tools?: { function: { name: string } }[] }[] = [];
  const url = await fixture((req, res) => {
    let body = '';
    req.on('data', (part) => { body += part; });
    req.on('end', () => {
      requests.push({ ...JSON.parse(body), method: req.method });
      json(res, openaiCalls(...calls));
    });
  });
  const run = JSON.parse((await cli(modelArgs(task), config(url))).stdout);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.method).toBe('POST');
  expect(requests[0]?.tools?.map(({ function: fn }) => fn.name)).toEqual(task === modelText ? undefined : ['text_length']);
  const saved = await status(db.pool, run.id);
  if (!saved || Array.isArray(saved)) throw new Error('missing run status');
  expect(run.outcome).toBe(outcome === 'succeeded' ? 'succeeded' : 'failed');
  expect(saved).toMatchObject(outcome === 'succeeded' ? { state: 'succeeded', result: { length: 2 } }
    : { state: 'failed', result: null, reason: outcome === 'denied' ? 'tool_denied' : 'effect_outcome_unknown' });
  expect(saved.spans.map(({ step, outcome: result }) => [step, result])).toEqual(outcome === 'unknown' ? [['provider', 'unknown']]
    : [['provider', 'succeeded'], [outcome === 'denied' ? 'tool_policy' : 'text_length', outcome]]);
});

test('subprocess stderr and stored spans exclude endpoint, prompt, token, tool body and provider error', async () => {
  const prompt = 'PRIVATE_PROMPT_MARKER';
  const tool = 'PRIVATE_TOOL_BODY_MARKER';
  const token = 'PRIVATE_AUTH_TOKEN_MARKER';
  const rawError = 'PRIVATE_PROVIDER_ERROR_MARKER';
  const seen: { auth: string | undefined; method: string | undefined }[] = [];
  const url = await fixture((req, res) => {
    seen.push({ auth: req.headers.authorization, method: req.method });
    if (seen.length === 1) return json(res, openaiCalls({ name: 'text_length', args: JSON.stringify({ text: tool }) }));
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }).end(JSON.stringify({ error: rawError }));
  });
  const bearer = { ...config(url), CP_PROVIDER_AUTH: 'bearer-env', CP_PROVIDER_AUTH_ENV: 'CP_TEST_BEARER', CP_TEST_BEARER: token };
  const rejected = await cli(modelArgs(modelText, prompt), { ...bearer, CP_PROVIDER_URL: `${url}/${rawError}` }).catch((error) => error);
  expect(rejected).toMatchObject({ code: 1, stderr: '{"error":"invalid_config"}\n' });
  expect(await status(db.pool)).toEqual([]);
  const successful = await cli(modelArgs('model-text-length-v1', prompt), bearer);
  const failure = await cli(modelArgs(modelText, prompt), bearer);
  const failed = JSON.parse(failure.stdout);
  expect(failed.outcome).toBe('failed');
  expect(JSON.parse((await cli(['resume', failed.id], bearer)).stdout)).toBeNull();
  expect(await status(db.pool, failed.id)).toMatchObject({ state: 'failed', result: null, reason: 'effect_outcome_unknown',
    attempts: [{ generation: 1, outcome: 'dead_letter' }], spans: [{ step: 'provider', outcome: 'unknown', usage: {} }] });
  expect(seen).toEqual(Array.from({ length: 2 }, () => ({ auth: `Bearer ${token}`, method: 'POST' })));
  const stored = (await db.pool.query('SELECT * FROM run_spans')).rows;
  expect(stored).toHaveLength(3);
  const diagnostic = JSON.stringify(stored) + rejected.stderr + successful.stderr + failure.stderr;
  for (const forbidden of [url, new URL(url).host, prompt, tool, token, rawError]) expect(diagnostic).not.toContain(forbidden);
});

test('queued model requires matching config before spending an attempt; two resumes send one POST', async () => {
  let posts = 0;
  const url = await fixture((_req, res) => { posts++; json(res, openaiText('done')); });
  const selection = modelSelection('openai-compatible', config(url));
  const id = await enqueueModel(db.pool, modelText, selection, { message: 'selection' });
  const cancelled = await enqueueModel(db.pool, modelText, selection, { message: 'cancel' });
  for (const env of [{}, { ...config(url), CP_MODEL: 'wrong' }]) {
    expect(JSON.parse((await cli(['resume', id], env)).stdout)).toBeNull();
    expect(await status(db.pool, id)).toMatchObject({ state: 'queued', generation: 0, attempts: [], spans: [] });
  }
  expect(posts).toBe(0);
  expect(JSON.parse((await cli(['cancel', cancelled])).stdout)).toEqual({ id: cancelled, cancelled: true });
  const outcomes = await Promise.all([cli(['resume', id], config(`${url}/`)), cli(['resume', id], config(url))]);
  expect(outcomes.map(({ stdout }) => JSON.parse(stdout))).toEqual(expect.arrayContaining([null, { id, outcome: 'succeeded' }]));
  expect(await status(db.pool, id)).toMatchObject({ state: 'succeeded', generation: 1 });
  expect(await status(db.pool, cancelled)).toMatchObject({ state: 'cancelled', generation: 0 });
  expect(posts).toBe(1);
});

test('a model request timeout stops after one POST even with matching resume config', async () => {
  const methods: (string | undefined)[] = [];
  const url = await fixture((req) => { methods.push(req.method); });
  const selection = modelSelection('openai-compatible', config(url));
  const id = await enqueueModel(db.pool, modelText, selection, { message: 'timeout' });
  expect(await work(db.pool, undefined, { id, models: [selection], leaseMs: 1500 })).toEqual({ id, outcome: 'failed' });
  expect(await work(db.pool, undefined, { id, models: [selection] })).toBeNull();
  expect(await status(db.pool, id)).toMatchObject({ reason: 'effect_outcome_unknown', attempts: [{ outcome: 'dead_letter' }],
    spans: [{ step: 'provider', outcome: 'unknown', usage: {} }] });
  expect(methods).toEqual(['POST']);
});

test.each([
  { barrier: 'claimed', sends: 0, outcome: 'succeeded' },
  { barrier: 'potentially_dispatched', sends: 0, outcome: 'failed' },
  { barrier: 'in_flight', sends: 1, outcome: 'failed' },
  { barrier: 'before_checkpoint', sends: 1, outcome: 'failed' },
  { barrier: 'checkpointed', sends: 1, outcome: 'succeeded' },
])('SIGKILL at model $barrier barrier is durable', async ({ barrier, sends, outcome }) => {
  const methods: (string | undefined)[] = [];
  const wire = Promise.withResolvers<string>();
  const url = await fixture((req, res) => {
    methods.push(req.method);
    if (barrier === 'in_flight') wire.resolve(barrier);
    else json(res, openaiText('checkpoint text'));
  });
  const id = await enqueueModel(db.pool, modelText, modelSelection('openai-compatible', config(url)), { message: 'crash' });
  const subprocess = fork(workerPath, [id, barrier, 'openai-compatible'], {
    env: childEnv(config(url)), stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(subprocess, 'exit');
  try {
    const controller = new AbortController();
    const message = once(subprocess, 'message', { signal: controller.signal }).then(([value]) => value);
    const timer = setTimeout(() => controller.abort(), 3500);
    try { expect(await Promise.race([message, wire.promise])).toBe(barrier); } finally { clearTimeout(timer); controller.abort(); }
    expect(methods).toEqual(Array.from({ length: sends }, () => 'POST'));
    if (barrier !== 'claimed') expect(JSON.parse((await cli(['cancel', id])).stdout)).toEqual({ id, cancelled: false });
  } finally {
    subprocess.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
  }
  if (barrier === 'in_flight') {
    // An exhausted deadline must not erase effect uncertainty or wedge the queue.
    await db.pool.query("UPDATE runs SET lease_until = clock_timestamp(), deadline_at = clock_timestamp() + interval '1 microsecond' WHERE id = $1 AND state = 'running'", [id]);
  } else {
    await db.pool.query("UPDATE runs SET lease_until = clock_timestamp() WHERE id = $1 AND state = 'running'", [id]);
  }
  const needsConfig = barrier === 'claimed';
  expect(JSON.parse((await cli(['resume', id], needsConfig ? config(url) : {})).stdout)).toEqual({ id, outcome });
  expect(methods).toEqual(Array.from({ length: needsConfig ? 1 : sends }, () => 'POST'));
  expect(await status(db.pool, id)).toMatchObject({ state: outcome === 'failed' ? 'failed' : 'succeeded',
    reason: outcome === 'failed' ? 'effect_outcome_unknown' : null,
    result: outcome === 'failed' ? null : { text: 'checkpoint text' },
    generation: needsConfig ? 2 : 1,
    spans: [{ generation: needsConfig ? 2 : 1, step: 'provider', outcome: outcome === 'failed' ? 'interrupted' : 'succeeded' }],
  });
}, 12_000);

test('a live stale model worker cannot replace the failure or its interrupted span', async () => {
  let posts = 0;
  const url = await fixture((req, res) => { if (req.method === 'POST') posts++; json(res, openaiText('stale text')); });
  const selection = modelSelection('openai-compatible', config(url));
  const id = await enqueueModel(db.pool, modelText, selection, { message: 'live stale worker' });
  const stopped = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stale = work(db.pool, undefined, { id, models: [selection], onBarrier: async (barrier) => {
    if (barrier === 'before_checkpoint') { stopped.resolve(); await release.promise; }
  } });
  try {
    await Promise.race([stopped.promise, stale.then(() => { throw new Error('worker finished before checkpoint barrier'); })]);
    await db.pool.query('UPDATE runs SET lease_until = clock_timestamp() WHERE id = $1', [id]);
    expect(await work(db.pool, undefined, { id, models: [selection] })).toEqual({ id, outcome: 'failed' });
  } finally {
    release.resolve();
    expect(await stale).toEqual({ id, outcome: 'lost_lease' });
  }
  expect(posts).toBe(1);
  expect(await status(db.pool, id)).toMatchObject({ state: 'failed', generation: 1, result: null,
    attempts: [{ outcome: 'lease_expired' }], spans: [{ step: 'provider', outcome: 'interrupted', usage: {} }] });
});
