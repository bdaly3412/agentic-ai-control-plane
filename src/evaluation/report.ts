export type Rates = { inputToken: number; outputToken: number; localFeePerCall: number };
export type WireCall = { id: string; inputTokens?: number; outputTokens?: number };
export type CaseSample = {
  id: string;
  replicate: number;
  execution: 'succeeded' | 'failed';
  grade: 'pass' | 'fail' | 'not_graded';
  latencyMs: number;
  failurePoint: string | null;
  coverageComplete: boolean;
  calls: WireCall[];
};

const units = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function costSummary(samples: CaseSample[], rates: Rates) {
  if (![rates.inputToken, rates.outputToken, rates.localFeePerCall].every(units)) throw new Error('invalid synthetic rates');
  const caseIds = new Set<string>();
  const requestIds = new Set<string>();
  let passingCases = 0, pricedCalls = 0, compute = 0, localFees = 0;
  for (const sample of samples) {
    if (caseIds.has(sample.id)) throw new Error('duplicate case ID');
    caseIds.add(sample.id);
    if (sample.execution === 'succeeded' && sample.grade === 'pass') passingCases++;
    for (const { id, inputTokens, outputTokens } of sample.calls) {
      if (requestIds.has(id)) throw new Error('duplicate request ID');
      requestIds.add(id);
      if (!units(inputTokens) || !units(outputTokens)) continue;
      pricedCalls++;
      compute += inputTokens * rates.inputToken + outputTokens * rates.outputToken;
      localFees += rates.localFeePerCall;
    }
  }
  const total = compute + localFees;
  if (!units(total)) throw new Error('synthetic cost exceeds safe integer range');
  const coverageComplete = samples.length > 0 && samples.every(sample => sample.coverageComplete) && pricedCalls === requestIds.size;
  return {
    calls: requestIds.size, pricedCalls, coverageComplete, passingCases,
    compute: coverageComplete ? compute : null, localFees: coverageComplete ? localFees : null, total: coverageComplete ? total : null,
    costPerPass: coverageComplete && passingCases > 0 ? total / passingCases : null,
    costPerPassUnavailable: !coverageComplete ? 'incomplete_coverage' : passingCases === 0 ? 'no_passes' : null,
  };
}

function counts(samples: CaseSample[]) {
  const execution = { succeeded: 0, failed: 0 };
  const grading = { pass: 0, fail: 0, not_graded: 0 };
  for (const sample of samples) {
    execution[sample.execution]++;
    grading[sample.grade]++;
  }
  const sorted = samples.map(sample => sample.latencyMs).sort((a, b) => a - b);
  return { samples: samples.length, execution, grading,
    latencyMs: { samples: sorted.length, p50: sorted[Math.ceil(0.50 * sorted.length) - 1] ?? null,
      p95: sorted[Math.ceil(0.95 * sorted.length) - 1] ?? null } };
}

export function summarize(samples: CaseSample[]) {
  const groups = new Map<number, CaseSample[]>();
  const failures = new Map<string, number>();
  for (const sample of samples) {
    const group = groups.get(sample.replicate) ?? [];
    group.push(sample);
    groups.set(sample.replicate, group);
    if (sample.failurePoint) failures.set(sample.failurePoint, (failures.get(sample.failurePoint) ?? 0) + 1);
  }
  const byReplicate = [...groups].sort(([a], [b]) => a - b).map(([replicate, group]) => ({ replicate, ...counts(group) }));
  const passRates = byReplicate.map(r => r.grading.pass / r.samples);
  const min = Math.min(...passRates), max = Math.max(...passRates);
  return { ...counts(samples), byReplicate, passRateSpread: passRates.length ? { min, max, range: max - min } : null,
    failuresByPoint: Object.fromEntries(failures) };
}
