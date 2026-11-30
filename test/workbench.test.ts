import { describe, expect, it } from 'vitest';
import {
  combineUrlParams,
  parseWorkbenchRequest,
  sanitizeWorkbenchRestoreState,
  serializeWorkbenchRequest,
  workbenchBodyToHttp,
  applyWorkbenchRequestToSource,
  type WorkbenchRequest,
} from '../src/core/workbench.js';
import {
  executeWorkbenchRequest,
  prepareWorkbenchExecution,
  type WorkbenchTransport,
} from '../src/core/workbenchExecution.js';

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

  it('updates only the request range and preserves unsupported directives', () => {
    const source = `# @name login
POST https://old.test
Content-Type: text/plain

old
# @capture token = $.token
`;
    const model: WorkbenchRequest = {
      method: 'GET',
      url: 'https://new.test',
      params: [{ name: 'limit', value: '5', enabled: true }],
      headers: [{ name: 'Accept', value: 'application/json', enabled: true }],
      body: { type: 'none' },
      auth: { mode: 'none' },
      scripts: [],
      settings: {},
    };
    const edited = applyWorkbenchRequestToSource(source, 1, model);
    expect(edited).toContain('# @name login');
    expect(edited).toContain('GET https://new.test?limit=5');
    expect(edited).toContain('Accept: application/json');
    expect(edited).not.toContain('POST https://old.test');
    expect(edited).not.toContain('old');
  });

  it('cancels execution through the shared abort signal', async () => {
    let receivedSignal: AbortSignal | undefined;
    const transport: WorkbenchTransport = {
      execute: async (_intent, signal) => {
        receivedSignal = signal;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
    };
    const handle = executeWorkbenchRequest({
      method: 'GET',
      url: 'https://example.test',
      params: [],
      headers: [],
      body: { type: 'none' },
      auth: { mode: 'none' },
      scripts: [],
      settings: {},
    }, transport);
    handle.cancel();
    expect(receivedSignal?.aborted).toBe(true);
    await expect(handle.response).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('prepares bearer and api-key query execution intents', () => {
    const bearer = prepareWorkbenchExecution({
      method: 'GET',
      url: 'https://example.test',
      params: [],
      headers: [],
      body: { type: 'none' },
      auth: { mode: 'bearer', token: 'secret', scheme: 'Bearer' },
      scripts: [],
      settings: {},
    });
    expect(bearer.headers.Authorization).toBe('Bearer secret');

    const apiKey = prepareWorkbenchExecution({
      method: 'GET',
      url: 'https://example.test',
      params: [],
      headers: [],
      body: { type: 'none' },
      auth: { mode: 'api-key', name: 'X-Key', value: 'secret', placement: 'query' },
      scripts: [],
      settings: {},
    });
    expect(apiKey.url).toBe('https://example.test?X-Key=secret');
  });
});
