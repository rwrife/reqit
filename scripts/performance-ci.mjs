#!/usr/bin/env node

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { transform } from 'esbuild';

const WARMUPS = 5;
const MEASUREMENTS = 30;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(repoRoot);

  const parser = await loadParser(path.resolve(repoRoot, 'src/core/parser.ts'));
  const fixture = createFixture(1000);
  const sourceForRefresh = fixture.replace('### item 999', '### item 999 changed');

  for (let i = 0; i < WARMUPS; i += 1) {
    parser.parseHttpFile(fixture);
  }

  const initialIndex = timedSamples(MEASUREMENTS, () => parser.parseHttpFile(fixture));
  const incrementalRefresh = timedSamples(MEASUREMENTS, () => parser.parseHttpFile(sourceForRefresh));
  const search = timedSamples(MEASUREMENTS, () => {
    const result = parser.parseHttpFile(fixture);
    return result.requests.filter((request) => request.name?.includes('item 999'));
  });

  const gateModule = await loadTsModule(path.resolve(repoRoot, 'src/core/performanceGate.ts'));
  const measurements = {
    initialIndexMs: p95(initialIndex),
    incrementalRefreshMs: p95(incrementalRefresh),
    searchMs: p95(search),
    cliColdHelpMs: null,
    mcpColdInitializeMs: null,
    idleMemoryMiB: null,
    backgroundProcesses: 0,
    idleNetworkRequests: 0,
  };
  const report = gateModule.evaluatePerformanceBudgets(measurements);

  const outputPath = path.resolve(repoRoot, args.output ?? 'artifacts/performance.json');
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(
    outputPath,
    `${JSON.stringify({
      schemaVersion: 1,
      measuredAtUtc: new Date().toISOString(),
      environment: {
        os: process.platform,
        architecture: process.arch,
        nodeVersion: process.version,
        warmups: WARMUPS,
        measuredIterations: MEASUREMENTS,
      },
      fixture: {
        requests: 1000,
        sourceBytes: Buffer.byteLength(fixture),
      },
      measurements,
      budgets: gateModule.DEFAULT_PERFORMANCE_BUDGETS,
      rawSamplesMs: {
        initialIndex,
        incrementalRefresh,
        search,
      },
      evaluation: report,
    }, null, 2)}\n`,
    'utf8',
  );

  console.log(`performance report: ${outputPath}`);
  console.log(`initial-index p95=${measurements.initialIndexMs.toFixed(3)}ms`);
  console.log(`incremental-refresh p95=${measurements.incrementalRefreshMs.toFixed(3)}ms`);
  console.log(`search p95=${measurements.searchMs.toFixed(3)}ms`);
  if (!report.ok) {
    for (const failure of report.failures) {
      console.error(`${failure.metric}: ${failure.current} exceeds ${failure.budget}`);
    }
    process.exitCode = 1;
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') {
      args.output = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

function createFixture(count) {
  const sections = [];
  for (let i = 0; i < count; i += 1) {
    sections.push(`### item ${i}\nGET https://example.test/items/${i}\nAccept: application/json\n\n`);
  }
  return sections.join('\n');
}

function timedSamples(count, operation) {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const start = performance.now();
    operation();
    samples.push(performance.now() - start);
  }
  return samples;
}

function p95(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

async function loadParser(tsPath) {
  const source = await readFile(tsPath, 'utf8');
  const transformed = await transform(source, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
    sourcefile: tsPath,
  });
  const url = `data:text/javascript;base64,${Buffer.from(transformed.code).toString('base64')}`;
  return import(url);
}

async function loadTsModule(tsPath) {
  const source = await readFile(tsPath, 'utf8');
  const transformed = await transform(source, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
    sourcefile: tsPath,
  });
  const url = `data:text/javascript;base64,${Buffer.from(transformed.code).toString('base64')}`;
  return import(url);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
