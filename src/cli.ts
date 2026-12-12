#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { cancel, enqueue, enqueueModel, enqueueS3, migrate, openDb, readiness, status } from './db.js';
import { createProvider, ProviderError } from './providers/index.js';
import { modelKinds, modelLength, modelSelection, modelText } from './model.js';
import type { ModelSelection } from './model.js';
import { startFixture } from './fixture.js';
import { fixtureUrl, provider, task, uuidPattern } from './task.js';
import { work } from './worker.js';
import { s3Provider, s3Target, s3Task } from './s3.js';

const usage = `cp run ${task} --provider ${provider} [--message <text>]
cp run ${s3Task} --provider ${s3Provider} [--message <text>]   (needs CP_S3_URL, CP_S3_ACCESS_KEY, CP_S3_SECRET_KEY)
cp run <${modelText}|${modelLength}> --provider <openai-compatible|ollama> --message <text>
cp status [id] | cp resume [id] | cp cancel <id>
cp readiness | cp migrate | cp fixture
cp probe <openai-compatible|ollama> --model <installed-model> [--port <loopback-port>]`;
class UsageError extends Error {}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if ((!command || command === '--help' || command === '-h') && !args.length) {
    console.log(usage);
    return;
  }
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: command === 'run' ? { provider: { type: 'string' }, message: { type: 'string' } }
      : command === 'probe' ? { model: { type: 'string' }, port: { type: 'string' } } : {},
  });
  const [argument] = positionals;
  const modelTask = argument === modelText || argument === modelLength ? argument : undefined;
  const modelKind = modelKinds.find((kind) => kind === values.provider);
  switch (command) {
    case 'probe': {
      if (positionals.length !== 1 || (argument !== 'openai-compatible' && argument !== 'ollama') || typeof values.model !== 'string') throw new UsageError();
      const port = values.port;
      if (port !== undefined && (typeof port !== 'string' || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) throw new UsageError();
      const result = await createProvider({ kind: argument, model: values.model, auth: { kind: 'none' }, timeoutMs: 120_000,
        ...(port !== undefined ? { baseUrl: `http://127.0.0.1:${port}` } : {}) })
        .chat({ messages: [{ role: 'user', content: 'Reply with a brief greeting.' }] });
      console.log(JSON.stringify({ provider: argument, finishReason: result.finishReason, usage: result.usage }));
      return;
    }
    case 'run':
      if (positionals.length !== 1 || !(argument === task && values.provider === provider) &&
        !(argument === s3Task && values.provider === s3Provider) &&
        !(modelTask && modelKind && typeof values.message === 'string')) throw new UsageError();
      break;
    case 'status': case 'resume': case 'cancel':
      if (positionals.length > 1 || (command === 'cancel' && !argument) || (argument && !uuidPattern.test(argument))) throw new UsageError();
      break;
    case 'readiness': case 'migrate': case 'fixture':
      if (positionals.length) throw new UsageError();
      break;
    default:
      throw new UsageError();
  }
  if (command === 'fixture') {
    const fake = await startFixture();
    console.log(fake.url);
    return;
  }
  const pool = openDb(process.env.DATABASE_URL, process.env.CP_SCHEMA);
  try {
    let result;
    switch (command) {
      case 'run': {
        const selection = modelTask && modelKind ? modelSelection(modelKind) : undefined;
        const s3 = argument === s3Task ? s3Target() : undefined;
        if (argument === s3Task && !s3) throw new UsageError();
        const url = selection || s3 ? undefined : fixtureUrl(process.env.CP_FAKE_URL);
        const payload = { message: typeof values.message === 'string' ? values.message : 'hello' };
        const id = modelTask && selection ? await enqueueModel(pool, modelTask, selection, payload)
          : s3 ? await enqueueS3(pool, s3.url, payload) : await enqueue(pool, url!, payload);
        try {
          result = await work(pool, url, { id, models: selection ? [selection] : [], ...(s3 ? { s3 } : {}) }) ?? { id, outcome: 'not_claimed' };
        } catch {
          console.error(JSON.stringify({ error: 'run_interrupted', id }));
          process.exitCode = 1;
          return;
        }
        break;
      }
      case 'resume': {
        const models: ModelSelection[] = [];
        for (const kind of modelKinds) {
          try { models.push(modelSelection(kind)); }
          catch (error) { if (!(error instanceof ProviderError)) throw error; }
        }
        const s3 = s3Target();
        result = await work(pool, process.env.CP_FAKE_URL, { id: argument, models, ...(s3 ? { s3 } : {}) });
        break;
      }
      case 'status': result = await status(pool, argument); break;
      case 'cancel': result = { id: argument, cancelled: await cancel(pool, argument!) }; break;
      case 'migrate': await migrate(pool); result = await readiness(pool); break;
      case 'readiness': result = await readiness(pool); break;
    }
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const command = process.argv[2];
  if (error instanceof UsageError) console.error(usage);
  else if (error instanceof ProviderError) console.error(JSON.stringify({ error: error.code, status: error.status }));
  else console.error(JSON.stringify({ error: command === 'readiness' ? 'database_not_ready' : 'command_failed' }));
  process.exitCode = 1;
});
