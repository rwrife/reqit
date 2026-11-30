import { describe, expect, it } from 'vitest';

import { createChainStore } from '../src/core/chain/resolver';
import {
  DEFAULT_RESOURCE_LIMITS,
  readTextWithByteLimit,
  ResponseBodyLimitError,
} from '../src/core/resourceLimits';

async function* chunks(...values: Array<Uint8Array | string>) {
  for (const value of values) yield value;
}

describe('resource limits', () => {
  it('supports response adapters that expose text()', async () => {
    await expect(
      readTextWithByteLimit({ text: async () => 'response body' }, 100),
    ).resolves.toBe('response body');
  });

  it('rejects a response body above the byte ceiling', async () => {
    await expect(
      readTextWithByteLimit(chunks('small', 'x'.repeat(20)), 16),
    ).rejects.toBeInstanceOf(ResponseBodyLimitError);
  });

  it('bounds in-memory chain history to the documented entry ceiling', () => {
    const store = createChainStore();
    for (let i = 0; i <= DEFAULT_RESOURCE_LIMITS.localHistoryEntries; i += 1) {
      store.recordResponse(`request${i}`, {
        status: 200,
        headers: {},
        body: '{}',
      });
    }

    expect(store.recordedNames()).toHaveLength(DEFAULT_RESOURCE_LIMITS.localHistoryEntries);
    expect(store.getResponse('request0')).toBeUndefined();
  });
});
