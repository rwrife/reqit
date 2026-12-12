import { beforeEach, describe, expect, it, vi } from 'vitest';

// Only the VS Code host boundary is simulated; provider, parsers, nodes and
// command arguments below are production code.
const host = vi.hoisted(() => ({
  readFile: vi.fn(),
  readDirectory: vi.fn(),
  stat: vi.fn(),
  fire: vi.fn(),
  showQuickPick: vi.fn(),
  showInputBox: vi.fn(),
  showWarningMessage: vi.fn(),
  showErrorMessage: vi.fn(),
  registerCommand: vi.fn(),
  createTreeView: vi.fn(),
  createFileSystemWatcher: vi.fn(() => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {} })),
  onDidChangeTextDocument: vi.fn(),
  onDidCloseTextDocument: vi.fn(),
  onDidChangeWorkspaceFolders: vi.fn(),
  openTextDocument: vi.fn(),
  applyEdit: vi.fn(),
  edits: [] as { creations: { path: string; options: unknown }[]; inserts: { path: string; text: string }[] }[],
  showTextDocument: vi.fn(),
  textDocuments: [] as { uri: { toString(): string }; getText(): string }[],
  workspaceFolders: [{ name: 'first', path: '/workspace' }] as { name: string; path: string }[],
}));
vi.mock('vscode', () => {
  class Uri {
    readonly scheme = 'file';
    readonly authority = '';
    constructor(readonly path: string) {}
    toString() {
      return `file://${this.path}`;
    }
    static joinPath(base: Uri, ...parts: string[]) {
      return new Uri([base.path, ...parts].join('/'));
    }
    with(change: { path?: string }) {
      return new Uri(change.path !== undefined ? change.path : this.path);
    }
    static parse(value: string) {
      return new Uri(value.replace(/^file:\/\//, ''));
    }
  }
  class ThemeIcon {
    static Folder = 'folder';
    static File = 'file';
    constructor(readonly id: string) {}
  }
  return {
    Uri,
    ThemeIcon,
    TreeItem: class {
      constructor(
        public label: string,
        public collapsibleState: number,
      ) {}
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    WorkspaceEdit: class {
      replacements: { uri: Uri; text: string; range: unknown }[] = [];
      deletions: { uri: Uri; range: unknown }[] = [];
      createFile(uri: Uri, options?: unknown) {
        if (!host.edits[0]) host.edits.push({ creations: [], inserts: [] });
        host.edits[0].creations.push({ path: uri.path, options });
      }
      insert(uri: Uri, _pos: unknown, text: string) {
        if (!host.edits[0]) host.edits.push({ creations: [], inserts: [] });
        host.edits[0].inserts.push({ path: uri.path, text });
      }
      replace(uri: Uri, range: unknown, text: string) {
        this.replacements.push({ uri, range, text });
      }
      delete(uri: Uri, range: unknown) {
        this.deletions.push({ uri, range });
      }
    },
    Range: class {
      constructor(public startLine: number, public startCharacter: number, public endLine: number, public endCharacter: number) {}
    },
    Position: class {
      constructor(public line: number, public character: number) {}
    },
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    EventEmitter: class {
      event = vi.fn();
      fire = host.fire;
    },
    RelativePattern: class {
      readonly base: string;
      constructor(folder: { uri: { path: string } }) {
        this.base = folder.uri.path;
      }
    },
    commands: { registerCommand: host.registerCommand },
    window: {
      registerWebviewPanelSerializer: vi.fn(() => ({ dispose: vi.fn() })),
      showQuickPick: host.showQuickPick,
      showInputBox: host.showInputBox,
      showWarningMessage: host.showWarningMessage,
      showErrorMessage: host.showErrorMessage,
      showTextDocument: host.showTextDocument,
      createTreeView: host.createTreeView,
    },
    languages: { registerCodeLensProvider: vi.fn() },
    workspace: {
      openTextDocument: host.openTextDocument,
      applyEdit: host.applyEdit,
      get textDocuments() {
        return host.textDocuments;
      },
      onDidChangeTextDocument: host.onDidChangeTextDocument,
      onDidCloseTextDocument: host.onDidCloseTextDocument,
      onDidChangeWorkspaceFolders: host.onDidChangeWorkspaceFolders,
      createFileSystemWatcher: host.createFileSystemWatcher,
      get workspaceFolders() {
        return host.workspaceFolders.map(({ name, path }) => ({ name, uri: new Uri(path) }));
      },
      fs: { readFile: host.readFile, readDirectory: host.readDirectory, stat: host.stat },
    },
  };
});

vi.mock('../src/extension/envManager.js', () => ({
  EnvManager: class {
    async init() {}
  },
}));

// Spy (pass-through) on the HTTP parser so tests can prove oversized sources
// are refused BEFORE any parsing work happens.
const parserSpy = vi.hoisted(() => ({ parseHttpFile: vi.fn() }));
vi.mock('../src/core/parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/parser.js')>();
  const wrapped = (...args: Parameters<typeof actual.parseHttpFile>) => {
    parserSpy.parseHttpFile();
    return actual.parseHttpFile(...args);
  };
  return { ...actual, parseHttpFile: wrapped };
});

import {
  REQUEST_NAME_SEARCH_MAX_LENGTH,
  RequestsTreeProvider,
} from '../src/extension/requestsTree.js';
import { activate } from '../src/extension/extension.js';
import type { ExtensionContext } from 'vscode';
import manifest from '../package.json';

const source =
  '### List\nGET https://example.test/items\n\n### Create\nPOST https://example.test/items\n\n{}\n';

beforeEach(() => {
  vi.resetAllMocks();
  host.workspaceFolders = [{ name: 'first', path: '/workspace' }];
  host.createFileSystemWatcher.mockImplementation(() => ({
    onDidCreate() {}, onDidChange() {}, onDidDelete() {},
  }));
  host.stat.mockResolvedValue({ type: 2 });
  host.readDirectory.mockResolvedValue([['items.http', 1]]);
  host.readFile.mockResolvedValue(new TextEncoder().encode(source));
  host.textDocuments = [];
  host.edits = [];
});

describe('create local HTTP file from explorer', () => {
  it('creates an undoable, non-overwriting file inside selected .requests/ folder', async () => {
    host.readDirectory.mockResolvedValue([['nested', 2]]);
    host.stat.mockResolvedValue({ type: 2 });
    host.openTextDocument.mockResolvedValue({ uri: { toString: () => 'file:///workspace/.requests/nested/users.http' } });
    host.applyEdit.mockResolvedValue(true);
    host.showInputBox.mockResolvedValue('users');
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [folder] = await provider.getChildren();
    expect(manifest.contributes.commands.some((c) => c.command === 'reqit.createHttpFile')).toBe(true);
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.createHttpFile',
      when: 'view == reqit.requests && viewItem == reqit.folder',
      group: 'inline',
    });
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.createHttpFile');
    expect(command).toBeDefined();
    await command![1](folder);
    expect(host.edits[0].creations).toEqual([{
      path: '/workspace/.requests/nested/users.http', options: { overwrite: false, ignoreIfExists: false },
    }]);
    expect(host.edits[0].inserts[0].text).toContain('GET {{baseUrl}}/');
    expect(host.applyEdit).toHaveBeenCalledTimes(1);
    expect(host.showTextDocument).toHaveBeenCalledTimes(1);
  });

  it('rejects forged folder rows and symlink ancestors before applying edits', async () => {
    host.createTreeView.mockReturnValue({});
    host.showInputBox.mockResolvedValue('users');
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.createHttpFile')![1];
    await command({ kind: 'folder', uri: { path: '/workspace/.requests/nested' } });
    expect(host.applyEdit).not.toHaveBeenCalled();
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    host.readDirectory.mockResolvedValue([['nested', 2]]);
    const [folder] = await provider.getChildren();
    host.stat.mockImplementation(async (uri: { path: string }) => ({
      type: uri.path === '/workspace/.requests' ? 66 : 2,
    }));
    await command(folder);
    expect(host.showInputBox).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('rejects destination replacement while name prompt waits', async () => {
    host.createTreeView.mockReturnValue({});
    host.readDirectory.mockResolvedValue([['nested', 2]]);
    let checks = 0;
    host.stat.mockImplementation(async (uri: { path: string }) => ({
      type: uri.path.endsWith('/nested') && ++checks > 1 ? 66 : 2,
    }));
    host.showInputBox.mockResolvedValue('users');
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [folder] = await provider.getChildren();
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.createHttpFile')![1];
    await command(folder);
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('never overwrites an existing file when VS Code declines the edit', async () => {
    host.createTreeView.mockReturnValue({});
    host.readDirectory.mockResolvedValue([['nested', 2]]);
    host.showInputBox.mockResolvedValue('users');
    host.applyEdit.mockResolvedValue(false);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [folder] = await provider.getChildren();
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.createHttpFile')![1];
    await command(folder);
    expect(host.edits[0].creations[0].options).toEqual({ overwrite: false, ignoreIfExists: false });
    expect(host.showTextDocument).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('destination may already exist'));
  });
});

describe('recent requests in explorer', () => {
  it('shows only sent request rows while composing with method filter and never saving responses', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const [list, create] = await provider.getChildren(file);
    expect(provider.markRecent(list)).toBe(true);
    expect(provider.setRecentOnly(true)).toBe(true);
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List']);
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'No requests match current filters',
    ]);
    provider.setMethodFilter(undefined);
    expect(provider.markRecent(create)).toBe(true);
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List', 'Create']);
  });

  it('drops stale send anchors and bounds session-only memory', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const [list] = await provider.getChildren(file);
    provider.markRecent(list);
    provider.setRecentOnly(true);
    host.readFile.mockResolvedValue(new TextEncoder().encode('### Changed\nGET https://example.test/changed\n'));
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'No requests match the recent filter',
    ]);
    for (let i = 0; i < 52; i++) {
      expect(provider.recordRecent({
        uriString: `file:///workspace/.requests/item-${i}.http`,
        requestLineIndex: 1,
        method: 'GET',
        url: `https://example.test/${i}`,
      })).toBe(true);
    }
    host.readFile.mockResolvedValue(new TextEncoder().encode(source));
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'No requests match the recent filter',
    ]);
    expect(provider.recordRecent({
      uriString: 'file:///workspace/.requests/items.http',
      requestLineIndex: 1,
      name: 'List', method: 'GET', url: 'https://example.test/items',
    })).toBe(true);
    expect(provider.recordRecent({
      uriString: 'file:///workspace/.requests/items.http',
      requestLineIndex: 4,
      name: 'Create', method: 'POST', url: 'https://example.test/items',
    })).toBe(true);
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List', 'Create']);
    provider.setRecentOnly(false);
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List', 'Create']);
    provider.setRecentOnly(true);
    host.readFile.mockResolvedValue(new TextEncoder().encode('### Changed\nGET https://example.test/changed\n'));
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'No requests match the recent filter',
    ]);
  });

  it('wires recent toggle and records only validated send targets without displaying URI or URL', async () => {
    host.onDidChangeTextDocument.mockReturnValue({ dispose() {} });
    host.onDidCloseTextDocument.mockReturnValue({ dispose() {} });
    const treeView = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(treeView);
    host.openTextDocument.mockResolvedValue({ getText: () => source });
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    expect(manifest.contributes.commands.some((c) => c.command === 'reqit.showRecent')).toBe(true);
    expect(manifest.contributes.menus['view/title'].some((c) => c.command === 'reqit.showRecent')).toBe(true);
    const recent = host.registerCommand.mock.calls.find(([id]) => id === 'reqit.showRecent')?.[1];
    const send = host.registerCommand.mock.calls.find(([id]) => id === 'reqit.sendRequest')?.[1];
    expect(recent).toBeTypeOf('function');
    expect(send).toBeTypeOf('function');
    recent();
    expect(treeView.description).toBe('Recent only');
    expect(host.fire).toHaveBeenCalled();
    await send({ documentUri: 'file:///workspace/.requests/items.http', requestLineIndex: -1 });
    expect(host.showErrorMessage).toHaveBeenCalledWith('Reqit: request not found at codelens position.');
    const provider = host.createTreeView.mock.calls[0][1].treeDataProvider as RequestsTreeProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'No requests match the recent filter',
    ]);
    expect(treeView.description).not.toContain('example.test');
    expect(treeView.description).not.toContain('items.http');
  });
});

