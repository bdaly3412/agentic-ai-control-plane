import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import type { Rates, WireCall } from './report.js';

export const graderVersion = '1.0.0';
const paths = { 'openai-compatible': '/v1/chat/completions', ollama: '/api/chat' };
type Failure = 'http_503' | 'invalid_json';
type Task = {
  id: string;
  provider: keyof typeof paths;
  prompt: string;
  answer: { kind: 'text'; value: string } | { kind: 'object'; value: Record<string, unknown> };
  reply: { kind: 'text'; text: string } | { kind: Failure };
};
type Matrix = {
  fixtureVersion: string;
  configVersion: string;
  model: string;
  replicates: number;
  rates: Rates;
  tokens: Record<'input' | 'text' | Failure, number>;
  tasks: Task[];
};

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 512;
const units = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const version = (value: unknown) => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);

export async function loadMatrix(): Promise<Matrix> {
  const data: unknown = JSON.parse(await readFile(new URL('../../evals/v1/matrix.json', import.meta.url), 'utf8'));
  if (!object(data) || !version(data.fixtureVersion) || !version(data.configVersion) || !text(data.model) ||
      data.replicates !== 3 || !object(data.rates) || !['inputToken', 'outputToken', 'localFeePerCall'].every(key => units((data.rates as Record<string, unknown>)[key])) ||
      !object(data.tokens) || !['input', 'text', 'http_503', 'invalid_json'].every(key => units((data.tokens as Record<string, unknown>)[key])) ||
      !Array.isArray(data.tasks) || data.tasks.length !== 12) throw new Error('invalid v1 matrix config');
  const ids = new Set<string>(), prompts = new Set<string>();
  for (const task of data.tasks as unknown[]) {
    if (!object(task) || typeof task.id !== 'string' || !/^[a-z0-9-]+$/.test(task.id) || !text(task.prompt) ||
        (task.provider !== 'openai-compatible' && task.provider !== 'ollama') || ids.has(task.id) || prompts.has(task.prompt) ||
        !object(task.answer) || !((task.answer.kind === 'text' && text(task.answer.value)) || (task.answer.kind === 'object' && object(task.answer.value))) ||
        !object(task.reply) || !((task.reply.kind === 'text' && text(task.reply.text)) || task.reply.kind === 'http_503' || task.reply.kind === 'invalid_json')) {
      throw new Error('invalid or duplicate v1 matrix task');
    }
    ids.add(task.id);
    prompts.add(task.prompt);
  }
  return data as Matrix;
}

export function grade({ answer }: Task, result: string): 'pass' | 'fail' {
  if (answer.kind === 'text') return result.trim() === answer.value ? 'pass' : 'fail';
  try {
    return isDeepStrictEqual(JSON.parse(result), answer.value) ? 'pass' : 'fail';
  } catch {
    return 'fail';
  }
}

type Observation = { calls: WireCall[]; rejected: number };
export async function startChatFixture(matrix: Matrix) {
  let active: { id: string; task: Task; observed: Observation } | undefined;
  let unassigned = 0;
  const server = createServer(async (req, res) => {
    const current = active;
    const reject = () => {
      if (current) current.observed.rejected++;
      else unassigned++;
      res.writeHead(400).end();
    };
    if (!current || req.method !== 'POST' || req.url !== paths[current.task.provider] || req.headers.authorization !== undefined) {
      reject();
      return;
    }
    let raw = '';
    try {
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) throw new Error('fixture request exceeded limit');
      }
      const body: unknown = JSON.parse(raw);
      if (!isDeepStrictEqual(body, { model: matrix.model, stream: false, messages: [{ role: 'user', content: current.task.prompt }] })) {
        reject();
        return;
      }
    } catch {
      reject();
      return;
    }
    const { calls } = current.observed;
    const { reply, provider } = current.task;
    const inputTokens = matrix.tokens.input, outputTokens = matrix.tokens[reply.kind];
    calls.push({ id: `${current.id}/http-${calls.length + 1}`, inputTokens, outputTokens });
    res.writeHead(reply.kind === 'http_503' ? 503 : 200, { 'content-type': 'application/json' });
    if (reply.kind !== 'text') {
      res.end(reply.kind === 'http_503' ? '{"error":"scripted unavailable"}' : '{');
      return;
    }
    const message = { role: 'assistant', content: reply.text };
    res.end(JSON.stringify(provider === 'openai-compatible' ? {
      choices: [{ message, finish_reason: 'stop' }],
      usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    } : { message, done: true, done_reason: 'stop', prompt_eval_count: inputTokens, eval_count: outputTokens }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing fixture port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    begin(id: string, task: Task) {
      const observed: Observation = { calls: [], rejected: 0 };
      active = { id, task, observed };
      return observed;
    },
    end() { active = undefined; },
    unassignedRequests: () => unassigned,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
