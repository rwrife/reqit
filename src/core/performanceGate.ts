export interface PerformanceMeasurements {
  initialIndexMs: number;
  incrementalRefreshMs: number;
  searchMs: number;
  cliColdHelpMs: number | null;
  mcpColdInitializeMs: number | null;
  idleMemoryMiB: number | null;
  backgroundProcesses: number;
  idleNetworkRequests: number;
}

export type PerformanceMetric = keyof PerformanceMeasurements;

export const DEFAULT_PERFORMANCE_BUDGETS: Readonly<Record<PerformanceMetric, number>> = {
  initialIndexMs: 750,
  incrementalRefreshMs: 100,
  searchMs: 50,
  cliColdHelpMs: 250,
  mcpColdInitializeMs: 400,
  idleMemoryMiB: 25,
  backgroundProcesses: 0,
  idleNetworkRequests: 0,
};

export interface PerformanceGateResult {
  ok: boolean;
  failures: Array<{
    metric: PerformanceMetric;
    current: number;
    budget: number;
  }>;
}

export function evaluatePerformanceBudgets(
  measurements: PerformanceMeasurements,
  budgets: Readonly<Partial<Record<PerformanceMetric, number>>> = DEFAULT_PERFORMANCE_BUDGETS,
): PerformanceGateResult {
  const effective = { ...DEFAULT_PERFORMANCE_BUDGETS, ...budgets };
  const failures: PerformanceGateResult['failures'] = [];

  for (const metric of Object.keys(effective) as PerformanceMetric[]) {
    const current = measurements[metric];
    if (current === null) continue;
    if (!Number.isFinite(current) || current < 0) {
      throw new Error(`Metric ${metric} must be a finite non-negative number`);
    }
    if (current > effective[metric]) {
      failures.push({ metric, current, budget: effective[metric] });
    }
  }

  return { ok: failures.length === 0, failures };
}