describe('request explorer open editor consistency', () => {
  it('uses the unsaved editor text for explorer children and preserves send anchors', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const uri = file.kind === 'file' ? file.uri : undefined;
    expect(uri).toBeDefined();
    host.textDocuments = [
      {
        uri: uri!,
        getText: () => '### Draft\nPATCH https://example.test/edited\n',
      },
    ];
    const children = await provider.getChildren(file);
    expect(children.map((node) => node.label)).toEqual(['Draft']);
    expect(children[0].toTreeItem().command).toMatchObject({
      command: 'reqit.sendRequest',
      arguments: [{ documentUri: uri!.toString(), requestLineIndex: 1 }],
    });
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it('prefers an editor opened during a pending disk read', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    let complete!: (value: Uint8Array) => void;
    host.readFile.mockImplementationOnce(
      () =>
        new Promise<Uint8Array>((resolve) => {
          complete = resolve;
        }),
    );
    const reading = provider.getChildren(file);
    host.textDocuments = [
      {
        uri: file.kind === 'file' ? file.uri : { toString: () => '' },
        getText: () => '### New\nPOST https://example.test/new\n',
      },
    ];
    complete(new TextEncoder().encode(source));
    expect((await reading).map((node) => node.label)).toEqual(['New']);
  });

  it('ignores an unrelated open editor and reads only the selected file', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    host.textDocuments = [
      {
        uri: { toString: () => 'file:///workspace/.requests/other.http' },
        getText: () => '### Outside\nDELETE https://example.test/outside',
      },
    ];
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);
    expect(host.readFile).toHaveBeenCalledOnce();
  });

  it('uses open gRPC editor text without reading a stale file', async () => {
    host.readDirectory.mockResolvedValue([['test.grpc', 1]]);
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    host.textDocuments = [
      {
        uri: file.kind === 'file' ? file.uri : { toString: () => '' },
        getText: () => '### Unsaved\nGRPC localhost:50051/example.Echo/Say\n\n{}',
      },
    ];
    const [child] = await provider.getChildren(file);
    expect(child.label).toBe('Unsaved');
    expect(child.toTreeItem().command).toMatchObject({ command: 'reqit.sendGrpcRequest' });
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it('refreshes on document edits and close so disk and editor views do not diverge', () => {
    host.onDidChangeTextDocument.mockReturnValue({ dispose() {} });
    host.onDidCloseTextDocument.mockReturnValue({ dispose() {} });
    host.createTreeView.mockReturnValue({});
    const subscriptions: { dispose(): void }[] = [];
    activate({ subscriptions } as unknown as ExtensionContext);
    const onChange = host.onDidChangeTextDocument.mock.calls[0]?.[0];
    const onClose = host.onDidCloseTextDocument.mock.calls[0]?.[0];
    expect(onChange).toBeTypeOf('function');
    expect(onClose).toBeTypeOf('function');
    const uri = { path: '/workspace/.requests/items.http', scheme: 'file', authority: '' };
    host.fire.mockClear();
    onChange({ document: { uri }, contentChanges: [{}] });
    onClose({ uri });
    expect(host.fire).toHaveBeenCalledTimes(2);
    host.fire.mockClear();
    onChange({ document: { uri }, contentChanges: [] });
    for (const path of [
      '/workspace/other.http',
      '/workspace/.requests-other/items.http',
      '/workspace/.requests/notes.txt',
      '/other/.requests/items.http',
    ]) {
      onChange({ document: { uri: { ...uri, path } }, contentChanges: [{}] });
      onClose({ uri: { ...uri, path } });
    }
    onClose({ uri: { ...uri, scheme: 'other' } });
    onClose({ uri: { ...uri, authority: 'other' } });
    expect(host.fire).not.toHaveBeenCalled();
    expect(subscriptions).toContain(host.onDidChangeTextDocument.mock.results[0].value);
    expect(subscriptions).toContain(host.onDidCloseTextDocument.mock.results[0].value);
  });
});

describe('request explorer symlink discovery', () => {
  it('does not discover symlinked file and folder entries', async () => {
    host.readDirectory.mockResolvedValue([
      ['link.http', 1 | 64],
      ['link-folder', 2 | 64],
      ['real.http', 1],
    ]);
    const provider = new RequestsTreeProvider();
    expect((await provider.getChildren()).map((node) => node.label)).toEqual(['real.http']);
    expect(host.readFile).not.toHaveBeenCalled();
  });
});

