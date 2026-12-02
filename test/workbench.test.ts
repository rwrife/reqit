import { describe, expect, it } from 'vitest';
import {
  combineUrlParams,
  parseWorkbenchRequest,
  sanitizeWorkbenchRestoreState,
  serializeWorkbenchRequest,
  workbenchBodyToHttp,
  type WorkbenchRequest,
} from '../src/core/workbench.js';

describe('workbench core contract', () => {
  it('parses and serializes params and headers deterministically', () => {
    const model = parseWorkbenchRequest(`POST https://example.test/items?limit=10
Content-Type: application/json

{"ok":true}
`);
    expect(model?.params).toEqual([{ name: 'limit', value: '10', enabled: true }]);
    expect(model?.headers).toEqual([{ name: 'Content-Type', value: 'application/json', enabled: true }]);

    const serialized = serializeWorkbenchRequest(model as WorkbenchRequest);
    expect(serialized).toContain('POST https://example.test/items?limit=10');
    expect(serialized).toContain('Content-Type: application/json');
    expect(serialized).toContain('{"ok":true}');
  });

  it('round-trips supported body encodings', () => {
    const form = workbenchBodyToHttp({
      type: 'form-urlencoded',
      fields: [{ name: 'hello world', value: 'one+two', enabled: true }],
    });
    expect(form.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(form.body).toBe('hello+world=one%2Btwo');

    expect(workbenchBodyToHttp({
      type: 'file',
      path: './payload.bin',
      contentType: 'application/octet-stream',
    })).toEqual({
      headers: { 'Content-Type': 'application/octet-stream' },
      body: '@file=./payload.bin',
    });
  });

  it('combines params without duplicate URL query fragments', () => {
    expect(combineUrlParams('https://example.test/a?old=1', [
      { name: 'page', value: '2', enabled: true },
      { name: 'unused', value: 'x', enabled: false },
    ])).toBe('https://example.test/a?page=2');
  });

  it('restores tabs but never source, secrets, or response bodies', () => {
    expect(sanitizeWorkbenchRestoreState({
      tabs: [{ id: '1', documentUri: 'file:///a.http', requestLineIndex: 4, title: 'A', dirty: true }],
      activeTabId: '1',
    })).toEqual({
      tabs: [{ id: '1', documentUri: 'file:///a.http', requestLineIndex: 4, title: 'A', dirty: false }],
      activeTabId: '1',
    });
  });
});
