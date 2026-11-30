#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { request } from 'undici';
import { parseEnvFile, isSecretMarker, type EnvFile } from '../core/env.js';
import { runHttpFile } from '../core/runner.js';

function usage(): string {
  return [
    'Usage: reqit run <file.http> [--env <name>] [--env-file <path>] [--json]',
    '',
    'Environment names and plain values come from --env-file (default .requests/.http-env.json).',
    'Secret values are read only from environment variables named exactly like the secret key.',
  ].join('\n');
}

function parseArgs(argv: readonly string[]): {
  file?: string;
  env: string;
  envFile: string;
  json: boolean;
  help: boolean;
} {
  let file: string | undefined;
  let env = 'default';
  let envFile = '.requests/.http-env.json';
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--json') json = true;
    else if (arg === '--env') env = argv[++i] ?? '';
    else if (arg === '--env-file') envFile = argv[++i] ?? '';
    else if (!arg.startsWith('-') && file === undefined) file = arg;
  }
  return { file, env, envFile, json, help };
}

async function loadEnv(
  envFile: string,
  envName: string,
): Promise<{ resolve: (name: string) => string | undefined; secretValues: string[]; error?: string }> {
  let source: string;
  try {
    source = await readFile(resolvePath(envFile), 'utf8');
  } catch (err) {
    return { resolve: () => undefined, secretValues: [], error: `Cannot read env file ${envFile}: ${(err as Error).message}` };
  }
  const parsed = parseEnvFile(source);
  if (!parsed.ok) return { resolve: () => undefined, secretValues: [], error: parsed.error };
  const env: EnvFile[string] | undefined = parsed.envs[envName];
  if (!env) return { resolve: () => undefined, secretValues: [], error: `Environment '${envName}' not found in ${envFile}` };

  const plain = new Map<string, string>();
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (isSecretMarker(value)) {
      const secret = process.env[name];
      if (secret !== undefined) {
        secrets.push(secret);
        plain.set(name, secret);
      }
    } else {
      plain.set(name, String(value));
    }
  }

  const missing = Object.entries(env)
    .filter(([, value]) => isSecretMarker(value))
    .map(([name]) => name)
    .filter((name) => process.env[name] === undefined);
  if (missing.length > 0) {
    return {
      resolve: (name: string) => plain.get(name),
      secretValues: secrets,
      error: `Missing CLI secret environment variable(s): ${missing.join(', ')}`,
    };
  }
  return { resolve: (name: string) => plain.get(name), secretValues: secrets };
}

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const args = parseArgs(rawArgs[0] === 'run' ? rawArgs.slice(1) : []);
  if (rawArgs[0] !== 'run' || args.help || !args.file) {
    process.stdout.write(`${usage()}\n`);
    return args.help ? 0 : 1;
  }

  let source: string;
  try {
    source = await readFile(resolvePath(args.file), 'utf8');
  } catch (err) {
    process.stderr.write(`reqit: cannot read ${args.file}: ${(err as Error).message}\n`);
    return 1;
  }

  const env = await loadEnv(args.envFile, args.env);
  if (env.error) {
    process.stderr.write(`reqit: ${env.error}\n`);
    return 1;
  }

  const output = await runHttpFile(source, {
    resolve: env.resolve,
    secretValues: env.secretValues,
    send: async (options) => {
      const response = await request(options.url, {
        method: options.method,
        headers: options.headers,
        body: options.body,
      });
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        headers[name] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
      }
      return {
        status: response.statusCode,
        headers,
        body: await response.body.text(),
      };
    },
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    for (const diagnostic of output.diagnostics) {
      process.stderr.write(`reqit: ${diagnostic.line + 1}: ${diagnostic.message}\n`);
    }
    for (const result of output.results) {
      const label = result.name ? `# ${result.name}` : `# request ${result.requestIndex + 1}`;
      if (result.ok) {
        process.stdout.write(`${label}: HTTP ${result.status} (${result.elapsedMs}ms)\n`);
        if (result.captureDiagnostics.length > 0) {
          for (const diagnostic of result.captureDiagnostics) {
            process.stderr.write(`reqit: capture: ${diagnostic}\n`);
          }
        }
        if (result.responseBody) process.stdout.write(`${result.responseBody}\n`);
      } else {
        process.stderr.write(`${label}: ${result.error}\n`);
      }
    }
  }
  return output.ok ? 0 : 1;
}

void main().then((code) => {
  process.exitCode = code;
});
