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
  body: z.string().optional(),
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

export interface WorkbenchExecutionHandle {
  intent: WorkbenchExecutionIntent;
  cancel(): void;
  response: Promise<WorkbenchTransportResponse>;
}

export function prepareWorkbenchExecution(model: WorkbenchRequest): WorkbenchExecutionIntent {
  const parsed = workbenchRequestSchema.parse(model);
  const headers: Record<string, string> = {};
  for (const header of parsed.headers) {
    if (header.enabled && header.name.trim()) headers[header.name.trim()] = header.value;
  }

  const body = workbenchBodyToHttp(parsed.body);
  if (parsed.body.type !== 'none') {
    const contentTypeKey = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
    if (!contentTypeKey) headers['Content-Type'] = body.headers['Content-Type'];
  }

  if (parsed.auth.mode === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${parsed.auth.username}:${parsed.auth.password}`, 'utf8').toString('base64')}`;
  } else if (parsed.auth.mode === 'bearer' || parsed.auth.mode === 'jwt') {
    headers.Authorization = `${parsed.auth.scheme ?? 'Bearer'} ${parsed.auth.token}`;
  } else if (parsed.auth.mode === 'api-key') {
    if (parsed.auth.placement === 'header') headers[parsed.auth.name] = parsed.auth.value;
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
    ...(parsed.body.type !== 'none' ? { body: body.body } : {}),
  };
  return workbenchExecutionIntentSchema.parse(raw);
}

/** Cancelable core execution seam shared by the VS Code workbench and future adapters. */
export function executeWorkbenchRequest(
  model: WorkbenchRequest,
  transport: WorkbenchTransport,
): WorkbenchExecutionHandle {
  const intent = prepareWorkbenchExecution(model);
  const controller = new AbortController();
  return {
    intent,
    cancel: () => controller.abort(),
    response: transport.execute(intent, controller.signal),
  };
}
