#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { cancel, enqueue, migrate, openDb, readiness, status } from './db.js';
import { startFixture } from './fixture.js';
import { fixtureUrl, provider, task, uuidPattern } from './task.js';
import { work } from './worker.js';

const usage = `cp run ${task} --provider ${provider} [--message <text>]
cp status [id] | cp resume [id] | cp cancel <id>
cp readiness | cp migrate | cp fixture`;
class UsageError extends Error {}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if ((!command || command === '--help' || command === '-h') && !args.length) {
    console.log(usage);
    return;
  }
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: command === 'run' ? { provider: { type: 'string' }, message: { type: 'string' } } : {},
  });
  const [argument] = positionals;
  switch (command) {
    case 'run':
      if (positionals.length !== 1 || argument !== task || values.provider !== provider) throw new UsageError();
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
        const url = fixtureUrl(process.env.CP_FAKE_URL);
        const id = await enqueue(pool, url, { message: typeof values.message === 'string' ? values.message : 'hello' });
        try {
          result = await work(pool, url, { id }) ?? { id, outcome: 'not_claimed' };
        } catch {
          console.error(JSON.stringify({ error: 'run_interrupted', id }));
          process.exitCode = 1;
          return;
        }
        break;
      }
      case 'resume': result = await work(pool, fixtureUrl(process.env.CP_FAKE_URL), { id: argument }); break;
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
  else console.error(JSON.stringify({ error: command === 'readiness' ? 'database_not_ready' : 'command_failed' }));
  process.exitCode = 1;
});