describe('request explorer multi-workspace roots', () => {
  const multiSource = ['### Other', 'PUT https://example.test/other', ''].join(String.fromCharCode(10));

  beforeEach(() => {
    host.workspaceFolders = [
      { name: 'first', path: '/workspace' },
      { name: 'second', path: '/other' },
    ];
    host.readDirectory.mockImplementation(async (uri: { path: string }) =>
      uri.path === '/other/.requests' ? [['other.http', 1]] : [['items.http', 1]],
    );
    host.readFile.mockImplementation(async (uri: { path: string }) =>
      new TextEncoder().encode(
        uri.path === '/other/.requests/other.http' ? multiSource : source,
      ),
    );
  });

  it('groups requests under one user-selected workspace node per root instead of hiding roots', async () => {
    const provider = new RequestsTreeProvider();
    const roots = await provider.getChildren();
    expect(roots.map((node) => node.label)).toEqual(['first', 'second']);

    const firstChildren = await provider.getChildren(roots[0]);
    expect(firstChildren.map((node) => node.label)).toEqual(['items.http']);
    const [firstFile] = firstChildren;
    expect((await provider.getChildren(firstFile)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);

    const secondChildren = await provider.getChildren(roots[1]);
    expect(secondChildren.map((node) => node.label)).toEqual(['other.http']);
    const [secondFile] = secondChildren;
    expect((await provider.getChildren(secondFile)).map((node) => node.label)).toEqual(['Other']);
  });

  it('keeps single-root trees flat so existing root behavior is unchanged', async () => {
    host.workspaceFolders = [{ name: 'first', path: '/workspace' }];
    const provider = new RequestsTreeProvider();
    const children = await provider.getChildren();
    expect(children.map((node) => node.label)).toEqual(['items.http']);
  });

  it('shows every root guidance without listing any unapproved path', async () => {
    host.workspaceFolders = [];
    const provider = new RequestsTreeProvider();
    const children = await provider.getChildren();
    expect(children.map((node) => node.label)).toEqual([
      'Open a workspace folder, then run "Reqit: Init Workspace"',
    ]);
    expect(host.readDirectory).not.toHaveBeenCalled();
  });

  it('rejects stale tree nodes when their workspace root is removed', async () => {
    const provider = new RequestsTreeProvider();
    const roots = await provider.getChildren();
    const files = await provider.getChildren(roots[1]);
    host.workspaceFolders = [{ name: 'first', path: '/workspace' }];
    host.readDirectory.mockClear();
    host.readFile.mockClear();
    expect(await provider.getChildren(roots[1])).toEqual([]);
    expect(await provider.getChildren(files[0])).toEqual([]);
    expect(host.readDirectory).not.toHaveBeenCalled();
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it('starts watching roots added after activation and stops watching removed roots', () => {
    host.onDidChangeWorkspaceFolders.mockReturnValue({ dispose() {} });
    host.createTreeView.mockReturnValue({});
    const watchers: { dispose: ReturnType<typeof vi.fn> }[] = [];
    host.createFileSystemWatcher.mockImplementation(() => {
      const watcher = {
        onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose: vi.fn(),
      };
      watchers.push(watcher);
      return watcher;
    });
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    expect(host.createFileSystemWatcher).toHaveBeenCalledTimes(2);
    const onFolders = host.onDidChangeWorkspaceFolders.mock.calls[0]?.[0];
    host.workspaceFolders = [{ name: 'second', path: '/other' }, { name: 'third', path: '/third' }];
    onFolders();
    expect(watchers[0].dispose).toHaveBeenCalledOnce();
    expect(watchers[1].dispose).not.toHaveBeenCalled();
    expect(host.createFileSystemWatcher.mock.calls.map(([pattern]) => pattern.base)).toEqual([
      '/workspace', '/other', '/third',
    ]);
  });

  it('warns once when external change hits a dirty request editor and opens that editor on review', async () => {
    const watchers: { change?: (uri: { path: string; scheme: string; authority: string; toString(): string }) => void; deletion?: (uri: { path: string; scheme: string; authority: string; toString(): string }) => void }[] = [];
    host.createFileSystemWatcher.mockImplementation(() => {
      const watcher: (typeof watchers)[number] = {};
      watchers.push(watcher);
      return {
        onDidCreate() {},
        onDidChange(callback: typeof watcher.change) { watcher.change = callback; },
        onDidDelete(callback: typeof watcher.deletion) { watcher.deletion = callback; },
        dispose() {},
      };
    });
    host.createTreeView.mockReturnValue({});
    host.showWarningMessage.mockResolvedValue('Review Editor');
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const uri = { path: '/other/.requests/other.http', scheme: 'file', authority: '', toString: () => 'file:///other/.requests/other.http' };
    const document = { uri, isDirty: true, getText: () => source };
    host.textDocuments = [document];
    watchers[1].change!(uri);
    watchers[1].change!(uri);
    await vi.waitFor(() => expect(host.showWarningMessage).toHaveBeenCalledTimes(1));
    expect(host.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('unsaved'), { modal: true }, 'Review Editor',
    );
    await vi.waitFor(() => expect(host.showTextDocument).toHaveBeenCalledWith(document));
    const onClose = host.onDidCloseTextDocument.mock.calls[0]?.[0];
    onClose(document);
    watchers[1].change!(uri);
    expect(host.showWarningMessage).toHaveBeenCalledTimes(2);
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('warns when an external create replaces a missing request while its editor has unsaved edits', () => {
    let created!: (uri: { path: string; scheme: string; authority: string; toString(): string }) => void;
    host.createFileSystemWatcher.mockImplementation(() => ({
      onDidCreate(callback: typeof created) { created = callback; },
      onDidChange() {},
      onDidDelete() {},
      dispose() {},
    }));
    host.createTreeView.mockReturnValue({});
    host.showWarningMessage.mockResolvedValue(undefined);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const uri = { path: '/other/.requests/other.http', scheme: 'file', authority: '', toString: () => 'file:///other/.requests/other.http' };
    host.textDocuments = [{ uri, isDirty: true, getText: () => source }];
    created(uri);
    created(uri);
    expect(host.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(host.readFile).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('ignores clean/outside files, rewarns after clean transition, and handles deletion without opening disk bytes', async () => {
    let changed!: (uri: { path: string; scheme: string; authority: string; toString(): string }) => void;
    let deleted!: typeof changed;
    host.createFileSystemWatcher.mockImplementation(() => ({
      onDidCreate() {},
      onDidChange(callback: typeof changed) { changed = callback; },
      onDidDelete(callback: typeof changed) { deleted = callback; },
      dispose() {},
    }));
    host.createTreeView.mockReturnValue({});
    host.showWarningMessage.mockResolvedValue(undefined);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const uri = { path: '/other/.requests/other.http', scheme: 'file', authority: '', toString: () => 'file:///other/.requests/other.http' };
    const document = { uri, isDirty: false, getText: () => source };
    host.textDocuments = [document];
    changed(uri);
    changed({ ...uri, path: '/outside/.requests/other.http', toString: () => 'file:///outside/.requests/other.http' });
    expect(host.showWarningMessage).not.toHaveBeenCalled();
    document.isDirty = true;
    deleted(uri);
    expect(host.showWarningMessage).toHaveBeenCalledTimes(1);
    document.isDirty = false;
    changed(uri);
    document.isDirty = true;
    changed(uri);
    expect(host.showWarningMessage).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(host.showWarningMessage).toHaveBeenCalledTimes(2));
    expect(host.readFile).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('refreshes the tree when any approved root changes on disk', () => {
    host.createFileSystemWatcher.mockClear();
    host.onDidChangeTextDocument.mockReturnValue({ dispose() {} });
    host.onDidCloseTextDocument.mockReturnValue({ dispose() {} });
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    // One watcher per approved workspace root, never for unapproved paths.
    const watched = host.createFileSystemWatcher.mock.calls.map(
      ([pattern]) => pattern.base,
    );
    expect(watched).toEqual(['/workspace', '/other']);
    const onChange = host.onDidChangeTextDocument.mock.calls[0]?.[0];
    host.fire.mockClear();
    onChange({
      document: { uri: { path: '/other/.requests/other.http', scheme: 'file', authority: '' } },
      contentChanges: [{}],
    });
    expect(host.fire).toHaveBeenCalledTimes(1);
    host.fire.mockClear();
    onChange({
      document: { uri: { path: '/outside/.requests/x.http', scheme: 'file', authority: '' } },
      contentChanges: [{}],
    });
    expect(host.fire).not.toHaveBeenCalled();
  });
});

describe('request explorer text search', () => {
  it('matches literal text only in its own request section and composes with method and tag', async () => {
    host.readFile.mockResolvedValue(new TextEncoder().encode([
      '### A', '# @tag smoke', 'GET https://example.test/a', 'X-Note: needle', '',
      '### B', '# @tag smoke', 'POST https://example.test/b', 'X-Note: other', '',
      '### C', '# @tag regression', 'POST https://example.test/c', '', 'needle', '',
      '### D', 'GET https://example.test/d', 'X-Note: other', '',
    ].join('\n')));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const all = await provider.getChildren(file);
    provider.setTextFilter('NeEdLe');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['A', 'C']);
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['C']);
    provider.setTagFilter('smoke');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['No requests match current filters']);
    provider.setTagFilter('');
    expect((await provider.getChildren(file))[0].toTreeItem().command).toEqual(all[2].toTreeItem().command);
    expect(host.readDirectory).toHaveBeenCalledTimes(1);
  });

  it('matches gRPC section text without crossing into adjacent requests', async () => {
    host.readDirectory.mockResolvedValue([['echo.grpc', 1]]);
    host.readFile.mockResolvedValue(new TextEncoder().encode([
      '### First', 'GRPC localhost:50051/echo.Service/Say', '', '{"message":"needle"}',
      '### Second', 'GRPC localhost:50051/echo.Service/Ping', '', '{"message":"other"}',
    ].join('\n')));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTextFilter('needle');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['First']);
    provider.setTextFilter('absent');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['No requests match the active text search']);
  });

  it('rejects invalid and oversized input without clearing an active filter', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTextFilter('items');
    host.fire.mockClear();
    for (const input of [null, 1, {}, ['items'], 'x'.repeat(129)]) {
      expect(provider.setTextFilter(input)).toBe(false);
    }
    expect(host.fire).not.toHaveBeenCalled();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List', 'Create']);
  });

  it('keeps folder discovery lazy and reads current selection after a pending file read', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTextFilter('list');
    expect(host.readFile).not.toHaveBeenCalled();
    let finish!: (value: Uint8Array) => void;
    host.readFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const reading = provider.getChildren(file);
    provider.setTextFilter('post');
    finish(new TextEncoder().encode(source));
    // The search targets section text, not the preceding ### name line.
    expect((await reading).map((node) => node.label)).toEqual(['Create']);
  });

  it('refuses oversized source text instead of scanning it or claiming no matches', async () => {
    host.readFile.mockResolvedValue(new TextEncoder().encode(
      `### Large\nPOST https://example.test/a\n\n${'x'.repeat(1_048_577)}needle`,
    ));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTextFilter('needle');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'File too large for text search',
    ]);
    // Rejection must happen before any parse, not merely before the scan.
    expect(parserSpy.parseHttpFile).not.toHaveBeenCalled();
  });

  it('accepts text search at the exact source-length bound', async () => {
    const prefix = '### Exact\nPOST https://example.test/a\n\nneedle';
    const atBound = prefix + 'x'.repeat(1_048_576 - prefix.length);
    expect(atBound.length).toBe(1_048_576);
    host.readFile.mockResolvedValue(new TextEncoder().encode(atBound));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTextFilter('needle');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Exact']);
    expect(parserSpy.parseHttpFile).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale text-search prompt completion after a newer prompt', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByText',
    )![1];
    let first!: (value: string | undefined) => void;
    host.showInputBox.mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }));
    const firstRun = run();
    host.showInputBox.mockResolvedValueOnce('newest');
    await run();
    first('stale');
    await firstRun;
    expect(view.description).toBe('Text search active');
    // Newest query remains active: re-entering it does not fire a refresh.
    host.fire.mockClear();
    host.showInputBox.mockResolvedValueOnce('newest');
    await run();
    expect(host.fire).not.toHaveBeenCalled();
  });

  it('uses masked input, never echoes query, and preserves filter on Escape', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.searchRequestsByText');
    expect(command).toBeDefined();
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.searchRequestsByText', when: 'view == reqit.requests', group: 'navigation',
    });
    const run: () => Promise<void> = command![1];
    host.showInputBox.mockImplementationOnce(async (options: {
      password: boolean; validateInput: (s: string) => string | undefined;
    }) => {
      expect(options.password).toBe(true);
      expect(options.validateInput('x'.repeat(129))).toBeDefined();
      return 'private-key-needle';
    });
    await run();
    expect(view.description).toBe('Text search active');
    expect(view.description).not.toContain('private-key-needle');
    host.showInputBox.mockResolvedValueOnce(undefined);
    await run();
    expect(view.description).toBe('Text search active');
    host.showInputBox.mockResolvedValueOnce('');
    await run();
    expect(view.description).toBeUndefined();
  });
});

