import { z } from 'zod';
import { parseHttpFile, type ParsedRequest } from './parser.js';
import { toUndiciRequest, type UndiciRequestOptions } from './request.js';
import { substituteRequest } from './substitute.js';
import { buildResponseContext, evaluateAssertion } from './assertions.js';
import {
  createChainStore,
  prepareChainSend,
  recordChainExchange,
  redactSecretText,
  validateRequestNames,
  isValidChainName,
  type ChainStore,
} from './chain/index.js';

export interface HttpRunnerResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface HttpRunnerSendResult extends HttpRunnerResponse {
  request: UndiciRequestOptions;
}

export interface HttpRunResult {
  requestIndex: number;
  name?: string;
  method: UndiciRequestOptions['method'];
  ok: boolean;
  status?: number;
  elapsedMs: number;
  url: string;
  error?: string;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
  captureDiagnostics: string[];
  assertionFailures?: string[];
}

export interface RunHttpFileOptions {
  resolve: (name: string) => string | undefined;
  send: (request: UndiciRequestOptions) => Promise<HttpRunnerResponse>;
  store?: ChainStore;
  secretValues?: readonly string[];
  now?: () => number;
  random?: () => number;
}

export interface RunHttpFileOutput {
  ok: boolean;
  results: HttpRunResult[];
  diagnostics: Array<{ line: number; message: string }>;
}

const runnerNameSchema = z.array(z.string());

/** Validate and run every request in one file in declaration order. */
export async function runHttpFile(
  source: string,
  options: RunHttpFileOptions,
): Promise<RunHttpFileOutput> {
  const parsed = parseHttpFile(source);
  const diagnostics: Array<{ line: number; message: string }> = [
    ...parsed.diagnostics,
  ];
  const store = options.store ?? createChainStore();
  const names = parsed.requests
    .map((request) => request.directives['name'])
    .filter((name): name is string => name !== undefined);
  runnerNameSchema.parse(names);

  const invalid = validateRequestNames(names);
  for (const message of invalid) diagnostics.push({ line: 0, message });

  const seen = new Set<string>();
  for (const request of parsed.requests) {
    const name = request.directives['name'];
    if (name !== undefined) {
      if (!isValidChainName(name)) continue;
      if (seen.has(name)) {
        diagnostics.push({ line: request.requestLineIndex, message: `Duplicate # @name '${name}' (unique per file)` });
        continue;
      }
      seen.add(name);
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, results: [], diagnostics };
  }

  const results: HttpRunResult[] = [];
  for (let index = 0; index < parsed.requests.length; index++) {
    const request = parsed.requests[index];
    const started = Date.now();
    const chainName = request.directives['name'];
    const chained = prepareChainSend(
      { url: request.url, headers: request.headers, body: request.body },
      store,
    );
    if (chained.diagnostics.length > 0) {
      const message = chained.diagnostics.map((d) => d.message).join('; ');
      results.push({
        requestIndex: index,
        ...(chainName !== undefined ? { name: chainName } : {}),
        method: request.method,
        ok: false,
        elapsedMs: Date.now() - started,
        url: request.url,
        error: `Unresolved chain reference: ${message}`,
        captureDiagnostics: [],
      });
      return { ok: false, results, diagnostics };
    }

    const substituted = substituteRequest(
      { url: chained.url, headers: chained.headers, body: chained.body },
      { resolve: options.resolve, ...(options.now ? { now: options.now } : {}), ...(options.random ? { random: options.random } : {}) },
    );
    if (substituted.diagnostics.length > 0) {
      results.push({
        requestIndex: index,
        ...(chainName !== undefined ? { name: chainName } : {}),
        method: request.method,
        ok: false,
        elapsedMs: Date.now() - started,
        url: substituted.url,
        error: substituted.diagnostics.map((d) => d.message).join('; '),
        captureDiagnostics: [],
      });
      return { ok: false, results, diagnostics };
    }

    const requestForSend: ParsedRequest = {
      ...request,
      url: substituted.url,
      headers: substituted.headers,
      body: substituted.body,
    };
    let undiciRequest: UndiciRequestOptions;
    try {
      undiciRequest = toUndiciRequest(requestForSend);
    } catch (err) {
      results.push({
        requestIndex: index,
        ...(chainName !== undefined ? { name: chainName } : {}),
        method: request.method,
        ok: false,
        elapsedMs: Date.now() - started,
        url: requestForSend.url,
        error: `Invalid request: ${(err as Error).message ?? String(err)}`,
        captureDiagnostics: [],
      });
      return { ok: false, results, diagnostics };
    }

    const redactionSecrets = [
      ...chained.resolvedSecrets,
      ...(options.secretValues ?? []),
    ];
    try {
      const response = await options.send(undiciRequest);
      const elapsedMs = Date.now() - started;
      const capture = recordChainExchange(
        store,
        chainName,
        request.captures,
        redactSecretText(undiciRequest.body ?? '', redactionSecrets),
        {
          received: true,
          status: response.status,
          headers: response.headers,
          body: response.body,
        },
      );
      const responseSecrets = [...redactionSecrets];
      for (const applied of capture.applied) {
        if (applied.secret) responseSecrets.push(String(applied.value));
      }
      const safeBody = redactSecretText(response.body, responseSecrets);
      const safeHeaders = Object.fromEntries(
        Object.entries(response.headers).map(([name, value]) => [
          name,
          redactSecretText(value, responseSecrets),
        ]),
      );
      const assertionFailures = request.tests.flatMap((expression) => {
        const assertion = evaluateAssertion(
          expression,
          buildResponseContext({
            status: response.status,
            statusText: '',
            headers: response.headers,
            body: response.body,
            durationMs: elapsedMs,
          }),
        );
        if (assertion.passed) return [];
        const detail = assertion.error ?? 'expression evaluated to a falsy value';
        return [redactSecretText(`${expression}: ${detail}`, responseSecrets)];
      });
      results.push({
        requestIndex: index,
        ...(chainName !== undefined ? { name: chainName } : {}),
        method: request.method,
        ok: assertionFailures.length === 0,
        status: response.status,
        elapsedMs,
        url: redactSecretText(undiciRequest.url, responseSecrets),
        responseBody: safeBody,
        responseHeaders: safeHeaders,
        captureDiagnostics: capture.diagnostics,
        ...(assertionFailures.length > 0
          ? {
              error: `Assertion failed: ${assertionFailures.join('; ')}`,
              assertionFailures,
            }
          : {}),
      });
      if (assertionFailures.length > 0) {
        return { ok: false, results, diagnostics };
      }
    } catch (err) {
      recordChainExchange(store, chainName, request.captures, undiciRequest.body ?? '', {
        received: false,
        status: 0,
        headers: {},
        body: '',
      });
      results.push({
        requestIndex: index,
        ...(chainName !== undefined ? { name: chainName } : {}),
        method: request.method,
        ok: false,
        elapsedMs: Date.now() - started,
        url: redactSecretText(undiciRequest.url, redactionSecrets),
        error: redactSecretText((err as Error).message ?? String(err), redactionSecrets),
        captureDiagnostics: [],
      });
      return { ok: false, results, diagnostics };
    }
  }
  return { ok: true, results, diagnostics };
}
