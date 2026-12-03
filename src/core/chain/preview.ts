import { parseCaptureDirective } from './resolver.js';
import { prepareChainSend, type ChainSendResult } from './send.js';
import type { ChainStore } from './resolver.js';

export interface ChainCodelensPreview {
  title: string;
  unresolved: boolean;
  captures: Array<{ name: string; value: string; secret: boolean }>;
}

function serializePreviewValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

/** Build the codelens/hover-safe capture summary for one request. */
export function buildChainCodelensPreview(
  req: { url: string; headers: Array<{ name: string; value: string }>; body: string },
  captures: readonly string[],
  store: ChainStore,
): ChainCodelensPreview {
  const send: ChainSendResult = prepareChainSend(req, store);
  const seen = new Map<string, { name: string; value: string; secret: boolean }>();

  for (const resolved of send.resolvedCaptures) {
    seen.set(resolved.name, {
      name: resolved.name,
      value: resolved.secret ? '[REDACTED]' : resolved.value,
      secret: resolved.secret,
    });
  }
  for (let i = 0; i < send.resolvedSecretNames.length; i++) {
    const name = send.resolvedSecretNames[i];
    seen.set(name, { name, value: '[REDACTED]', secret: true });
  }

  for (const source of captures.slice(0, 32)) {
    const parsed = parseCaptureDirective(source);
    if ('error' in parsed) continue;
    const record = store.getCapture(parsed.name);
    if (!record) continue;
    seen.set(parsed.name, {
      name: parsed.name,
      value: parsed.secret || record.secret ? '[REDACTED]' : serializePreviewValue(record.value),
      secret: parsed.secret || record.secret,
    });
  }

  const values = [...seen.values()].slice(0, 6);
  if (send.diagnostics.length > 0) {
    const refs = [...new Set(send.diagnostics.map((d) => d.variable))].slice(0, 4).join(', ');
    return {
      title: `$(warning) Chain unresolved: ${refs}`,
      unresolved: true,
      captures: values,
    };
  }
  if (values.length === 0) {
    return { title: '$(eye) Chain: no captured values', unresolved: false, captures: [] };
  }
  const summary = values
    .map((entry) => `${entry.name}=${entry.secret ? '[REDACTED]' : entry.value}`)
    .join(', ');
  return {
    title: `$(eye) Chain: ${summary}`,
    unresolved: false,
    captures: values,
  };
}
