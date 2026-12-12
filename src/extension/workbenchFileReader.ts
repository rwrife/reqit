import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isInsideWorkspace } from '../core/pathGuard.js';
import { DEFAULT_WORKBENCH_BODY_LIMIT_BYTES } from '../core/workbenchExecution.js';

export async function readWorkbenchWorkspaceFile(
  workspaceRoot: string,
  documentPath: string,
  filePath: string,
): Promise<Buffer> {
  const root = await realpath(workspaceRoot);
  const candidate = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(dirname(documentPath), filePath);
  if (!isInsideWorkspace(workspaceRoot, candidate)) {
    throw new Error(`Reqit: refusing to read outside workspace: ${candidate}`);
  }

  const target = await realpath(candidate);
  if (!isInsideWorkspace(root, target)) {
    throw new Error(`Reqit: refusing to read outside workspace: ${target}`);
  }

  const handle = await open(target, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Upload source must be a regular file');
    if (info.size > DEFAULT_WORKBENCH_BODY_LIMIT_BYTES) {
      throw new Error(`Upload source exceeds the ${DEFAULT_WORKBENCH_BODY_LIMIT_BYTES}-byte limit`);
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let eof = false;
    while (!eof) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, DEFAULT_WORKBENCH_BODY_LIMIT_BYTES + 1 - totalBytes));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        eof = true;
        continue;
      }
      totalBytes += bytesRead;
      if (totalBytes > DEFAULT_WORKBENCH_BODY_LIMIT_BYTES) {
        throw new Error(`Upload source exceeds the ${DEFAULT_WORKBENCH_BODY_LIMIT_BYTES}-byte limit`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes);
  } finally {
    await handle.close();
  }
}
