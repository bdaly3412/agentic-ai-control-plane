import { expect, test } from 'vitest';
import { costSummary, summarize } from '../../src/evaluation/report.js';
import type { CaseSample } from '../../src/evaluation/report.js';

const rates = { inputToken: 2, outputToken: 3, localFeePerCall: 5 };
const call = { id: 'request-1', inputTokens: 10, outputTokens: 5 };
const pass: CaseSample = { id: 'one/r1', replicate: 1, execution: 'succeeded', grade: 'pass', latencyMs: 10,
  failurePoint: null, coverageComplete: true, calls: [call] };

test('charges every observed request, including a failed call and a retry, once per case pass', () => {
  const failed: CaseSample = { ...pass, id: 'two/r1', execution: 'failed', grade: 'not_graded',
    calls: [{ id: 'request-2', inputTokens: 5, outputTokens: 0 }] };
  const retry = { ...pass, calls: [call, { id: 'request-3', inputTokens: 8, outputTokens: 4 }] };
  expect(costSummary([retry, failed], rates)).toMatchObject({
    calls: 3, pricedCalls: 3, passingCases: 1, compute: 73, localFees: 15, total: 88,
    costPerPass: 88, costPerPassUnavailable: null,
  });
});

test('missing coverage, even on a failed case, makes combined costs and cost per pass unavailable', () => {
  const failed: CaseSample = { ...pass, id: 'two/r1', execution: 'failed', grade: 'not_graded',
    calls: [{ id: 'request-2', inputTokens: 5 }], coverageComplete: false };
  expect(costSummary([pass, failed], rates)).toMatchObject({ total: null, costPerPass: null,
    costPerPassUnavailable: 'incomplete_coverage', calls: 2, pricedCalls: 1 });
  expect(costSummary([{ ...pass, coverageComplete: false, calls: [] }], rates).costPerPassUnavailable).toBe('incomplete_coverage');
});

test('a fully accounted run with no passes still reports total synthetic cost', () => {
  expect(costSummary([{ ...pass, grade: 'fail' }], rates)).toMatchObject({ total: 40, costPerPass: null, costPerPassUnavailable: 'no_passes' });
});

test('rejects duplicate case or request identities instead of double-counting', () => {
  expect(() => costSummary([pass, pass], rates)).toThrow(/duplicate case/);
  expect(() => costSummary([pass, { ...pass, id: 'two/r1' }], rates)).toThrow(/duplicate request/);
});

test('separates execution failures from wrong answers and uses nearest-rank latency', () => {
  const wrong: CaseSample = { ...pass, id: 'two/r1', grade: 'fail', latencyMs: 20, calls: [] };
  const failed: CaseSample = { ...pass, id: 'one/r2', replicate: 2, execution: 'failed', grade: 'not_graded',
    latencyMs: 100, failurePoint: 'http_503', calls: [] };
  expect(summarize([pass, wrong, failed])).toMatchObject({
    samples: 3, execution: { succeeded: 2, failed: 1 }, grading: { pass: 1, fail: 1, not_graded: 1 },
    latencyMs: { samples: 3, p50: 20, p95: 100 }, passRateSpread: { min: 0, max: 0.5, range: 0.5 },
    byReplicate: [{ replicate: 1, samples: 2 }, { replicate: 2, samples: 1 }],
    failuresByPoint: { http_503: 1 },
  });
  expect(summarize([])).toMatchObject({ latencyMs: { samples: 0, p50: null, p95: null }, passRateSpread: null });
});
