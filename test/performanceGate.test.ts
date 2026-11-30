import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PERFORMANCE_BUDGETS,
  evaluatePerformanceBudgets,
  type PerformanceMeasurements,
} from '../src/core/performanceGate';

describe('evaluatePerformanceBudgets', () => {
  it('passes measured index, search, idle, and process ceilings', () => {
    const measurements: PerformanceMeasurements = {
      initialIndexMs: 700,
      incrementalRefreshMs: 90,
      searchMs: 40,
      cliColdHelpMs: null,
      mcpColdInitializeMs: null,
      idleMemoryMiB: null,
      backgroundProcesses: 0,
      idleNetworkRequests: 0,
    };

    expect(evaluatePerformanceBudgets(measurements, DEFAULT_PERFORMANCE_BUDGETS).ok).toBe(true);
  });

  it('fails a hard ceiling breach', () => {
    const measurements: PerformanceMeasurements = {
      initialIndexMs: 751,
      incrementalRefreshMs: 100,
      searchMs: 50,
      cliColdHelpMs: null,
      mcpColdInitializeMs: null,
      idleMemoryMiB: null,
      backgroundProcesses: 0,
      idleNetworkRequests: 0,
    };

    const report = evaluatePerformanceBudgets(measurements);
    expect(report.failures).toContainEqual({
      metric: 'initialIndexMs',
      current: 751,
      budget: 750,
    });
  });

  it('allows future CLI, MCP, and idle-memory measurements to be unmeasured', () => {
    const measurements: PerformanceMeasurements = {
      initialIndexMs: 100,
      incrementalRefreshMs: 20,
      searchMs: 10,
      cliColdHelpMs: null,
      mcpColdInitializeMs: null,
      idleMemoryMiB: null,
      backgroundProcesses: 0,
      idleNetworkRequests: 0,
    };

    expect(evaluatePerformanceBudgets(measurements).ok).toBe(true);
  });
});
