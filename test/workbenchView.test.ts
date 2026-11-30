import { describe, expect, it } from 'vitest';
import {
  buildWorkbenchHtml,
  parseWorkbenchViewMessage,
  truncateWorkbenchResponseBody,
} from '../src/core/workbenchView.js';

describe('workbench webview', () => {
  it('renders accessible tabs and response regions', () => {
    const html = buildWorkbenchHtml('GET https://example.test\n', 'test-nonce');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Request URL"');
    expect(html).toContain('aria-label="HTTP source"');
    expect(html).toContain('id="response-pane"');
    expect(html).toContain("script-src 'nonce-test-nonce'");
  });

  it('escapes source before embedding it in HTML', () => {
    const html = buildWorkbenchHtml('</textarea><script>alert(1)</script>', 'nonce');
    expect(html).not.toContain('</textarea><script>alert(1)');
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
});
