import type { ParsedRequest } from '../parser.js';

export interface PostmanExportFile {
  path: string;
  kind: 'http' | 'grpc' | 'ws' | 'unknown';
  requests?: ParsedRequest[];
}

export interface PostmanConversionWarning {
  path: string;
  location: string;
  code:
    | 'unsupported-kind'
    | 'unsupported-directive'
    | 'auth-profile-not-exported'
    | 'unsupported-protocol'
    | 'secret-redacted'
    | 'invalid-request';
  message: string;
  remediation: string;
}

export interface PostmanCollectionExportOptions {
  name?: string;
  description?: string;
  redact?: string[];
  redactPlaceholder?: string;
  variables?: Record<string, string>;
}

export interface PostmanCollectionExportResult {
  collection: Record<string, unknown>;
  json: string;
  requestsWritten: number;
  warnings: PostmanConversionWarning[];
}

const DEFAULT_REDACTION = '***REDACTED***';

function redactText(value: string, redact: string[], placeholder: string): string {
  let out = value;
  for (const secret of redact) {
    if (secret.length > 0) out = out.split(secret).join(placeholder);
  }
  return out;
}

function toPostmanUrl(url: string): Record<string, unknown> {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.split('.');
    const path = parsed.pathname === '/' ? [] : parsed.pathname.split('/').filter(Boolean);
    const query = [...parsed.searchParams.entries()].map(([key, value]) => ({
      key,
      value,
      disabled: false,
    }));
    return {
      raw: url,
      protocol: parsed.protocol.replace(/:$/, ''),
      host,
      port: parsed.port || undefined,
      path,
      query,
    };
  } catch {
    return { raw: url };
  }
}

