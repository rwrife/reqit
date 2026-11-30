export const DEFAULT_RESOURCE_LIMITS = {
  responseBodyBytes: 10 * 1024 * 1024,
  localHistoryEntries: 100,
  sseMaxEvents: 10_000,
  sseMaxDurationMs: 30 * 60 * 1000,
  sseIdleTimeoutMs: 60 * 1000,
} as const;

export class ResponseBodyLimitError extends Error {
  constructor(
    readonly limitBytes: number,
  ) {
    super(`Response body exceeded the ${limitBytes}-byte limit`);
    this.name = 'ResponseBodyLimitError';
  }
}

export async function readTextWithByteLimit(
  body: AsyncIterable<Uint8Array | string>,
  limitBytes = DEFAULT_RESOURCE_LIMITS.responseBodyBytes,
): Promise<string> {
  const decoder = new TextDecoder();
  let bytes = 0;
  const chunks: string[] = [];

  for await (const chunk of body) {
    const bytesChunk = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    bytes += bytesChunk.byteLength;
    if (bytes > limitBytes) {
      throw new ResponseBodyLimitError(limitBytes);
    }
    chunks.push(typeof chunk === 'string' ? chunk : decoder.decode(bytesChunk, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join('');
}
