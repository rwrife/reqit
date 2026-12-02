import { describe, expect, it, vi } from 'vitest';
import { runHttpFile } from '../src/core/runner.js';
import { createChainStore } from '../src/core/chain/index.js';

describe('HTTP file runner', () => {
  it('runs named and unnamed requests in declaration order and chains captures', async () => {
    const source = [
      '# @name login',
      '# @capture tok: string secret = $.token',
      'POST https://api.test/login',
      '',
      '{}',
      '',
      '###',
      'GET https://api.test/status',
      'X-Status: {{login.response.status}}',
      '',
      '###',
      '# @name me',
      'GET https://api.test/me',
      'Authorization: Bearer {{tok}}',
    ].join('\n');
    const send = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, headers: { 'x-run': '1' }, body: '{"token":"sekret"}' })
      .mockResolvedValueOnce({ status: 204, headers: {}, body: '' })
      .mockResolvedValueOnce({ status: 200, headers: {}, body: '{"ok":true}' });

    const output = await runHttpFile(source, {
      resolve: () => undefined,
      send,
      secretValues: [],
    });

    expect(output.ok).toBe(true);
    expect(output.results.map((r) => r.status)).toEqual([200, 204, 200]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]![0].headers.Authorization).toBe('Bearer sekret');
  });

  it('stops before a request with an unresolved chain reference', async () => {
    const send = vi.fn();
    const output = await runHttpFile(
      [
        '# @name login',
        'POST https://api.test/login',
        '',
        '{}',
        '',
        '###',
        'GET https://api.test/me',
        'X-Token: {{missing.response.body.$.token}}',
      ].join('\n'),
      { resolve: () => undefined, send, store: createChainStore() },
    );
    expect(output.ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('fails the run and reports a failed request assertion', async () => {
    const output = await runHttpFile(
      ['# @test status === 201', 'GET https://api.test/status'].join('\n'),
      {
        resolve: () => undefined,
        send: vi.fn().mockResolvedValue({ status: 200, headers: {}, body: '' }),
      },
    );

    expect(output.ok).toBe(false);
    expect(output.results[0]?.ok).toBe(false);
    expect(output.results[0]?.error).toContain('status === 201');
  });

  it('redacts secret capture values from run output', async () => {
    const output = await runHttpFile(
      [
        '# @name login',
        '# @capture token: string secret = $.token',
        'POST https://api.test/login',
        '',
        '{}',
        '',
        '###',
        '# @name me',
        'GET https://api.test/me',
        'X-Token: {{token}}',
      ].join('\n'),
      {
        resolve: () => undefined,
        secretValues: [],
        send: vi
          .fn()
          .mockResolvedValueOnce({ status: 200, headers: {}, body: '{"token":"sekret"}' })
          .mockResolvedValueOnce({ status: 200, headers: { 'x-token': 'sekret' }, body: 'sekret' }),
      },
    );

    expect(output.ok).toBe(true);
    expect(JSON.stringify(output.results)).not.toContain('sekret');
  });

  it('rejects duplicate request names before any network work', async () => {
    const send = vi.fn();
    const output = await runHttpFile(
      [
        '# @name same',
        'GET https://api.test/one',
        '',
        '###',
        '# @name same',
        'GET https://api.test/two',
      ].join('\n'),
      { resolve: () => undefined, send },
    );
    expect(output.ok).toBe(false);
    expect(output.results).toEqual([]);
    expect(output.diagnostics.some((d) => d.message.includes('Duplicate'))).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});