function inferRawLanguage(body: string, headers: Array<{ name: string; value: string }>): string | undefined {
  const contentType = headers.find((header) => header.name.toLowerCase() === 'content-type')?.value;
  if (contentType?.includes('application/json') || /^\\s*[{[]/.test(body)) return 'json';
  if (contentType?.includes('application/xml') || /^\\s*</.test(body)) return 'xml';
  if (contentType?.includes('text/plain')) return 'text';
  return undefined;
}

function toPostmanRequest(req: ParsedRequest, options: PostmanCollectionExportOptions) {
  const redact = options.redact ?? [];
  const placeholder = options.redactPlaceholder ?? DEFAULT_REDACTION;
  const headers = req.headers.map((header) => ({
    key: header.name,
    value: redactText(header.value, redact, placeholder),
    disabled: false,
  }));

  const body =
    req.body.length > 0
      ? {
          mode: 'raw',
          raw: redactText(req.body, redact, placeholder),
          options: {
            raw: {
              language: inferRawLanguage(req.body, req.headers) ?? 'text',
            },
          },
        }
      : undefined;

  const request: Record<string, unknown> = {
    method: req.method,
    header: headers,
    url: toPostmanUrl(redactText(req.url, redact, placeholder)),
  };
  if (body) request.body = body;

  const description = req.directives.description?.trim();
  if (description) request.description = description;

  return request;
}

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const leaf = normalized.split('/').filter(Boolean).pop() ?? 'Requests';
  return leaf.replace(/\\.(http|rest)$/i, '') || 'Requests';
}

/** Deterministically export parsed Reqit requests as a Postman Collection v2.1. */
export function exportToPostmanCollection(
  files: PostmanExportFile[],
  options: PostmanCollectionExportOptions = {},
): PostmanCollectionExportResult {
  const warnings: PostmanConversionWarning[] = [];
  const items: Record<string, unknown>[] = [];
  let requestsWritten = 0;

  for (const file of files) {
    if (file.kind !== 'http') {
      warnings.push({
        path: file.path,
        location: file.path,
        code: 'unsupported-kind',
        message: `Skipped ${file.kind} file; Postman Collection requests cannot represent this protocol.`,
        remediation: 'Export HTTP requests separately or omit this file.',
      });
      continue;
    }

    const folderItems: Record<string, unknown>[] = [];
    for (const request of file.requests ?? []) {
      try {
        if (request.directives.auth?.trim()) {
          warnings.push({
            path: file.path,
            location: `${file.path}:${request.requestLineIndex + 1}`,
            code: 'auth-profile-not-exported',
            message: `Auth profile '${request.directives.auth.trim()}' was not exported because its credentials are not available in the request source.`,
            remediation: 'Configure the equivalent authentication in Postman after import.',
          });
        }
        folderItems.push({
          name: request.name ?? `${request.method} ${request.url}`,
          request: toPostmanRequest(request, options),
          response: [],
          event: buildPostmanEvents(request),
        });
        requestsWritten++;
      } catch (error) {
        const location = `${file.path}:${request.requestLineIndex + 1}`;
        warnings.push({
          path: file.path,
          location,
          code: 'invalid-request',
          message: error instanceof Error ? error.message : 'Failed to render Postman request.',
          remediation: 'Correct the request line or remove unsupported constructs.',
        });
      }
    }

    if (folderItems.length > 0) {
      items.push({
        name: baseName(file.path),
        description: '',
        item: folderItems,
      });
    }
  }

  const variables = Object.entries(options.variables ?? {}).map(([key, value]) => ({
    key,
    value,
  }));

  const collection: Record<string, unknown> = {
    info: {
      name: options.name ?? 'Reqit Export',
      description: options.description ?? '',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: items,
  };
  if (variables.length > 0) collection.variable = variables;

  // Omit undefined fields, which JSON.stringify would otherwise persist as an
  // omitted property already; the explicit pass keeps the shape deterministic.
  const json = JSON.stringify(collection, null, 2).replace(/,\n\s*\n/g, '\n') + '\n';

  return { collection, json, requestsWritten, warnings };
}

function buildPostmanEvents(request: ParsedRequest): Record<string, unknown>[] {
  if (request.tests.length === 0) return [];
  return [
    {
      listen: 'test',
      script: {
        type: 'text/javascript',
        exec: request.tests.map((test) => [
          `pm.test(${JSON.stringify(test)}, function () {`,
          '  const headers = Object.fromEntries(pm.response.headers.all().map(({ key, value }) => [key.toLowerCase(), value]));',
          '  const body = pm.response.text();',
          '  let json;',
          '  try { json = pm.response.json(); } catch {}',
          '  const status = pm.response.code;',
          '  const statusText = pm.response.status;',
          '  const durationMs = pm.response.responseTime;',
          '  const header = (name) => pm.response.headers.get(name) ?? "";',
          '  const response = { status, statusText, headers, body, text: body, json, durationMs, header };',
          `  pm.expect((${test})).to.be.ok;`,
          '});',
        ].join('\n')),
      },
    },
  ];
}

export interface PostmanEnvironmentExportOptions {
  /** Opt-in only. A warned plaintext export is the caller's explicit choice. */
  includeSecretValues?: boolean;
  secretNames?: string[];
  secretValues?: Record<string, string>;
  redactPlaceholder?: string;
}

export interface PostmanEnvironmentExportResult {
  environment: Record<string, unknown>;
  json: string;
  warnings: PostmanConversionWarning[];
}

/** Export a single Reqit environment as Postman v2.1 environment JSON. */
export function exportPostmanEnvironment(
  name: string,
  variables: Record<string, unknown>,
  options: PostmanEnvironmentExportOptions = {},
): PostmanEnvironmentExportResult {
  const secretNames = new Set(options.secretNames ?? []);
  const secretValues = options.secretValues ?? {};
  const warnings: PostmanConversionWarning[] = [];
  const values = Object.keys(variables)
    .sort()
    .map((key) => {
      const marker = typeof variables[key] === 'object' &&
        variables[key] !== null &&
        (variables[key] as Record<string, unknown>).$secret === true;
      const secret = marker || secretNames.has(key);
      let value = '';
      if (secret) {
        if (options.includeSecretValues === true) {
          value = secretValues[key] ?? '';
          if (value.length > 0) {
            warnings.push({
              path: '.http-env.json',
              location: `$env.${name}.${key}`,
              code: 'secret-redacted',
              message: 'Plaintext secret value was explicitly included.',
              remediation: 'Share this export only through an approved secret-safe channel.',
            });
          }
        } else {
          value = options.redactPlaceholder ?? '';
        }
      } else if (typeof variables[key] === 'string') {
        value = variables[key] as string;
      } else if (typeof variables[key] === 'number' || typeof variables[key] === 'boolean') {
        value = String(variables[key]);
      }
      return { key, value, type: secret ? 'secret' : 'default', enabled: true };
    });

  const environment = {
    name,
    values,
    _postman_variable_scope: 'environment',
  };
  const json = JSON.stringify(environment, null, 2).replace(/,\n\s*\n/g, '\n') + '\n';
  return { environment, json, warnings };
}

export const exportPostmanCollection = exportToPostmanCollection;

export function formatPostmanExportReport(
  result: PostmanCollectionExportResult,
): string {
  const lines = [
    `Reqit Postman export: ${result.requestsWritten} request(s) written.`,
  ];
  for (const warning of result.warnings) {
    lines.push(
      `- ${warning.location}: ${warning.message} Remediation: ${warning.remediation}`,
    );
  }
  return lines.join('\n');
}
