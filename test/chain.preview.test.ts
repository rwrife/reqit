import { describe, expect, it } from 'vitest';
import {
  buildChainCodelensPreview,
  createChainStore,
  recordChainExchange,
} from '../src/core/chain/index.js';

describe('chain codelens preview', () => {
  it('shows non-secret captures and redacts secret captures', () => {
    const store = createChainStore();
    recordChainExchange(
      store,
      'login',
      ['count: number = $.count', 'token: string secret = $.token'],
      '{}',
      { received: true, status: 200, headers: {}, body: '{"count":3,"token":"sekret"}' },
    );
    const preview = buildChainCodelensPreview(
      { url: 'https://api.test/me', headers: [], body: '' },
      [],
      store,
    );
    expect(preview.title).not.toContain('sekret');
  });

  it('shows redacted resolved secret refs and unresolved diagnostics', () => {
    const store = createChainStore();
    recordChainExchange(
      store,
      'login',
      ['token: string secret = $.token'],
      '{}',
      { received: true, status: 200, headers: {}, body: '{"token":"sekret"}' },
    );
    const preview = buildChainCodelensPreview(
      {
        url: 'https://api.test/me',
        headers: [{ name: 'Authorization', value: 'Bearer {{login.response.body.$.token}}' }],
        body: '',
      },
      [],
      store,
    );
    expect(preview.title).toContain('[REDACTED]');
    expect(preview.title).not.toContain('sekret');
  });

  it('reports unresolved chain references', () => {
    const preview = buildChainCodelensPreview(
      { url: 'https://api.test/{{missing.response.status}}', headers: [], body: '' },
      [],
      createChainStore(),
    );
    expect(preview.unresolved).toBe(true);
    expect(preview.title).toContain('Chain unresolved');
  });
});
