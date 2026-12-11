import { z } from 'zod';
import { parseHttpFile, type ParsedRequest, HTTP_METHODS, type HttpMethod } from './parser.js';

export const workbenchBodySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('raw'), format: z.enum(['json', 'text']), value: z.string() }),
  z.object({
    type: z.literal('form-urlencoded'),
    fields: z.array(z.object({ name: z.string(), value: z.string(), enabled: z.boolean() })),
  }),
  z.object({
    type: z.literal('multipart'),
    fields: z.array(z.object({
      name: z.string(),
      value: z.string(),
      kind: z.enum(['text', 'file']),
      enabled: z.boolean(),
    })),
  }),
  z.object({ type: z.literal('file'), path: z.string(), contentType: z.string().optional() }),
]);

export type WorkbenchBody = z.infer<typeof workbenchBodySchema>;

export const workbenchAuthSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({ mode: z.literal('basic'), username: z.string(), password: z.string() }),
  z.object({ mode: z.literal('bearer'), token: z.string(), scheme: z.string().optional() }),
  z.object({ mode: z.literal('api-key'), name: z.string(), value: z.string(), placement: z.enum(['header', 'query']) }),
  z.object({ mode: z.literal('jwt'), token: z.string(), scheme: z.string().optional() }),
  z.object({ mode: z.literal('client-cert'), certificate: z.string(), key: z.string(), ca: z.string().optional() }),
  z.object({ mode: z.literal('oauth2'), profile: z.string() }),
]);

export type WorkbenchAuth = z.infer<typeof workbenchAuthSchema>;

export const workbenchFieldSchema = z.object({
  name: z.string(),
  value: z.string(),
  enabled: z.boolean(),
});

export interface WorkbenchRequest {
  method: HttpMethod;
  url: string;
  params: z.infer<typeof workbenchFieldSchema>[];
  headers: z.infer<typeof workbenchFieldSchema>[];
  body: WorkbenchBody;
  auth: WorkbenchAuth;
  scripts: string[];
  settings: Record<string, string>;
}

export const workbenchRequestSchema: z.ZodType<WorkbenchRequest> = z.object({
  method: z.enum(HTTP_METHODS as [HttpMethod, ...HttpMethod[]]),
  url: z.string(),
  params: z.array(workbenchFieldSchema),
  headers: z.array(workbenchFieldSchema),
  body: workbenchBodySchema,
  auth: workbenchAuthSchema,
  scripts: z.array(z.string()),
  settings: z.record(z.string(), z.string()),
});

export interface WorkbenchTabState {
  id: string;
  documentUri: string;
  requestLineIndex: number;
  title: string;
  dirty: boolean;
}

export const workbenchTabStateSchema = z.object({
  id: z.string().min(1),
  documentUri: z.string().min(1),
  requestLineIndex: z.number().int().nonnegative(),
  title: z.string(),
  dirty: z.boolean(),
});

export const workbenchRestoreStateSchema = z.object({
  tabs: z.array(workbenchTabStateSchema).max(32),
  activeTabId: z.string().optional(),
});

export type WorkbenchRestoreState = z.infer<typeof workbenchRestoreStateSchema>;

/** Restore state deliberately contains no source bodies, secrets, or response bodies. */
export function sanitizeWorkbenchRestoreState(
  value: unknown,
): WorkbenchRestoreState | null {
  const parsed = workbenchRestoreStateSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    tabs: parsed.data.tabs.map((tab) => ({
      id: tab.id,
      documentUri: tab.documentUri,
      requestLineIndex: tab.requestLineIndex,
      title: tab.title,
      dirty: false,
    })),
    ...(parsed.data.activeTabId ? { activeTabId: parsed.data.activeTabId } : {}),
  };
}

function parseUrlParams(url: string): { baseUrl: string; params: z.infer<typeof workbenchFieldSchema>[] } {
  const question = url.indexOf('?');
  if (question < 0) return { baseUrl: url, params: [] };
  const baseUrl = url.slice(0, question);
  const params = url.slice(question + 1).split('&').filter(Boolean).map((part) => {
    const equals = part.indexOf('=');
    if (equals < 0) return { name: decodeParam(part), value: '', enabled: true };
    return {
      name: decodeParam(part.slice(0, equals)),
      value: decodeParam(part.slice(equals + 1)),
      enabled: true,
    };
  });
  return { baseUrl, params };
}

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

