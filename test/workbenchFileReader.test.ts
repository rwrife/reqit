import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readWorkbenchWorkspaceFile } from '../src/extension/workbenchFileReader.js';

const temporaryRoots: string[] = [];

async function makeWorkspace(): Promise<{ root: string; document: string }> {
  const root = await mkdtemp(join(tmpdir(), 'reqit-workbench-'));
  temporaryRoots.push(root);
  const requests = join(root, 'requests');
  await mkdir(requests);
  const document = join(requests, 'request.http');
  await writeFile(document, 'GET https://example.test\n');
  return { root, document };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('workbench workspace file reader', () => {
  it('reads a relative payload beside its request file', async () => {
    const { root, document } = await makeWorkspace();
    const payload = join(root, 'requests', 'payload.bin');
    await writeFile(payload, Buffer.from([0, 1, 255]));

    await expect(readWorkbenchWorkspaceFile(root, document, './payload.bin'))
      .resolves.toEqual(await readFile(payload));
  });

  it('rejects paths outside the workspace', async () => {
    const { root, document } = await makeWorkspace();
    const outsideRoot = await mkdtemp(join(tmpdir(), 'reqit-workbench-outside-'));
    temporaryRoots.push(outsideRoot);
    const outsideFile = join(outsideRoot, 'secret.bin');
    await writeFile(outsideFile, 'not for upload');

    await expect(readWorkbenchWorkspaceFile(root, document, outsideFile))
      .rejects.toThrow('refusing to write outside workspace');
  });

  it('rejects symlink escapes', async (context) => {
    const { root, document } = await makeWorkspace();
    const outsideRoot = await mkdtemp(join(tmpdir(), 'reqit-workbench-outside-'));
    temporaryRoots.push(outsideRoot);
    const outsideFile = join(outsideRoot, 'secret.bin');
    await writeFile(outsideFile, 'not for upload');
    const linkPath = join(root, 'requests', 'outside-link.bin');
    try {
      await symlink(outsideFile, linkPath);
    } catch {
      context.skip();
      return;
    }
    await expect(readWorkbenchWorkspaceFile(root, document, './outside-link.bin'))
      .rejects.toThrow('refusing to write outside workspace');
  });

  it('enforces the upload-size bound while reading', async () => {
    const { root, document } = await makeWorkspace();
    const payload = join(root, 'requests', 'large.bin');
    await writeFile(payload, Buffer.alloc(10 * 1024 * 1024 + 1));

    await expect(readWorkbenchWorkspaceFile(root, document, './large.bin'))
      .rejects.toThrow('Upload source exceeds');
  });
});
