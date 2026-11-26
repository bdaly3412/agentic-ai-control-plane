import { expect, test } from 'vitest';
import { grade, loadMatrix, startChatFixture } from '../../src/evaluation/fixture.js';

test('validates a 12-task matrix with distinct exact prompts and designed control outcomes', async () => {
  const matrix = await loadMatrix();
  expect(matrix.tasks).toHaveLength(12);
  expect(matrix.replicates).toBe(3);
  expect(new Set(matrix.tasks.map(task => task.prompt)).size).toBe(12);
  expect(matrix.tasks.filter(task => task.reply.kind !== 'text')).toHaveLength(2);
  expect(matrix.tasks.filter(task => task.reply.kind === 'text' && grade(task, task.reply.text) === 'fail')).toHaveLength(2);
  const json = matrix.tasks.find(task => task.answer.kind === 'object')!;
  expect(grade(json, 'not JSON')).toBe('fail');
  expect(grade(json, '```json\n{}\n```')).toBe('fail');
  expect(grade(json, JSON.stringify({ ...json.answer.value as object, extra: 1 }))).toBe('fail');
});

test('wire replies only to the current case exact prompt and counts distinct accepted requests', async () => {
  const matrix = await loadMatrix();
  const task = matrix.tasks.find(task => task.provider === 'openai-compatible' && task.reply.kind === 'text')!;
  const fixture = await startChatFixture(matrix);
  try {
    const observed = fixture.begin(`${task.id}/r1`, task);
    const send = (content: string) => fetch(`${fixture.origin}/v1/chat/completions`, {
      method: 'POST', body: JSON.stringify({ model: matrix.model, stream: false, messages: [{ role: 'user', content }] }),
    });
    expect((await send(`${task.prompt} `)).status).toBe(400);
    expect(observed.rejected).toBe(1);
    expect(observed.calls).toHaveLength(0);
    for (let i = 0; i < 2; i++) expect((await send(task.prompt)).status).toBe(200);
    expect(observed.calls.map(call => call.id)).toEqual([`${task.id}/r1/http-1`, `${task.id}/r1/http-2`]);
  } finally {
    await fixture.close();
  }
});
