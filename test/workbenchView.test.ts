import { describe, expect, it } from 'vitest';
import {
  buildWorkbenchHtml,
  parseWorkbenchViewMessage,
  readBoundedWorkbenchResponseBody,
  truncateWorkbenchResponseBody,
  workbenchViewResponseSchema,
  workbenchFormValues,
} from '../src/core/workbenchView.js';
import { parseWorkbenchRequest } from '../src/core/workbench.js';

describe('workbench webview', () => {
  it('renders accessible tabs and response regions', () => {
    const html = buildWorkbenchHtml('GET https://example.test\n', 'test-nonce');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Request URL"');
    expect(html).toContain('aria-label="HTTP source"');
    expect(html).toContain('id="response-pane"');
    expect(html).toContain('aria-label="Response body view"');
    expect(html).toContain('id="response-cookies"');
    expect(html).toContain("script-src 'nonce-test-nonce'");
  });

  it('accepts separate Set-Cookie values without folding their attributes', () => {
    expect(workbenchViewResponseSchema.parse({
      status: 200,
      headers: { 'set-cookie': 'sid=one; Path=/' },
      cookies: ['sid=one; Path=/', 'theme=dark; Path=/'],
      body: '{}',
      elapsedMs: 1,
    }).cookies).toEqual(['sid=one; Path=/', 'theme=dark; Path=/']);
  });

  it('escapes source before embedding it in HTML', () => {
    const html = buildWorkbenchHtml('</textarea><script>alert(1)</script>', 'nonce');
    expect(html).not.toContain('</textarea><script>alert(1)');
  });

  it('initializes body and auth form controls from the parsed request', () => {
    const model = parseWorkbenchRequest([
      'POST https://example.test/items',
      'Content-Type: application/json',
      'Authorization: Bearer token-value',
      '',
      '{"ok":true}',
    ].join('\n'));

    expect(model).not.toBeNull();
    expect(workbenchFormValues(model!)).toMatchObject({
      bodyType: 'raw-json',
      body: '{"ok":true}',
      authMode: 'bearer',
      auth: 'token=token-value\nscheme=Bearer',
    });
  });

  it('validates webview messages and rejects oversized source', () => {
    expect(parseWorkbenchViewMessage({ type: 'workbench.send'})).toEqual({ type: 'workbench.send'});
    expect(parseWorkbenchViewMessage({ type: 'unknown' })).toBeNull();
    expect(parseWorkbenchViewMessage({
      type: 'workbench.sourceChanged',
      source: 'x'.repeat(2_000_001),
    })).toBeNull();
  });

  it('bounds large response bodies explicitly', () => {
    const body = 'x'.repeat(1_000_010);
    const result = truncateWorkbenchResponseBody(body, 1_000_000);
    expect(result.length).toBeLessThanOrEqual(1_000_080);
    expect(result).toContain('[Response truncated');
  });

  it('stops reading a response stream at the configured byte limit', async () => {
    let chunksRead = 0;
    async function* chunks(): AsyncGenerator<Uint8Array> {
      chunksRead += 1;
      yield new TextEncoder().encode('abcde');
      chunksRead += 1;
      yield new TextEncoder().encode('fghij');
      chunksRead += 1;
      yield new TextEncoder().encode('never-read');
    }

    const body = await readBoundedWorkbenchResponseBody(chunks(), 7);

    expect(body).toBe('abcdefg\n[Response truncated at 7 bytes]');
    expect(chunksRead).toBe(2);
  });
});
