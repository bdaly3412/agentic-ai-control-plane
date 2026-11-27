import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { disposableDatabase, withDisposableSchema } from './database.js';
import { grade, graderVersion, loadMatrix, startChatFixture } from './fixture.js';
import { costSummary, summarize } from './report.js';
import type { CaseSample } from './report.js';

const exec = promisify(execFile);
const controlPlane = fileURLToPath(new URL('../cli.js', import.meta.url));
const modelTask = 'model-text-v1';
const runVersion = '1.0.0';
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

async function cp(args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<unknown> {
  try {
    const { stdout } = await exec(process.execPath, [controlPlane, ...args], { env, signal, timeout: 40_000,
      killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  } catch {
    // Do not print subprocess stderr, commands, or configuration; they may contain connection material.
    throw new Error(signal.aborted ? 'evaluation interrupted' : `control-plane ${args[0]} failed, timed out, or did not return JSON`);
  }
}

function readStatus(status: unknown, id: string) {
  if (!object(status) || status.id !== id || (status.state !== 'succeeded' && status.state !== 'failed') ||
      !Array.isArray(status.attempts) || !status.attempts.every(object) || !Array.isArray(status.spans) || !status.spans.every(object)) {
    throw new Error('control-plane status did not return the terminal model-run contract');
  }
  const result = object(status.result) && typeof status.result.text === 'string' ? status.result.text : null;
  if (status.state === 'succeeded' && result === null) throw new Error('successful model run did not return text');
  const execution: CaseSample['execution'] = status.state;
  return { execution, text: result, reason: status.reason ?? null, disposition: status.disposition ?? null,
    attempts: status.attempts.map(({ generation, outcome }) => ({ generation, outcome })),
    providerSpans: status.spans.filter(span => span.step === 'provider').map(({ version, generation, outcome, latencyMs, usage }) =>
      ({ version, generation, outcome, latencyMs, usage })) };
}

async function main(signal: AbortSignal) {
  if (process.argv.length > 2) throw new Error('usage: node dist/evaluation/cli.js (requires CP_TEST_DATABASE_URL)');
  const database = disposableDatabase(process.env.CP_TEST_DATABASE_URL);
  const matrix = await loadMatrix();
  const fixture = await startChatFixture(matrix);
  try {
    return await withDisposableSchema(database, async schema => {
      const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(systemroot|windir|path|temp|tmp)$/i.test(name)));
      const env = { ...baseEnv, DATABASE_URL: database, CP_SCHEMA: schema, CP_MODEL: matrix.model,
        CP_PROVIDER_URL: fixture.origin, CP_PROVIDER_AUTH: 'none' };
      const migration = await cp(['migrate'], env, signal);
      if (!object(migration) || migration.ready !== true) throw new Error('disposable schema migration did not report readiness');
      const issues: string[] = [];
      const samples: (CaseSample & ReturnType<typeof readStatus> & {
        task: string; provider: string; runId: string; outcome: string;
        expectedExecution: CaseSample['execution']; expectedGrade: CaseSample['grade']; rejectedRequests: number;
      })[] = [];
      const runIds = new Set<string>();
      for (let replicate = 1; replicate <= matrix.replicates; replicate++) {
        for (const task of matrix.tasks) {
          const id = `v1/${task.id}/r${replicate}`;
          const observed = fixture.begin(id, task);
          const started = performance.now();
          const run = await cp(['run', modelTask, '--provider', task.provider, '--message', task.prompt], env, signal);
          if (!object(run) || typeof run.id !== 'string' || !/^[0-9a-f-]{36}$/.test(run.id) || runIds.has(run.id) || typeof run.outcome !== 'string') {
            throw new Error('control-plane run did not return a distinct run ID and outcome');
          }
          runIds.add(run.id);
          const status = readStatus(await cp(['status', run.id], env, signal), run.id);
          const latencyMs = performance.now() - started;
          fixture.end();
          const expectedExecution = task.reply.kind === 'text' ? 'succeeded' : 'failed';
          const execution = status.execution;
          const failurePoint = execution === 'failed' ? (task.reply.kind === 'text' || observed.calls.length === 0
            ? 'unexpected_execution_failure' : task.reply.kind) : null;
          const actualGrade = execution === 'succeeded' && status.text !== null ? grade(task, status.text) : 'not_graded';
          const expectedGrade = task.reply.kind === 'text' ? grade(task, task.reply.text) : 'not_graded';
          const coverageComplete = observed.calls.length > 0 && observed.calls.length === status.providerSpans.length && observed.rejected === 0;
          if (!coverageComplete || observed.calls.length !== 1 || status.attempts.length !== 1 || execution !== expectedExecution ||
              run.outcome !== execution || actualGrade !== expectedGrade) issues.push(`${id}: scripted outcome or request accounting mismatch`);
          if (execution === 'succeeded') {
            const usage = status.providerSpans[0]?.usage;
            const call = observed.calls[0];
            if (!object(usage) || !call || usage.inputTokens !== call.inputTokens || usage.outputTokens !== call.outputTokens ||
                (task.provider === 'openai-compatible' && usage.totalTokens !== matrix.tokens.input + matrix.tokens.text)) {
              issues.push(`${id}: provider span usage did not match the scripted response`);
            }
          }
          const sample: CaseSample = { id, replicate, execution, grade: actualGrade, latencyMs, failurePoint, coverageComplete, calls: observed.calls };
          samples.push({ ...sample, task: task.id, provider: task.provider, runId: run.id, outcome: run.outcome,
            expectedExecution, expectedGrade, rejectedRequests: observed.rejected, ...status });
        }
      }
      const unassignedRequests = fixture.unassignedRequests();
      if (unassignedRequests) issues.push('fixture received requests outside an active case');
      const summary = summarize(samples);
      return {
        runId: randomUUID(), runVersion, fixtureVersion: matrix.fixtureVersion, graderVersion, configVersion: matrix.configVersion,
        modelTask, mode: 'scripted-local-http-not-measured-inference-or-spend', migration: migration.migration,
        config: { model: matrix.model, tasks: matrix.tasks.length, replicates: matrix.replicates, rates: matrix.rates, tokens: matrix.tokens },
        summary, cost: { unit: 'synthetic_microunits', ...costSummary(unassignedRequests
          ? samples.map(sample => ({ ...sample, coverageComplete: false })) : samples, matrix.rates) },
        recovery: { method: 'matrix uses terminal provider-failure controls only; no process kills or resume attempts',
          crashSuite: 'separate methodology: npm run test:crash', byFailurePoint: Object.entries(summary.failuresByPoint).map(([point, failures]) => ({
            point, failures, deadLetters: samples.filter(s => s.failurePoint === point && s.disposition === 'dead_letter').length,
            resumeAttempts: 0, recovered: null,
          })) },
        unassignedRequests, issues, samples,
      };
    });
  } finally {
    await fixture.close();
  }
}

const stop = new AbortController();
const interrupt = () => stop.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
try {
  const report = await main(stop.signal);
  console.log(JSON.stringify(report, null, 2));
  if (report.issues.length > 0) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'evaluation failed');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
