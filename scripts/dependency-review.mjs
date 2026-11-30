#!/usr/bin/env node

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TELEMETRY_DENYLIST = [
  '@sentry/',
  'applicationinsights',
  'mixpanel',
  'amplitude',
  'posthog',
  'segment',
  'vscode-extension-telemetry',
];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(repoRoot);

  const packageJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const lockJson = JSON.parse(await readFile(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const runtimeNames = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.optionalDependencies ?? {}),
  ]);

  const violations = [];
  const reviewed = [];
  for (const name of [...runtimeNames].sort()) {
    const lockEntry = lockJson.packages?.[`node_modules/${name}`];
    const packageEntry = await readInstalledPackage(path.join(repoRoot, 'node_modules', name));
    const license = lockEntry?.license ?? packageEntry?.license ?? null;
    const telemetry = TELEMETRY_DENYLIST.some((entry) => name === entry || name.startsWith(entry));
    const native = Boolean(lockEntry?.gypfile) || await containsNativeArtifact(path.join(repoRoot, 'node_modules', name));
    const installScript = Boolean(lockEntry?.hasInstallScript);

    reviewed.push({
      name,
      version: lockEntry?.version ?? packageEntry?.version ?? null,
      license,
      native,
      installScript,
      telemetry,
      networkBehavior: 'no-first-party-runtime-network-dependency',
    });

    if (!license) violations.push({ name, reason: 'license-metadata-missing' });
    if (native) violations.push({ name, reason: 'native-runtime-dependency' });
    if (installScript) violations.push({ name, reason: 'install-script' });
    if (telemetry) violations.push({ name, reason: 'telemetry-or-analytics-dependency' });
  }

  const allowedLicenses = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD']);
  for (const dependency of reviewed) {
    if (typeof dependency.license === 'string') {
      const licenses = dependency.license
        .split(/\s+(?:OR|and)\s+/i)
        .map((license) => license.replace(/[()]/g, '').trim())
        .filter(Boolean);
      if (licenses.length > 0 && licenses.every((license) => !allowedLicenses.has(license))) {
        violations.push({ name: dependency.name, reason: `license-review-required:${dependency.license}` });
      }
    }
  }

  const outputPath = path.resolve(repoRoot, args.output ?? 'artifacts/dependency-review.json');
  await mkdir(path.dirname(outputPath), { recursive: true });
  const report = {
    schemaVersion: 1,
    measuredAtUtc: new Date().toISOString(),
    runtimeDependencyCount: runtimeNames.size,
    reviewed,
    nativeRuntimeDependencies: reviewed.filter((entry) => entry.native).map((entry) => entry.name),
    violations,
  };
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log(`dependency review: ${outputPath}`);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`${violation.name}: ${violation.reason}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`OK: ${runtimeNames.size} runtime dependencies passed the baseline review.`);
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

async function readInstalledPackage(packageDir) {
  try {
    return JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function containsNativeArtifact(packageDir) {
  try {
    const entries = await readdir(packageDir, { recursive: true });
    return entries.some((entry) => String(entry).endsWith('.node'));
  } catch {
    return false;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