describe('request explorer tag filter', () => {
  it('filters parsed HTTP requests by exact tag token while preserving original send anchors', async () => {
    host.readFile.mockResolvedValue(new TextEncoder().encode([
      '### A', '# @tag smoke, regression', 'GET https://example.test/a', '',
      '### B', '# @tag smoketest', 'POST https://example.test/b', '',
      '### C', '# @tag SMOKE', 'POST https://example.test/c', '',
      '### D', 'GET https://example.test/smoke', '',
    ].join('\n')));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const all = await provider.getChildren(file);
    provider.setTagFilter(' SmOkE ');
    const matches = await provider.getChildren(file);
    expect(matches.map((node) => node.label)).toEqual(['A', 'C']);
    expect(matches.map((node) => node.toTreeItem().command)).toEqual([
      all[0].toTreeItem().command, all[2].toTreeItem().command,
    ]);
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['C']);
    provider.setNameFilter('a');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['No requests match current filters']);
    provider.setNameFilter('');
    provider.setTagFilter('');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['B', 'C']);
  });

  it('ignores invalid and oversized tag filters before preprocessing', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setTagFilter('smoke');
    host.fire.mockClear();
    for (const input of [null, 1, {}, ['smoke'], 'x'.repeat(129), 'bad,tag']) {
      expect(provider.setTagFilter(input)).toBe(false);
    }
    expect(host.fire).not.toHaveBeenCalled();
    expect((await provider.getChildren(file))[0].kind).toBe('message');
  });

  it('does not match gRPC targets or private headers and leaves files lazy', async () => {
    host.readDirectory.mockResolvedValue([['echo.grpc', 1], ['a.http', 1]]);
    host.readFile.mockImplementation(async (uri: { path: string }) => new TextEncoder().encode(
      uri.path.endsWith('.grpc')
        ? 'GRPC smoke.example:50051/echo.Service/Smoke\n\n{}'
        : '### A\nGET https://example.test/smoke\nX-Tag: smoke\n\nsmoke',
    ));
    const provider = new RequestsTreeProvider();
    provider.setTagFilter('smoke');
    const [http, grpc] = await provider.getChildren();
    expect(host.readFile).not.toHaveBeenCalled();
    expect((await provider.getChildren(http))[0].kind).toBe('message');
    expect((await provider.getChildren(grpc))[0].kind).toBe('message');
  });

  it('activates a bounded private tag prompt and never displays search text', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.searchRequestsByTag');
    expect(command).toBeDefined();
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.searchRequestsByTag', when: 'view == reqit.requests', group: 'navigation',
    });
    const run: () => Promise<void> = command![1];
    host.showInputBox.mockImplementationOnce(async (options: {
      password: boolean; validateInput: (s: string) => string | undefined;
    }) => {
      expect(options.password).toBe(true);
      expect(options.validateInput('x'.repeat(129))).toBeDefined();
      expect(options.validateInput('bad,tag')).toBeDefined();
      return 'smoke';
    });
    await run();
    expect(view.description).toBe('Tag search active');
    expect(view.description).not.toContain('smoke');
    host.showInputBox.mockResolvedValueOnce(undefined);
    await run();
    expect(view.description).toBe('Tag search active');
    host.showInputBox.mockResolvedValueOnce('');
    await run();
    expect(view.description).toBeUndefined();
  });
});