export function encodeParam(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '+');
}

export function combineUrlParams(url: string, params: z.infer<typeof workbenchFieldSchema>[]): string {
  const base = parseUrlParams(url).baseUrl;
  const query = params
    .filter((field) => field.enabled && field.name.length > 0)
    .map((field) => `${encodeParam(field.name)}=${encodeParam(field.value)}`)
    .join('&');
  return query ? `${base}?${query}` : base;
}

export function requestToWorkbench(req: ParsedRequest): WorkbenchRequest {
  const { baseUrl, params } = parseUrlParams(req.url);
  const headers = req.headers.map((header) => ({ name: header.name, value: header.value, enabled: true }));
  const contentType = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  let body: WorkbenchBody = { type: 'none' };
  if (req.body.length > 0) {
    if (/^application\/json/i.test(contentType) || /^\s*[{[]/.test(req.body)) {
      body = { type: 'raw', format: 'json', value: req.body };
    } else if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
      body = {
        type: 'form-urlencoded',
        fields: req.body.split('&').filter(Boolean).map((part) => {
          const equals = part.indexOf('=');
          const name = equals < 0 ? part : part.slice(0, equals);
          const value = equals < 0 ? '' : part.slice(equals + 1);
          return { name: decodeParam(name), value: decodeParam(value), enabled: true };
        }),
      };
    } else if (/^multipart\/form-data/i.test(contentType)) {
      body = {
        type: 'multipart',
        fields: req.body.split(/\r?\n/).filter(Boolean).map((line) => {
          const equals = line.indexOf('=');
          const left = equals < 0 ? line : line.slice(0, equals);
          const isFile = left.startsWith('@');
          return {
            name: isFile ? left.slice(1) : left,
            value: equals < 0 ? '' : line.slice(equals + 1),
            kind: isFile ? 'file' as const : 'text' as const,
            enabled: true,
          };
        }),
      };
    } else if (/^application\/octet-stream/i.test(contentType) && req.body.startsWith('@file=')) {
      body = { type: 'file', path: req.body.slice('@file='.length), contentType };
    } else {
      body = { type: 'raw', format: 'text', value: req.body };
    }
  }

  let auth: WorkbenchAuth = { mode: 'none' };
  const authDirective = req.directives.auth?.trim();
  if (authDirective) auth = { mode: 'oauth2', profile: authDirective };
  else {
    const authorization = headers.find((h) => h.name.toLowerCase() === 'authorization');
    if (authorization) {
      const basic = authorization.value.match(/^Basic\s+/i);
      const bearer = authorization.value.match(/^Bearer\s+(.+)$/i);
      if (basic) auth = { mode: 'basic', username: '', password: '' };
      else if (bearer) auth = { mode: 'bearer', token: bearer[1], scheme: 'Bearer' };
    }
  }

  return {
    method: req.method,
    url: baseUrl,
    params,
    headers,
    body,
    auth,
    scripts: [...req.tests, ...req.captures.map((capture) => `# @capture ${capture}`)],
    settings: {},
  };
}

export function workbenchBodyToHttp(body: WorkbenchBody): { headers: Record<string, string>; body: string } {
  switch (body.type) {
    case 'none':
      return { headers: {}, body: '' };
    case 'raw':
      return {
        headers: { 'Content-Type': body.format === 'json' ? 'application/json' : 'text/plain' },
        body: body.value,
      };
    case 'form-urlencoded':
      return {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.fields
          .filter((field) => field.enabled)
          .map((field) => `${encodeParam(field.name)}=${encodeParam(field.value)}`)
          .join('&'),
      };
    case 'multipart':
      return {
        headers: { 'Content-Type': 'multipart/form-data' },
        body: body.fields
          .filter((field) => field.enabled)
          .map((field) => `${field.kind === 'file' ? '@' : ''}${field.name}=${field.value}`)
          .join('\n'),
      };
    case 'file':
      return {
        headers: { 'Content-Type': body.contentType ?? 'application/octet-stream' },
        body: `@file=${body.path}`,
      };
  }
}

export function serializeWorkbenchRequest(model: WorkbenchRequest): string {
  const parsed = workbenchRequestSchema.parse(model);
  const lines: string[] = [`${parsed.method} ${combineUrlParams(parsed.url, parsed.params)}`];
  const serializedBody = workbenchBodyToHttp(parsed.body);
  const headers = [...parsed.headers];
  if (parsed.body.type !== 'none') {
    if (!headers.some((header) => header.enabled && header.name.toLowerCase() === 'content-type')) {
      headers.push({ name: 'Content-Type', value: serializedBody.headers['Content-Type'], enabled: true });
    }
  }
  for (const header of headers) {
    if (header.enabled && header.name.trim()) lines.push(`${header.name.trim()}: ${header.value}`);
  }
  if (parsed.auth.mode === 'bearer' || parsed.auth.mode === 'jwt') {
    if (!lines.some((line) => /^Authorization:/i.test(line))) {
      lines.push(`Authorization: ${parsed.auth.scheme ?? 'Bearer'} ${parsed.auth.token}`);
    }
  } else if (parsed.auth.mode === 'basic') {
    const encoded = Buffer.from(`${parsed.auth.username}:${parsed.auth.password}`, 'utf8').toString('base64');
    lines.push(`Authorization: Basic ${encoded}`);
  } else if (parsed.auth.mode === 'api-key') {
    if (parsed.auth.placement === 'header') lines.push(`${parsed.auth.name}: ${parsed.auth.value}`);
    else {
      lines[0] = `${parsed.method} ${combineUrlParams(lines[0].slice(parsed.method.length + 1), [
        ...parsed.params,
        { name: parsed.auth.name, value: parsed.auth.value, enabled: true },
      ])}`;
    }
  } else if (parsed.auth.mode === 'oauth2') {
    lines.unshift(`# @auth ${parsed.auth.profile}`);
  }
  if (parsed.body.type !== 'none') lines.push('', serializedBody.body);
  for (const script of parsed.scripts) {
    const trimmed = script.trim();
    if (trimmed) lines.push(trimmed.startsWith('#') || trimmed.startsWith('//') ? trimmed : `# @test ${trimmed}`);
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

export function parseWorkbenchRequest(source: string, requestLineIndex = 0): WorkbenchRequest | null {
  const parsed = parseHttpFile(source);
  const req = parsed.requests.find((candidate) =>
    candidate.requestLineIndex === requestLineIndex ||
    (requestLineIndex === 0 && parsed.requests.length === 1),
  );
  return req ? requestToWorkbench(req) : null;
}

/**
 * Replace one request's editable fields while retaining comments/directives
 * that the workbench does not understand. This is a range-based, loss-reporting
 * friendly edit: unsupported text is never reinterpreted as a body field.
 */
export function applyWorkbenchRequestToSource(
  source: string,
  requestLineIndex: number,
  model: WorkbenchRequest,
): string {
  const parsed = parseHttpFile(source);
  const req = parsed.requests.find((candidate) => candidate.requestLineIndex === requestLineIndex);
  if (!req) throw new Error(`request not found at line ${requestLineIndex}`);

  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const prefix: string[] = [];
  for (let i = req.startLine; i < req.requestLineIndex; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('#') || line.trimStart().startsWith('//')) prefix.push(line);
  }

  const preserved: string[] = [];
  for (let i = req.requestLineIndex + 1; i < req.endLine; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('#') || line.trimStart().startsWith('//')) {
      const stripped = line.trimStart().replace(/^(#|\/\/)\s*/, '');
      if (!/^@(test|capture)\b/.test(stripped)) preserved.push(line);
    }
  }

  const rendered = serializeWorkbenchRequest(model).replace(/\n+$/, '').split('\n');
  const replacement = [...prefix, ...rendered];
  for (const line of preserved) {
    if (!replacement.includes(line)) replacement.push(line);
  }

  const output = [
    ...lines.slice(0, req.requestLineIndex),
    ...replacement,
    ...lines.slice(req.endLine),
  ];
  return `${output.join('\n').replace(/\n+$/, '')}\n`;
}
