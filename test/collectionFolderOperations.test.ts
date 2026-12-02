import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  roots: [] as { uri: { path: string; scheme: string; authority: string; toString(): string; with(value: { path: string }): unknown } }[],
  stat: vi.fn(),
  readDirectory: vi.fn(),
  readFile: vi.fn(),
  createDirectory: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
  input: vi.fn(),
  warning: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('vscode', () => {
  class Uri {
    scheme = 'file';
    authority = '';
    constructor(readonly path: string) {}
    toString() { return `file://${this.path}`; }
    with(value: { path: string }) { return new Uri(value.path); }
    static joinPath(base: Uri, ...parts: string[]) { return new Uri([base.path, ...parts].join('/')); }
  }
  return {
    Uri,
    FileType: { Directory: 2, File: 1, SymbolicLink: 64 },
    workspace: {
      get workspaceFolders() { return host.roots; },
      fs: {
        stat: host.stat,
        readDirectory: host.readDirectory,
        readFile: host.readFile,
        createDirectory: host.createDirectory,
        writeFile: host.writeFile,
        rename: host.rename,
        delete: host.delete,
      },
    },
    window: {
      showInputBox: host.input,
      showWarningMessage: host.warning,
    },
  };
});

import {
  deleteCollectionFolder,
  duplicateCollectionFolder,
  renameCollectionFolder,
} from '../src/extension/collectionFolderOperations.js';

const workspaceUri = { path: '/workspace', scheme: 'file', authority: '', toString: () => 'file:///workspace' } as never;
const folderUri = { path: '/workspace/.requests/api', scheme: 'file', authority: '', toString: () => 'file:///workspace/.requests/api', with: (value: { path: string }) => ({ ...folderUri, path: value.path, toString: () => `file://${value.path}` }) } as never;
const root = { uri: workspaceUri };
const folder = { kind: 'folder', uri: folderUri, label: 'api' };
const tree = {
  isFolderNode: (node: unknown) => node === folder,
  refresh: host.refresh,
};

beforeEach(() => {
  vi.resetAllMocks();
  host.roots = [root as never];
  host.stat.mockImplementation(async (uri: { path: string }) => {
    if (uri.path.endsWith('-copy') || uri.path.endsWith('renamed')) throw new Error('missing');
    return { type: 2 };
  });
  host.readDirectory.mockResolvedValue([['request.http', 1]]);
  host.readFile.mockResolvedValue(new TextEncoder().encode('GET /hello'));
  host.input.mockResolvedValue('renamed');
  host.rename.mockResolvedValue(undefined);
  host.delete.mockResolvedValue(undefined);
});

describe('collection folder operations', () => {
  it('renames a folder without overwriting an existing destination', async () => {
    await renameCollectionFolder(tree as never, folder);
    expect(host.rename).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/workspace/.requests/api' }),
      expect.objectContaining({ path: '/workspace/.requests/renamed' }),
      { overwrite: false },
    );
    expect(host.refresh).toHaveBeenCalledOnce();
  });

  it('duplicates portable files without following symbolic links', async () => {
    await duplicateCollectionFolder(tree as never, folder);
    expect(host.createDirectory).toHaveBeenCalled();
    expect(host.writeFile).toHaveBeenCalled();
    expect(host.refresh).toHaveBeenCalledOnce();
  });

  it('requires confirmation before deleting a collection folder', async () => {
    await deleteCollectionFolder(tree as never, folder);
    expect(host.delete).not.toHaveBeenCalled();
  });
});
