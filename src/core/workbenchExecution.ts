import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import {
  combineUrlParams,
  workbenchBodyToHttp,
  workbenchRequestSchema,
  type WorkbenchRequest,
} from './workbench.js';

export const workbenchExecutionIntentSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE']),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()),
  body: z.union([z.string(), z.custom<Buffer>(Buffer.isBuffer)]).optional(),
});

export type WorkbenchExecutionIntent = z.infer<typeof workbenchExecutionIntentSchema>;

export interface WorkbenchTransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  elapsedMs: number;
}

export interface WorkbenchTransport {
  execute(intent: WorkbenchExecutionIntent, signal: AbortSignal): Promise<WorkbenchTransportResponse>;
}

export interface WorkbenchExecutionOptions {
  readFile?: (path: string) => Promise<Buffer>;
  maxBodyBytes?: number;
  boundary?: string;
}

export interface WorkbenchExecutionHandle {
  intent: Promise<WorkbenchExecutionIntent>;
  cancel(): void;
  response: Promise<WorkbenchTransportResponse>;
}

export const DEFAULT_WORKBENCH_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

function quoteHeaderParameter(value: string): string {
  return value.replace(/[\r\n"\\]/g, '_');
}

async function encodeMultipartBody(
  fields: Extract<WorkbenchRequest['body'], { type: 'multipart' }>['fields'],
  options: WorkbenchExecutionOptions,
): Promise<{ body: Buffer; contentType: string }> {
  const boundary = options.boundary ?? `----reqit-${randomBytes(18).toString('hex')}`;
  if (!/^[A-Za-z0-9'()+_,./:=?-]{1,70}$/.test(boundary)) {
    throw new Error('Invalid multipart boundary');
  }
  const maxBytes = options.maxBodyBytes ?? DEFAULT_WORKBENCH_BODY_LIMIT_BYTES;
  const parts: Buffer[] = [];
  let totalBytes = 0;
  const append = (part: Uint8Array | string): void => {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(`Request body exceeds the ${maxBytes}-byte limit`);
    }
    parts.push(bytes);
  };

  for (const field of fields) {
    if (!field.enabled) continue;
    append(`--${boundary}\r\nContent-Disposition: form-data; name="${quoteHeaderParameter(field.name)}"`);
    if (field.kind === 'file') {
      if (!options.readFile) throw new Error('File upload requires an approved workspace file reader');
      const contents = await options.readFile(field.value);
      append(`; filename="${quoteHeaderParameter(basename(field.value))}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      append(contents);
    } else {
      append('\r\n\r\n');
      append(field.value);
    }
    append('\r\n');
  }
  append(`--${boundary}--\r\n`);
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function replaceContentType(headers: Record<string, string>, contentType: string): void {
  const existing = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
  if (existing) headers[existing] = contentType;
  else headers['Content-Type'] = contentType;
}

export async function prepareWorkbenchExecution(
  model: WorkbenchRequest,
  options: WorkbenchExecutionOptions = {},
): Promise<WorkbenchExecutionIntent> {
  const parsed = workbenchRequestSchema.parse(model);
  const headers: Record<string, string> = {};
  for (const header of parsed.headers) {
    if (header.enabled && header.name.trim()) headers[header.name.trim()] = header.value;
  }

  const serializedBody = workbenchBodyToHttp(parsed.body);
  let wireBody: string | Buffer = serializedBody.body;
  if (parsed.body.type !== 'none') {
    const contentType = serializedBody.headers['Content-Type'];
    const existing = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
    if (!existing) headers['Content-Type'] = contentType;
  }

  if (parsed.body.type === 'file') {
    if (!options.readFile) throw new Error('File upload requires an approved workspace file reader');
    wireBody = await options.readFile(parsed.body.path);
    const maxBytes = options.maxBodyBytes ?? DEFAULT_WORKBENCH_BODY_LIMIT_BYTES;
    if (wireBody.byteLength > maxBytes) {
      throw new Error(`Request body exceeds the ${maxBytes}-byte limit`);
    }
    replaceContentType(headers, parsed.body.contentType ?? 'application/octet-stream');
  } else if (parsed.body.type === 'multipart') {
    const multipart = await encodeMultipartBody(parsed.body.fields, options);
    wireBody = multipart.body;
    replaceContentType(headers, multipart.contentType);
  }

  if (parsed.auth.mode === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${parsed.auth.username}:${parsed.auth.password}`, 'utf8').toString('base64')}`;
  } else if (parsed.auth.mode === 'bearer' || parsed.auth.mode === 'jwt') {
    headers.Authorization = `${parsed.auth.scheme ?? 'Bearer'} ${parsed.auth.token}`;
  } else if (parsed.auth.mode === 'api-key') {
    if (parsed.auth.placement === 'header') headers[parsed.auth.name] = parsed.auth.value;
  } else if (parsed.auth.mode === 'client-cert' || parsed.auth.mode === 'oauth2') {
    throw new Error(`The workbench does not yet support ${parsed.auth.mode} authentication; use Send Request instead`);
  }

  let url = combineUrlParams(parsed.url, parsed.params);
  if (parsed.auth.mode === 'api-key' && parsed.auth.placement === 'query') {
    const separator = url.includes('?') ? '&' : '?';
    url = `${url}${separator}${encodeURIComponent(parsed.auth.name)}=${encodeURIComponent(parsed.auth.value)}`;
  }

  const raw: WorkbenchExecutionIntent = {
    method: parsed.method,
    url,
    headers,
    ...(parsed.body.type !== 'none' ? { body: wireBody } : {}),
  };
  return workbenchExecutionIntentSchema.parse(raw);
}

/** Cancelable core execution seam shared by the VS Code workbench and future adapters. */
export function executeWorkbenchRequest(
  model: WorkbenchRequest,
  transport: WorkbenchTransport,
  options: WorkbenchExecutionOptions = {},
): WorkbenchExecutionHandle {
  const intent = prepareWorkbenchExecution(model, options);
  const controller = new AbortController();
  return {
    intent,
    cancel: () => controller.abort(),
    response: intent.then((request) => transport.execute(request, controller.signal)),
  };
}
