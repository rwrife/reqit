import { describe, expect, it } from 'vitest';
import { exportPostmanEnvironment, exportToPostmanCollection } from '../src/core/export/postman.js';

describe('exportToPostmanCollection', () => {
  it('exports a deterministic v2.1 collection', () => {
    const result = exportToPostmanCollection([
      {
        path: 'users.http',
        kind: 'http',
        requests: [
          {
            name: 'List users',
            method: 'GET',
            url: 'https://api.example.com/users?page=1',
            headers: [{ name: 'Accept', value: 'application/json' }],
            body: '',
            directives: {},
            tests: ['response.status === 200'],
            captures: [],
            requestLineIndex: 0,
            startLine: 0,
            endLine: 1,
          },
        ],
      },
    ]);

    expect(result.collection.info).toMatchObject({
      name: 'Reqit Export',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    });
    expect(result.requestsWritten).toBe(1);
    expect(JSON.stringify(result.collection)).toContain('List users');
    expect(result.json).toBe(result.json.trimEnd() + '\n');
  });

  it('redacts secrets before building headers and URLs', () => {
    const result = exportToPostmanCollection([
      {
        path: 'secure.http',
        kind: 'http',
        requests: [
          {
            name: 'Secret',
            method: 'GET',
            url: 'https://api.example.com/items?token=top-secret',
            headers: [{ name: 'Authorization', value: 'Bearer top-secret' }],
            body: '',
            directives: {},
            tests: [],
            captures: [],
            requestLineIndex: 0,
            startLine: 0,
            endLine: 1,
          },
        ],
      },
    ], { redact: ['top-secret'], redactPlaceholder: '{{secret}}' });

    const json = JSON.stringify(result.collection);
    expect(json).not.toContain('top-secret');
    expect(json).toContain('{{secret}}');
  });

  it('reports unsupported protocols instead of failing mixed exports', () => {
    const result = exportToPostmanCollection([
      { path: 'stream.ws', kind: 'ws' },
      { path: 'hello.grpc', kind: 'grpc' },
    ]);
    expect(result.requestsWritten).toBe(0);
    expect(result.warnings).toHaveLength(2);
  });
});

describe('exportPostmanEnvironment', () => {
  it('omits secret values by default', () => {
    const result = exportPostmanEnvironment('default', {
      baseUrl: 'https://api.example.com',
      token: { $secret: true },
    });
    const values = result.environment.values as Array<Record<string, unknown>>;
    expect(values.find((value) => value.key === 'baseUrl')?.value).toBe(
      'https://api.example.com',
    );
    expect(values.find((value) => value.key === 'token')?.value).toBe('');
  });

  it('includes a plaintext secret only with explicit opt-in', () => {
    const result = exportPostmanEnvironment(
      'default',
      { token: { $secret: true } },
      {
        includeSecretValues: true,
        secretValues: { token: 's3cret' },
      },
    );
    const values = result.environment.values as Array<Record<string, unknown>>;
    expect(values[0]?.value).toBe('s3cret');
    expect(result.warnings).toHaveLength(1);
  });
});