describe('request explorer method filter', () => {
  it('All methods restores request order and removes the filter indicator; Escape keeps it', async () => {
    const view = { description: undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.filterRequests',
    )![1];
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const original = (await provider.getChildren(file)).map((node) => node.toTreeItem().command);
    host.showQuickPick.mockImplementationOnce(async (items: { label: string }[]) =>
      items.find((item) => item.label === 'POST'),
    );
    await run();
    host.fire.mockClear();
    host.showQuickPick.mockResolvedValueOnce(undefined);
    await run();
    expect(host.fire).not.toHaveBeenCalled();
    expect(view.description).toBe('Method: POST');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Create']);
    host.showQuickPick.mockImplementationOnce(async (items: { label: string }[]) => items[0]);
    await run();
    expect(view.description).toBeUndefined();
    expect((await provider.getChildren(file)).map((node) => node.toTreeItem().command)).toEqual(
      original,
    );
    expect(
      host.showQuickPick.mock.calls[0][0].map((item: { label: string }) => item.label),
    ).toEqual([
      'All methods',
      'GET',
      'POST',
      'PUT',
      'DELETE',
      'PATCH',
      'HEAD',
      'OPTIONS',
      'TRACE',
      'GRPC',
    ]);
  });

  it('keeps folders and files visible without eagerly reading any file', async () => {
    host.readDirectory.mockResolvedValue([
      ['nested', 2],
      ['items.http', 1],
      ['echo.grpc', 1],
    ]);
    const provider = new RequestsTreeProvider();
    const original = await provider.getChildren();
    provider.setMethodFilter('POST');
    const filtered = await provider.getChildren();
    expect(filtered.map((node) => node.label)).toEqual(original.map((node) => node.label));
    const nested = await provider.getChildren(filtered[0]);
    expect(nested.map((node) => node.label)).toEqual(['nested', 'echo.grpc', 'items.http']);
    expect(host.readFile).not.toHaveBeenCalled();
  });

  it('preserves GRPC send targets when selected and excludes them for HTTP filters', async () => {
    host.readDirectory.mockResolvedValue([['echo.grpc', 1]]);
    host.readFile.mockResolvedValue(
      new TextEncoder().encode('GRPC localhost:50051/echo.v1.Echo/Say\n\n{}'),
    );
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const original = await provider.getChildren(file);
    provider.setMethodFilter('GET');
    expect((await provider.getChildren(file))[0].kind).toBe('message');
    provider.setMethodFilter('GRPC');
    const filtered = await provider.getChildren(file);
    expect(filtered.map((node) => node.toTreeItem().command)).toEqual(
      original.map((node) => node.toTreeItem().command),
    );
    expect(filtered[0].toTreeItem().command).toMatchObject({ command: 'reqit.sendGrpcRequest' });
  });

  it('does not display HTTP requests when GRPC is selected', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setMethodFilter('GRPC');
    expect((await provider.getChildren(file))[0].kind).toBe('message');
  });

  it('uses the latest method selection when a file read finishes late', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    let finish!: (bytes: Uint8Array) => void;
    host.readFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    provider.setMethodFilter('GET');
    const reading = provider.getChildren(file);
    provider.setMethodFilter('POST');
    finish(new TextEncoder().encode(source));
    expect((await reading).map((node) => node.label)).toEqual(['Create']);
  });

  it('refresh retains the filter and reparses changed source without caching bodies', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Create']);
    host.readFile.mockResolvedValue(
      new TextEncoder().encode('### Replacement\nPOST https://example.test/new'),
    );
    provider.refresh();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Replacement']);
  });

  it('does not misreport failed or empty file reads as a filter mismatch', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setMethodFilter('GET');
    host.readFile.mockRejectedValueOnce(new Error('private path must not be reflected'));
    expect(await provider.getChildren(file)).toEqual([]);
    host.readFile.mockResolvedValueOnce(new Uint8Array());
    expect(await provider.getChildren(file)).toEqual([]);
  });

  it('does not let an older picker completion overwrite a newer selection', async () => {
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.filterRequests',
    )![1];
    let finishOld!: () => void;
    host.showQuickPick.mockImplementationOnce(
      (items: { label: string }[]) =>
        new Promise((resolve) => {
          finishOld = () => resolve(items.find((item) => item.label === 'POST'));
        }),
    );
    const oldRun = run();
    host.showQuickPick.mockImplementationOnce(async (items: { label: string }[]) =>
      items.find((item) => item.label === 'GET'),
    );
    await run();
    finishOld();
    await oldRun;
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List']);
    expect(host.createTreeView.mock.results[0].value.description).toBe('Method: GET');
  });

  it('explains when a parsed file contains no matching requests', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setMethodFilter('DELETE');
    const nodes = await provider.getChildren(file);
    expect(nodes.map((node) => node.label)).toEqual(['No requests match the method filter']);
    expect(nodes[0].kind).toBe('message');
    expect(nodes[0].toTreeItem().command).toBeUndefined();
  });

  it('exposes the filter in both the command palette and request-view toolbar', () => {
    expect(manifest.contributes.commands).toContainEqual({
      command: 'reqit.filterRequests',
      title: 'Reqit: Filter Requests by Method',
      category: 'Reqit',
      icon: '$(filter)',
    });
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.filterRequests',
      when: 'view == reqit.requests',
      group: 'navigation',
    });
  });

  it('activation registers a picker that filters the live explorer provider', async () => {
    const view = { description: undefined };
    host.createTreeView.mockReturnValue(view);
    host.showQuickPick.mockImplementation(async (items) =>
      items.find((item: { label: string }) => item.label === 'POST'),
    );
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.filterRequests',
    );
    expect(command).toBeDefined();
    await command![1]();
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Create']);
    expect(view.description).toBe('Method: POST');
    expect(host.showQuickPick.mock.calls[0][1]).toMatchObject({
      title: 'Filter requests by method',
      canPickMany: false,
    });
  });

  it('ignores invalid boundary values rather than hiding every request', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setMethodFilter('GET');
    host.fire.mockClear();
    for (const input of ['get', 'ALL', 'secret-value', '', null, {}, ['POST'], 1]) {
      provider.setMethodFilter(input);
      expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List']);
    }
    expect(host.fire).not.toHaveBeenCalled();
  });

  it('filters parsed children without changing the surviving send target', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const all = await provider.getChildren(file);
    const original = all[1].toTreeItem().command;

    provider.setMethodFilter('POST');
    const filtered = await provider.getChildren(file);

    expect(filtered.map((node) => node.label)).toEqual(['Create']);
    expect(filtered[0].toTreeItem().command).toEqual(original);
    expect(original).toMatchObject({
      command: 'reqit.sendRequest',
      arguments: [{ documentUri: 'file:///workspace/.requests/items.http', requestLineIndex: 4 }],
    });
    expect(host.fire).toHaveBeenCalledWith(undefined);
  });

  it('searches literal case-insensitive substrings over explicit names only', async () => {
    host.readFile.mockResolvedValue(
      new TextEncoder().encode(
        'GET https://example.test/list\n\n### [Prod].*? Ping+\nPOST https://example.test/items\n\n{}\n',
      ),
    );
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setNameFilter('.*? ping+');
    const nodes = await provider.getChildren(file);
    expect(nodes.map((node) => node.label)).toEqual(['[Prod].*? Ping+']);
  });

  it('does not match URL/body/header sentinels on explicitly named HTTP/GRPC requests', async () => {
    const sentinel = 'nameonlysentinel';
    const httpSource = [
      '### Named Alpha',
      `POST https://example.test/items/${sentinel}`,
      `x-sentinel: ${sentinel}`,
      '',
      `{"token":"${sentinel}"}`,
      '',
    ].join('\n');
    const grpcSource = [
      '### Named Beta',
      `GRPC localhost:50051/echo.v1.Echo/Method${sentinel}`,
      `x-sentinel: ${sentinel}`,
      '',
      `{"token":"${sentinel}"}`,
      '',
    ].join('\n');
    expect(httpSource).toContain(sentinel);
    expect(grpcSource).toContain(sentinel);

    host.readDirectory.mockResolvedValue([
      ['named.http', 1],
      ['named.grpc', 1],
    ]);
    host.readFile.mockImplementation(async (uri: { path: string }) => {
      if (uri.path.endsWith('/named.http')) {
        return new TextEncoder().encode(httpSource);
      }
      return new TextEncoder().encode(grpcSource);
    });

    const provider = new RequestsTreeProvider();
    const [grpcFile, httpFile] = await provider.getChildren();
    provider.setNameFilter(sentinel);
    const grpcNodes = await provider.getChildren(grpcFile);
    const httpNodes = await provider.getChildren(httpFile);
    expect(grpcNodes.map((node) => node.label)).toEqual([
      'No requests match the active name search',
    ]);
    expect(grpcNodes[0].kind).toBe('message');
    expect(httpNodes.map((node) => node.label)).toEqual([
      'No requests match the active name search',
    ]);
    expect(httpNodes[0].kind).toBe('message');
  });

  it('excludes unnamed HTTP/GRPC fallback labels from name search results', async () => {
    host.readDirectory.mockResolvedValue([
      ['named.http', 1],
      ['named.grpc', 1],
    ]);
    host.readFile.mockImplementation(async (uri: { path: string }) => {
      if (uri.path.endsWith('/named.http')) {
        return new TextEncoder().encode(
          'GET https://example.test/echo\n\n### Named Create\nPOST https://example.test/items\n\n{}\n',
        );
      }
      return new TextEncoder().encode(
        'GRPC localhost:50051/echo.v1.Echo/Say\n\n{}\n\n### Echo Named\nGRPC localhost:50051/echo.v1.Echo/Ping\n\n{}\n',
      );
    });
    const provider = new RequestsTreeProvider();
    const [grpcFile, httpFile] = await provider.getChildren();
    provider.setNameFilter('echo');
    const grpcNodes = await provider.getChildren(grpcFile);
    const httpNodes = await provider.getChildren(httpFile);
    expect(grpcNodes.map((node) => node.label)).toEqual(['Echo Named']);
    expect(httpNodes[0].kind).toBe('message');
  });

  it('applies name and method filters together and keeps send anchors stable', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const original = (await provider.getChildren(file))[1].toTreeItem().command;

    provider.setNameFilter('cre');
    provider.setMethodFilter('POST');
    const intersecting = await provider.getChildren(file);
    expect(intersecting.map((node) => node.label)).toEqual(['Create']);
    expect(intersecting[0].toTreeItem().command).toEqual(original);

    provider.setMethodFilter('GET');
    const disjoint = await provider.getChildren(file);
    expect(disjoint.map((node) => node.label)).toEqual(['No requests match current filters']);
    expect(disjoint[0].kind).toBe('message');
    expect(disjoint[0].toTreeItem().command).toBeUndefined();
  });

  it('uses the latest name filter when a file read finishes late', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    let finish!: (bytes: Uint8Array) => void;
    host.readFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    provider.setNameFilter('list');
    const reading = provider.getChildren(file);
    provider.setNameFilter('create');
    finish(new TextEncoder().encode(source));
    expect((await reading).map((node) => node.label)).toEqual(['Create']);
  });

  it('ignores invalid name-filter boundary values before preprocessing', async () => {
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setNameFilter('list');
    host.fire.mockClear();
    for (const input of [
      null,
      {},
      ['list'],
      1,
      true,
      'x'.repeat(REQUEST_NAME_SEARCH_MAX_LENGTH + 1),
    ]) {
      provider.setNameFilter(input);
      expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List']);
    }
    expect(host.fire).not.toHaveBeenCalled();
  });

  it('exposes the name search command in both command palette and request-view toolbar', () => {
    expect(manifest.contributes.commands).toContainEqual({
      command: 'reqit.searchRequestsByName',
      title: 'Reqit: Search Requests by Name',
      category: 'Reqit',
      icon: '$(search)',
    });
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.searchRequestsByName',
      when: 'view == reqit.requests',
      group: 'navigation',
    });
  });

  it('activation wires native input -> parser-backed name search with bounded validation', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    host.showInputBox.mockImplementationOnce(
      async (options: { validateInput?: (value: string) => string | undefined }) => {
        expect(options.title).toBe('Search requests by name');
        expect(options.placeHolder).toBe(
          'Case-insensitive literal match on ### request names (empty clears)',
        );
        expect(await options.validateInput?.('ok')).toBeUndefined();
        expect(await options.validateInput?.('x'.repeat(REQUEST_NAME_SEARCH_MAX_LENGTH + 1))).toBe(
          `Name search must be ${REQUEST_NAME_SEARCH_MAX_LENGTH} characters or fewer.`,
        );
        return 'cre';
      },
    );
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByName',
    )![1];
    await run();
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Create']);
    expect(view.description).toBe('Name search active');
    expect(view.description).not.toContain('cre');
  });

  it('empty search clears while Escape preserves the existing name filter', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByName',
    )![1];
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    host.showInputBox.mockResolvedValueOnce('list');
    await run();
    host.fire.mockClear();
    host.showInputBox.mockResolvedValueOnce(undefined);
    await run();
    expect(host.fire).not.toHaveBeenCalled();
    expect(view.description).toBe('Name search active');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['List']);
    host.showInputBox.mockResolvedValueOnce('');
    await run();
    expect(view.description).toBeUndefined();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);
  });

  it('does not let an older search prompt completion overwrite a newer one', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const run: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByName',
    )![1];
    let finishOld!: () => void;
    host.showInputBox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = () => resolve('list');
        }),
    );
    const oldRun = run();
    host.showInputBox.mockResolvedValueOnce('cre');
    await run();
    finishOld();
    await oldRun;
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Create']);
    expect(view.description).toBe('Name search active');
  });

  it('keeps credential-bearing URLs out of request labels and tooltips while retaining send anchors', async () => {
    const sentinel = 'sensitive-url-secret';
    const raw = [
      `GET https://user:${sentinel}@example.test/items?token=${sentinel}`,
      '',
      '### Named',
      `POST https://example.test/items?key=${sentinel}`,
    ].join('\n');
    expect(raw).toContain(sentinel);
    host.readFile.mockResolvedValue(new TextEncoder().encode(raw));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const nodes = await provider.getChildren(file);
    expect(nodes).toHaveLength(2);
    for (const node of nodes) {
      const item = node.toTreeItem();
      expect(`${item.label} ${item.tooltip ?? ''} ${item.description ?? ''}`).not.toContain(
        sentinel,
      );
      expect(item.command).toMatchObject({ command: 'reqit.sendRequest' });
      expect(item.command?.arguments?.[0]).toMatchObject({
        requestLineIndex: node.kind === 'request' ? node.request.requestLineIndex : undefined,
      });
    }
    expect(nodes.map((node) => node.label)).toEqual(['GET request', 'Named']);
    expect(nodes[0].kind === 'request' && nodes[0].request.url).toBe(
      `https://user:${sentinel}@example.test/items?token=${sentinel}`,
    );
    provider.setUrlFilter('items');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'GET request',
      'Named',
    ]);
  });

  it('filters by literal URL text and composes with name and method without changing send targets', async () => {
    host.readFile.mockResolvedValue(
      new TextEncoder().encode(
        [
          '### Alpha',
          'GET https://example.test/sentinel?token=private',
          '',
          '### Beta sentinel',
          'POST https://example.test/other',
          '',
          '### Gamma',
          'POST https://example.test/SENTINEL',
          '',
        ].join('\n'),
      ),
    );
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    const all = await provider.getChildren(file);
    provider.setUrlFilter('sentinel');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'Alpha',
      'Gamma',
    ]);
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((node) => node.toTreeItem().command)).toEqual([
      all[2].toTreeItem().command,
    ]);
    provider.setNameFilter('alpha');
    const disjoint = await provider.getChildren(file);
    expect(disjoint.map((node) => node.label)).toEqual(['No requests match current filters']);
    expect(disjoint[0].toTreeItem().command).toBeUndefined();
    provider.setMethodFilter(undefined);
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Alpha']);
    provider.setUrlFilter('');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual(['Alpha']);
  });

  it('searches only literal URLs, not names, headers, bodies or expanded variables', async () => {
    const sentinel = 'urlonlysentinel';
    const raw = `### ${sentinel}\nPOST https://example.test/{{endpoint}}\nx-search: ${sentinel}\n\n{"search":"${sentinel}"}`;
    expect(raw).toContain(sentinel);
    host.readFile.mockResolvedValue(new TextEncoder().encode(raw));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    provider.setUrlFilter(sentinel);
    expect((await provider.getChildren(file))[0].kind).toBe('message');
    provider.setUrlFilter('{{endpoint}}');
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([sentinel]);
  });

  it('keeps URL search HTTP-only and ignores invalid or oversized input without reflecting it', async () => {
    host.readDirectory.mockResolvedValue([
      ['echo.grpc', 1],
      ['items.http', 1],
    ]);
    host.readFile.mockImplementation(async (uri: { path: string }) =>
      new TextEncoder().encode(
        uri.path.endsWith('.grpc') ? 'GRPC example.test:50051/echo.Echo/Say\n\n{}' : source,
      ),
    );
    const provider = new RequestsTreeProvider();
    const [grpc, http] = await provider.getChildren();
    provider.setUrlFilter('example.test');
    expect((await provider.getChildren(grpc)).map((node) => node.label)).toEqual([
      'No requests match the active URL search',
    ]);
    expect((await provider.getChildren(http)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);
    host.fire.mockClear();
    for (const invalid of [null, {}, 10, 'x'.repeat(129)]) provider.setUrlFilter(invalid);
    expect(host.fire).not.toHaveBeenCalled();
    expect((await provider.getChildren(http)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);
  });

  it('activation exposes bounded ephemeral URL search in the request explorer', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByUrl',
    );
    expect(command).toBeDefined();
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.searchRequestsByUrl',
      when: 'view == reqit.requests',
      group: 'navigation',
    });
    const run: () => Promise<void> = command![1];
    host.showInputBox.mockImplementationOnce(
      async (options: { validateInput: (s: string) => string | undefined; password: boolean }) => {
        expect(options.password).toBe(true);
        expect(options.validateInput('x'.repeat(129))).toBeDefined();
        return 'items';
      },
    );
    await run();
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((node) => node.label)).toEqual([
      'List',
      'Create',
    ]);
    expect(view.description).toBe('URL search active');
    expect(view.description).not.toContain('items');
    host.showInputBox.mockResolvedValueOnce(undefined);
    await run();
    expect(view.description).toBe('URL search active');
    host.showInputBox.mockResolvedValueOnce('');
    await run();
    expect(view.description).toBeUndefined();
  });

  it('favorites filter portable directives and composes with method search', async () => {
    host.readFile.mockResolvedValue(new TextEncoder().encode(
      '### Alpha\n# @favorite true\nGET https://example.test/alpha\n\n### Beta\n# @favorite true\nPOST https://example.test/beta\n\n### Gamma\n# @favorite false\nGET https://example.test/gamma\n\n### Delta\n# @favorite trueish\nGET https://example.test/delta\n',
    ));
    const provider = new RequestsTreeProvider();
    const [file] = await provider.getChildren();
    expect(provider.setFavoritesOnly(true)).toBe(true);
    expect((await provider.getChildren(file)).map((n) => n.label)).toEqual(['Alpha', 'Beta']);
    provider.setMethodFilter('POST');
    expect((await provider.getChildren(file)).map((n) => n.label)).toEqual(['Beta']);
    provider.setMethodFilter('DELETE');
    expect((await provider.getChildren(file)).map((n) => n.label)).toEqual(['No requests match current filters']);
    provider.setMethodFilter(undefined);
    expect(provider.setFavoritesOnly(false)).toBe(true);
    expect(await provider.getChildren(file)).toHaveLength(4);
  });

  it('toggles a favorite when the row request still matches the document', async () => {
    const initial = '### Alpha\nGET https://example.test/alpha\n\n### Beta\nPOST https://example.test/beta\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(initial));
    host.createTreeView.mockReturnValue({});
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockImplementation(async (uri: { path: string }) => ({
      uri,
      getText: () => initial,
    }));
    host.applyEdit.mockResolvedValue(true);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [alpha, beta] = await provider.getChildren(file);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.toggleFavoriteRequest');
    expect(command).toBeDefined();
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.toggleFavoriteRequest',
      when: 'view == reqit.requests && (viewItem == reqit.request || viewItem == reqit.request.favorite)',
      group: 'inline',
    });
    await command![1](beta);
    expect(host.applyEdit).toHaveBeenCalledOnce();
    const edit = host.applyEdit.mock.calls[0][0];
    expect(edit.replacements).toHaveLength(1);
    expect(edit.replacements[0]).toMatchObject({
      uri: { path: '/workspace/.requests/items.http' },
      text: '# @favorite true\n',
      range: { startLine: 4, startCharacter: 0, endLine: 4, endCharacter: 0 },
    });
    expect(alpha.toTreeItem().contextValue).toBe('reqit.request');
  });

  it('refuses a stale row whose line index now holds a different request', async () => {
    const initial = '### Alpha\nGET https://example.test/alpha\n\n### Beta\nPOST https://example.test/beta\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(initial));
    host.createTreeView.mockReturnValue({});
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockResolvedValue({
      uri: { path: '/workspace/.requests/items.http' },
      // The user reordered/edited the file: line 4 is now a different request.
      getText: () => '### Alpha\nGET https://example.test/alpha\n\n### Beta\nGET https://example.test/gamma\n',
    });
    host.applyEdit.mockResolvedValue(true);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [, beta] = await provider.getChildren(file);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.toggleFavoriteRequest')!;
    await command[1](beta);
    expect(host.applyEdit).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('changed'),
    );
  });

  it('refuses a row whose file was replaced by a symlink outside the root', async () => {
    const initial = '### Alpha\nGET https://example.test/alpha\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(initial));
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [alpha] = await provider.getChildren(file);
    // The file became a symlink after the row was cached.
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 64 : 2 }));
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.toggleFavoriteRequest')!;
    await command[1](alpha);
    expect(host.openTextDocument).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
  });

  it('refuses a request row under an ancestor directory replaced by a symlink', async () => {
    const initial = '### A\nGET https://example.test/a\n';
    host.readDirectory.mockImplementation(async (uri: { path: string }) =>
      uri.path === '/workspace/.requests'
        ? [['nested', 2]]
        : [['items.http', 1]],
    );
    host.readFile.mockResolvedValue(new TextEncoder().encode(initial));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('items.http') ? 1 : 2 }));
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [folder] = await provider.getChildren();
    const [file] = await provider.getChildren(folder);
    const [row] = await provider.getChildren(file);
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('/nested') ? 66 : 2 }));
    host.openTextDocument.mockRejectedValue(new Error('must not reach document I/O through a symlink'));
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.toggleFavoriteRequest')!;
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
  });

  it('rejects forged row arguments and unrelated workspace paths without writing', async () => {
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.toggleFavoriteRequest');
    expect(command).toBeDefined();
    await command![1]({ uri: { path: '/outside/other.http' }, request: { requestLineIndex: 1 } });
    expect(host.openTextDocument).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('appends a reviewable request through a validated file row, without writing to disk', async () => {
    const prior = '### Old\nGET https://example.test/old\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.openTextDocument.mockResolvedValue({ getText: () => prior, positionAt: () => ({ line: 2, character: 0 }) });
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.createTreeView.mockReturnValue({});
    host.applyEdit.mockResolvedValue(true);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect(manifest.contributes.commands.some((c) => c.command === 'reqit.addRequest')).toBe(true);
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.addRequest', when: 'view == reqit.requests && viewItem == reqit.file', group: 'inline',
    });
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.addRequest');
    expect(command).toBeDefined();
    await command![1](file);
    expect(host.applyEdit).toHaveBeenCalledOnce();
    expect(host.applyEdit.mock.calls[0][0].replacements[0]).toMatchObject({
      uri: { path: '/workspace/.requests/items.http' },
      text: '\n### New Request\nGET {{baseUrl}}/\n',
      range: { startLine: 2, startCharacter: 0, endLine: 2, endCharacter: 0 },
    });
  });

  it('duplicates a named HTTP row using one undoable edit, preserving only its section', async () => {
    const prior = '### Old\r\nGET https://example.test/old\r\n\r\n### Next\r\nPOST https://example.test/next\r\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockResolvedValue({ version: 1, getText: () => prior, positionAt: (offset: number) => {
      const lines = prior.slice(0, offset).split('\n');
      return { line: lines.length - 1, character: lines.at(-1)!.length };
    } });
    host.applyEdit.mockResolvedValue(true);
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.duplicateRequest', when: 'view == reqit.requests && (viewItem == reqit.request || viewItem == reqit.request.favorite)', group: 'inline',
    });
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.duplicateRequest');
    expect(command).toBeDefined();
    await command![1](row);
    expect(host.applyEdit).toHaveBeenCalledOnce();
    expect(host.applyEdit.mock.calls[0][0].replacements).toEqual([{
      uri: expect.objectContaining({ path: '/workspace/.requests/items.http' }),
      range: { startLine: 3, startCharacter: 0, endLine: 3, endCharacter: 0 },
      text: '### Old Copy\r\nGET https://example.test/old\r\n\r\n',
    }]);
  });

  it('rejects forged, stale, symlinked and version-changed duplicate rows without edits', async () => {
    const prior = '### Old\nGET /old\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.duplicateRequest')!;
    await command[1]({ kind: 'request', uri: row.uri, request: row.request });
    expect(host.openTextDocument).not.toHaveBeenCalled();
    host.stat.mockResolvedValueOnce({ type: 64 });
    await command[1](row);
    expect(host.openTextDocument).not.toHaveBeenCalled();
    host.openTextDocument.mockResolvedValueOnce({ version: 1, getText: () => prior.replace('/old', '/changed') });
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    const doc = { version: 1, getText: () => { doc.version = 2; return prior; } };
    host.openTextDocument.mockResolvedValueOnce(doc);
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('deletes a confirmed named request with one undoable edit and no saved rewrite', async () => {
    const prior = '### Old\r\nGET /old\r\n### Next\r\nGET /next\r\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockResolvedValue({ version: 1, getText: () => prior, positionAt: (offset: number) => {
      const lines = prior.slice(0, offset).split('\n');
      return { line: lines.length - 1, character: lines.at(-1)!.length };
    } });
    host.showWarningMessage.mockResolvedValueOnce('Delete');
    host.applyEdit.mockResolvedValue(true);
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.deleteRequest', when: 'view == reqit.requests && (viewItem == reqit.request || viewItem == reqit.request.favorite)', group: 'inline',
    });
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.deleteRequest')!;
    await command[1](row);
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('Old'), { modal: true }, 'Delete');
    expect(host.applyEdit).toHaveBeenCalledOnce();
    expect(host.applyEdit.mock.calls[0][0].deletions).toEqual([{
      uri: expect.objectContaining({ path: '/workspace/.requests/items.http' }),
      range: { startLine: 0, startCharacter: 0, endLine: 2, endCharacter: 0 },
    }]);
  });

  it('refuses canceled, forged, stale and symlinked deletion without editing', async () => {
    const prior = '### Old\nGET /old\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.deleteRequest')!;
    await command[1]({ kind: 'request', uri: row.uri, request: row.request });
    expect(host.showWarningMessage).toHaveBeenCalledWith('Reqit: only named HTTP requests in the Reqit explorer can be deleted.');
    host.showWarningMessage.mockClear();
    host.stat.mockResolvedValueOnce({ type: 64 });
    await command[1](row);
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('symbolic link'));
    host.showWarningMessage.mockClear();
    host.showWarningMessage.mockResolvedValueOnce(undefined);
    await command[1](row);
    expect(host.openTextDocument).not.toHaveBeenCalled();
    host.showWarningMessage.mockResolvedValueOnce('Delete');
    host.openTextDocument.mockResolvedValueOnce({ version: 1, getText: () => prior.replace('/old', '/changed') });
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    // Non-semantic comments must not disappear under a stale explorer row either.
    host.showWarningMessage.mockResolvedValueOnce('Delete');
    host.openTextDocument.mockResolvedValueOnce({ version: 1, getText: () => '### Old\n# newly added note\nGET /old\n' });
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    // Mid-edit document version change before applyEdit must fail closed.
    host.showWarningMessage.mockResolvedValueOnce('Delete');
    const racingDoc = {
      version: 1,
      getText: () => {
        racingDoc.version = 2;
        return prior;
      },
    };
    host.openTextDocument.mockResolvedValueOnce(racingDoc);
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    expect(host.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('request file changed'));
  });

  it('renames a named explorer request in one undoable document edit', async () => {
    const prior = '### Old\nGET https://example.test/old\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockResolvedValue({ version: 1, getText: () => prior, lineAt: () => ({ range: { startLine: 0, endLine: 0 } }) });
    host.showInputBox.mockResolvedValue('New');
    host.applyEdit.mockResolvedValue(true);
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    expect(manifest.contributes.commands.some((c) => c.command === 'reqit.renameRequest')).toBe(true);
    expect(manifest.contributes.menus['view/item/context']).toContainEqual({
      command: 'reqit.renameRequest', when: 'view == reqit.requests && (viewItem == reqit.request || viewItem == reqit.request.favorite)', group: 'inline',
    });
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.renameRequest')!;
    await command[1](row);
    expect(host.applyEdit).toHaveBeenCalledOnce();
    expect(host.applyEdit.mock.calls[0][0].replacements).toEqual([{
      uri: expect.objectContaining({ path: '/workspace/.requests/items.http' }), range: { startLine: 0, endLine: 0 }, text: '### New',
    }]);
  });

  it('rejects a stale rename or symlink swap before editing', async () => {
    const prior = '### Old\nGET https://example.test/old\n';
    host.readFile.mockResolvedValue(new TextEncoder().encode(prior));
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.openTextDocument.mockResolvedValue({ version: 1, getText: () => prior.replace('example.test/old', 'example.test/changed') });
    host.showInputBox.mockResolvedValue('New');
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const [row] = await provider.getChildren(file);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.renameRequest')!;
    await command[1](row);
    expect(host.applyEdit).not.toHaveBeenCalled();
    host.openTextDocument.mockClear();
    host.stat.mockResolvedValue({ type: 64 });
    await command[1](row);
    expect(host.openTextDocument).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('rejects an intervening document edit instead of applying a stale insertion', async () => {
    const prior = 'GET https://example.test/old\n';
    const doc = { version: 1, getText: () => { doc.version = 2; return prior; }, positionAt: () => ({ line: 1, character: 0 }) };
    host.openTextDocument.mockResolvedValue(doc);
    host.stat.mockImplementation(async (uri: { path: string }) => ({ type: uri.path.endsWith('.http') ? 1 : 2 }));
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.addRequest')!;
    await command[1](file);
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('rejects forged file rows and symlink swaps before editor I/O', async () => {
    host.createTreeView.mockReturnValue({});
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.addRequest')!;
    await command[1]({ uri: { path: '/outside/items.http' }, kind: 'file' });
    expect(host.openTextDocument).not.toHaveBeenCalled();
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    host.stat.mockResolvedValue({ type: 64 });
    await command[1](file);
    expect(host.openTextDocument).not.toHaveBeenCalled();
    expect(host.applyEdit).not.toHaveBeenCalled();
  });

  it('wires favorites command into explorer without disclosing request data in descriptions', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const command = host.registerCommand.mock.calls.find(([name]) => name === 'reqit.showFavorites');
    expect(command).toBeDefined();
    expect(manifest.contributes.menus['view/title']).toContainEqual({
      command: 'reqit.showFavorites', when: 'view == reqit.requests', group: 'navigation',
    });
    const run: () => void = command![1];
    run();
    expect(view.description).toBe('Favorites only');
    const provider: RequestsTreeProvider = host.createTreeView.mock.calls[0][1].treeDataProvider;
    const [file] = await provider.getChildren();
    expect((await provider.getChildren(file)).map((n) => n.label)).toEqual(['No requests match the favorites filter']);
    run();
    expect(view.description).toBeUndefined();
    expect((await provider.getChildren(file)).map((n) => n.label)).toEqual(['List', 'Create']);
  });

  it('keeps method and name-search indicators accurate as each filter changes', async () => {
    const view = { description: undefined as string | undefined };
    host.createTreeView.mockReturnValue(view);
    activate({ subscriptions: [] } as unknown as ExtensionContext);
    const runMethod: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.filterRequests',
    )![1];
    const runSearch: () => Promise<void> = host.registerCommand.mock.calls.find(
      ([name]) => name === 'reqit.searchRequestsByName',
    )![1];
    host.showQuickPick.mockImplementationOnce(async (items: { label: string }[]) =>
      items.find((item) => item.label === 'POST'),
    );
    await runMethod();
    expect(view.description).toBe('Method: POST');
    host.showInputBox.mockResolvedValueOnce('cre');
    await runSearch();
    expect(view.description).toBe('Method: POST • Name search active');
    host.showInputBox.mockResolvedValueOnce('');
    await runSearch();
    expect(view.description).toBe('Method: POST');
    host.showQuickPick.mockImplementationOnce(async (items: { label: string }[]) => items[0]);
    await runMethod();
    expect(view.description).toBeUndefined();
  });
});
