import * as vscode from 'vscode';
import { HTTP_METHODS, parseHttpFile, type ParsedRequest } from '../core/parser.js';
import { toUndiciRequest } from '../core/request.js';
import { readTextWithByteLimit, DEFAULT_RESOURCE_LIMITS } from '../core/resourceLimits.js';
import { substituteRequest } from '../core/substitute.js';
import {
  createChainStore,
  buildChainCodelensPreview,
  isValidChainName,
  prepareChainSend,
  recordChainExchange,
  validateRequestNames,
} from '../core/chain/index.js';
import { runHttpFile } from '../core/runner.js';
import {
  renderResponse,
  renderGrpcInfo,
  renderSseResponse,
  type SseRenderEvent,
  type SseRenderState,
} from './responseView.js';
import {
  buildSseTranscriptFileName,
  closeOnAbort,
  isSseResponse,
  pickSseTranscriptRecord,
  runSseTransportWithReconnect,
  sanitizeSseErrorText,
  serializeSseTranscript,
  sseOptionsFromDirectives,
  SseStreamRegistry,
  type SseStreamHandle,
  type SseTranscriptRecord,
} from '../core/sse/index.js';
import { requestToCurl } from '../core/curl.js';
import { initWorkspace } from './initWorkspace.js';
import { createHttpFile } from './createHttpFile.js';
import { createRequestFolder } from './createRequestFolder.js';
import { createCollectionNotes } from './createCollectionNotes.js';
import {
  deleteCollectionFolder,
  duplicateCollectionFolder,
  renameCollectionFolder,
} from './collectionFolderOperations.js';
import { importFromCurlCommand } from './importCurl.js';
import { importFromPostmanCommand } from './importPostman.js';
import { importFromOpenApiCommand } from './importOpenapi.js';
import { REQUEST_NAME_SEARCH_MAX_LENGTH, RequestsTreeProvider } from './requestsTree.js';
import { planFavoriteToggle } from '../core/favoriteToggle.js';
import { planAppendRequest } from '../core/appendRequest.js';
import { planRenameRequest } from '../core/renameRequest.js';
import { planDuplicateRequest } from '../core/duplicateRequest.js';
import { planDeleteRequest } from '../core/deleteRequest.js';
import { planMoveRequest } from '../core/moveRequest.js';
import { EnvManager } from './envManager.js';
import { AuthManager } from './authManager.js';
import { CookieManager } from './cookieManager.js';
import { ConfigView } from './configView.js';
import { buildGrpcCodeLenses, parseGrpcFile } from '../core/grpc.js';
import { mergeQuery, type TlsMaterial } from '../core/auth.js';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

interface LastSseTranscript {
  content: string;
  suggestedFileName: string;
  eventCount: number;
}

let lastSseTranscript: LastSseTranscript | undefined;

/**
 * Live SSE sessions owned by this extension host. The `Stop stream`
 * command aborts every session here; each session deregisters itself when
 * its driver finishes naturally.
 */
const sseStreams = new SseStreamRegistry();

/**
 * Per-extension-host request-chaining store (issue #47 send-path slice).
 * Named requests, responses, and captures accumulate across sends for the
 * life of the window session — in memory only, never persisted. Reloading
 * the window clears it; `Run file` orchestration (a later slice) will
 * snapshot/reset it per file run.
 */
const chainStore = createChainStore();
const chainCodeLensEmitter = new vscode.EventEmitter<void>();

/**
 * Shared redaction boundary (pure core, issue #47): every derived surface —
 * rendered echoes, recorded store bodies, clipboard/cURL exports, error
 * toasts — scrubs secret values with this ONE implementation so adapters
 * cannot fork the behavior. The CLI adapter reuses it directly.
 */
import { deriveSecretVariants, redactSecretText, scrubRecordedBody } from '../core/chain/redact.js';

// Re-export for the (test-visible) adapter surface; the implementation lives
// in the pure core so the CLI adapter shares identical behavior.
export { redactSecretText };

/**
 * Surface capture recording diagnostics (invalid directives, failed type
 * validation, duplicate names) as a warning. Capture problems never block
 * the response render — the exchange itself succeeded.
 *
 * Bounded output (issue #47 review B5): hostile files can declare many
 * capture directives, each yielding a diagnostic. Only the first few are
 * shown verbatim; the remainder collapses into an "and N more" summary so
 * the toast never grows with input size.
 */
const CAPTURE_WARNING_SHOWN = 3;

function reportCaptureDiagnostics(diagnostics: readonly string[]): void {
  if (diagnostics.length === 0) return;
  // Per-diagnostic length bound (issue #47 review G): a hostile directive
  // text can be embedded verbatim in an error string, so the count bound
  // alone is not a size bound. Each shown diagnostic is truncated hard.
  const CAPTURE_DIAG_MAX = 200;
  const clip = (d: string): string =>
    d.length <= CAPTURE_DIAG_MAX ? d : `${d.slice(0, CAPTURE_DIAG_MAX - 1)}…`;
  const shown = diagnostics.slice(0, CAPTURE_WARNING_SHOWN).map(clip).join('; ');
  const rest = diagnostics.length - CAPTURE_WARNING_SHOWN;
  const summary = rest > 0 ? `${shown}; and ${rest} more (see capture directives)` : shown;
  void vscode.window.showWarningMessage(`Reqit: capture issues — ${summary}`);
}

/** Stop all live SSE streams. Returns how many streams were stopped. */
function stopSseStreams(): number {
  return sseStreams.stopActive();
}

export function activate(context: vscode.ExtensionContext): void {
  const treeProvider = new RequestsTreeProvider();
  const treeView = vscode.window.createTreeView('reqit.requests', {
    treeDataProvider: treeProvider,
    dragAndDropController: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);
  let filterPickerGeneration = 0;
  let nameSearchPromptGeneration = 0;
  let urlSearchPromptGeneration = 0;
  let tagSearchPromptGeneration = 0;
  let textSearchPromptGeneration = 0;

  const updateRequestsTreeDescription = (): void => {
    const parts: string[] = [];
    const methodFilter = treeProvider.getMethodFilter();
    if (methodFilter) parts.push(`Method: ${methodFilter}`);
    if (treeProvider.hasNameSearchFilter()) parts.push('Name search active');
    if (treeProvider.hasUrlSearchFilter()) parts.push('URL search active');
    if (treeProvider.hasTagSearchFilter()) parts.push('Tag search active');
    if (treeProvider.hasTextSearchFilter()) parts.push('Text search active');
    if (treeProvider.isFavoritesOnly()) parts.push('Favorites only');
    if (treeProvider.isRecentOnly()) parts.push('Recent only');
    treeView.description = parts.length > 0 ? parts.join(' • ') : undefined;
  };

  const envManager = new EnvManager(context);
  context.subscriptions.push(envManager);
  void envManager.init();
  const authManager = new AuthManager(context);
  context.subscriptions.push(authManager);
  void authManager.init();
  const cookieManager = new CookieManager(context);
  context.subscriptions.push(cookieManager);
  void cookieManager.init();
  const configView = new ConfigView(envManager, authManager, cookieManager);
  context.subscriptions.push({ dispose: () => configView.dispose() });

  // Warn once per dirty editor until it closes or a later disk event sees it clean.
  const warnedExternalEdits = new Set<string>();
  // Watch each user-approved workspace root without polling; track folder changes.
  const watchers = new Map<string, vscode.FileSystemWatcher>();
  const warnExternalEdit = (uri: vscode.Uri, root: vscode.WorkspaceFolder): void => {
    if (uri.scheme !== root.uri.scheme || uri.authority !== root.uri.authority ||
      !/\.(http|grpc)$/i.test(uri.path) ||
      !uri.path.startsWith(`${root.uri.path.replace(/\/$/, '')}/.requests/`)) return;
    const key = uri.toString();
    const dirty = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === key && doc.isDirty);
    if (!dirty) {
      warnedExternalEdits.delete(key);
      return;
    }
    if (warnedExternalEdits.has(key)) return;
    warnedExternalEdits.add(key);
    // ponytail: warn without reading or merging disk bytes; VS Code owns save conflicts.
    void vscode.window.showWarningMessage(
      'Reqit: external collection change detected while this request has unsaved edits. Review before saving; Reqit will not overwrite either version.',
      { modal: true }, 'Review Editor',
    ).then((action) => {
      if (action === 'Review Editor' && vscode.workspace.textDocuments.includes(dirty))
        return vscode.window.showTextDocument(dirty);
    }).then(undefined, () => { /* Dismissal or editor closure must not reject event handler. */ });
  };
  const syncWatchers = (): void => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const current = new Set(folders.map((folder) => folder.uri.toString()));
    for (const [key, watcher] of watchers) {
      if (!current.has(key)) {
        watcher.dispose();
        watchers.delete(key);
      }
    }
    for (const folder of folders) {
      const key = folder.uri.toString();
      if (watchers.has(key)) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, '.requests/**/*.{http,grpc}'),
      );
      watcher.onDidCreate((uri) => { warnExternalEdit(uri, folder); treeProvider.refresh(); });
      watcher.onDidChange((uri) => { warnExternalEdit(uri, folder); treeProvider.refresh(); });
      watcher.onDidDelete((uri) => { warnExternalEdit(uri, folder); treeProvider.refresh(); });
      watchers.set(key, watcher);
    }
  };
  syncWatchers();
  context.subscriptions.push({ dispose: () => {
    for (const watcher of watchers.values()) watcher.dispose();
    watchers.clear();
  } });
  const requestFile = (uri: vscode.Uri): boolean =>
    /\.(http|grpc)$/i.test(uri.path) &&
    (vscode.workspace.workspaceFolders ?? []).some(
      (folder) =>
        uri.scheme === folder.uri.scheme &&
        uri.authority === folder.uri.authority &&
        uri.path.startsWith(`${folder.uri.path.replace(/\/$/, '')}/.requests/`),
    );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length > 0 && requestFile(event.document.uri))
        treeProvider.refresh();
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      warnedExternalEdits.delete(document.uri.toString());
      if (requestFile(document.uri)) treeProvider.refresh();
    }),
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      syncWatchers();
      treeProvider.refresh();
    }),
  );

  const handleMove = async (node: unknown, direction: 'up' | 'down') => {
    if (!treeProvider.isRequestNode(node) || !node.request.name || !/\.http$/i.test(node.uri.path)) {
      vscode.window.showWarningMessage(`Reqit: only named HTTP requests in the Reqit explorer can be moved ${direction}.`);
      return;
    }
    try {
      const folder = vscode.workspace.workspaceFolders?.find((f) =>
        node.uri.scheme === f.uri.scheme &&
        node.uri.authority === f.uri.authority &&
        node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
      );
      if (!folder) return;
      const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
      let current = node.uri;
      while (current.path.length >= rootPath.length) {
        const stat = await vscode.workspace.fs.stat(current);
        if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
          vscode.window.showWarningMessage('Reqit: cannot move a request under a symbolic link.');
          return;
        }
        if (current.path === rootPath) break;
        current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
      }
      const doc = await vscode.workspace.openTextDocument(node.uri);
      const version = doc.version;
      const neighborHash = direction === 'up' ? node.previousSectionHash : node.nextSectionHash;
      const plan = planMoveRequest(doc.getText(), node.request, node.sectionHash, direction, neighborHash);
      if (doc.version !== version) {
        vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
        return;
      }
      if (!plan) {
        vscode.window.showWarningMessage(`Reqit: cannot move request ${direction}; boundary reached or file changed.`);
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      const start = doc.positionAt(plan.offset);
      const end = doc.positionAt(plan.offset + plan.length);
      edit.replace(node.uri, new vscode.Range(start.line, start.character, end.line, end.character), plan.text);
      if (doc.version !== version) {
        vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
        return;
      }
      if (!await vscode.workspace.applyEdit(edit)) {
        vscode.window.showErrorMessage(`Reqit: move ${direction} was not applied.`);
        return;
      }
      treeProvider.refresh();
    } catch {
      vscode.window.showWarningMessage('Reqit: request file is not accessible.');
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('reqit.moveRequestUp', (node?: unknown) => handleMove(node, 'up')),
    vscode.commands.registerCommand('reqit.moveRequestDown', (node?: unknown) => handleMove(node, 'down')),
    vscode.commands.registerCommand('reqit.createHttpFile', (node?: unknown) => createHttpFile(treeProvider, node)),
    vscode.commands.registerCommand('reqit.createRequestFolder', (node?: unknown) => createRequestFolder(treeProvider, node)),
    vscode.commands.registerCommand('reqit.createCollectionNotes', (node?: unknown) => createCollectionNotes(treeProvider, node)),
    vscode.commands.registerCommand('reqit.renameCollectionFolder', (node?: unknown) => renameCollectionFolder(treeProvider, node)),
    vscode.commands.registerCommand('reqit.duplicateCollectionFolder', (node?: unknown) => duplicateCollectionFolder(treeProvider, node)),
    vscode.commands.registerCommand('reqit.deleteCollectionFolder', (node?: unknown) => deleteCollectionFolder(treeProvider, node)),
    vscode.commands.registerCommand('reqit.initWorkspace', async () => {
      await initWorkspace();
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('reqit.importFromCurl', async () => {
      await importFromCurlCommand();
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('reqit.importFromPostman', async () => {
      await importFromPostmanCommand();
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('reqit.importFromOpenApi', async () => {
      await importFromOpenApiCommand();
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('reqit.refreshRequests', () => treeProvider.refresh()),
    vscode.commands.registerCommand('reqit.addRequest', async (node?: unknown) => {
      if (!treeProvider.isFileNode(node) || !/\.http$/i.test(node.uri.path)) return;
      // VS Code WorkspaceEdit keeps the canonical file dirty, reviewable and undoable.
      // This is not race-safe no-follow final-I/O confinement; #56 still tracks that gate.
      try {
        const folder = vscode.workspace.workspaceFolders?.find((f) =>
          node.uri.scheme === f.uri.scheme &&
          node.uri.authority === f.uri.authority &&
          node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
        );
        if (!folder) return;
        const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
        let current = node.uri;
        while (current.path.length >= rootPath.length) {
          const stat = await vscode.workspace.fs.stat(current);
          if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
            vscode.window.showWarningMessage('Reqit: cannot add a request through a symbolic link.');
            return;
          }
          if (current.path === rootPath) break;
          current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
        }
        const doc = await vscode.workspace.openTextDocument(node.uri);
        const version = doc.version;
        const plan = planAppendRequest(doc.getText());
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!plan) {
          vscode.window.showWarningMessage('Reqit: request file is too large or invalid for an append.');
          return;
        }
        const edit = new vscode.WorkspaceEdit();
        const end = doc.positionAt(plan.offset);
        edit.replace(node.uri, new vscode.Range(end.line, end.character, end.line, end.character), plan.text);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!await vscode.workspace.applyEdit(edit)) {
          vscode.window.showErrorMessage('Reqit: request was not added.');
          return;
        }
        treeProvider.refresh();
      } catch {
        vscode.window.showWarningMessage('Reqit: request file is not accessible.');
      }
    }),
    vscode.commands.registerCommand('reqit.duplicateRequest', async (node?: unknown) => {
      if (!treeProvider.isRequestNode(node) || !node.request.name || !/\.http$/i.test(node.uri.path)) {
        vscode.window.showWarningMessage('Reqit: only named HTTP requests in the Reqit explorer can be duplicated.');
        return;
      }
      // VS Code WorkspaceEdit keeps the canonical file dirty, reviewable and undoable.
      // This is not race-safe no-follow final-I/O confinement; #56 still tracks that gate.
      try {
        const folder = vscode.workspace.workspaceFolders?.find((f) =>
          node.uri.scheme === f.uri.scheme &&
          node.uri.authority === f.uri.authority &&
          node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
        );
        if (!folder) return;
        const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
        let current = node.uri;
        while (current.path.length >= rootPath.length) {
          const stat = await vscode.workspace.fs.stat(current);
          if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
            vscode.window.showWarningMessage('Reqit: cannot duplicate a request under a symbolic link.');
            return;
          }
          if (current.path === rootPath) break;
          current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
        }
        const doc = await vscode.workspace.openTextDocument(node.uri);
        const version = doc.version;
        const plan = planDuplicateRequest(doc.getText(), node.request);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!plan) {
          vscode.window.showWarningMessage('Reqit: cannot duplicate request; file changed, invalid, or oversized.');
          return;
        }
        const edit = new vscode.WorkspaceEdit();
        const pos = doc.positionAt(plan.offset);
        edit.replace(node.uri, new vscode.Range(pos.line, pos.character, pos.line, pos.character), plan.text);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!await vscode.workspace.applyEdit(edit)) {
          vscode.window.showErrorMessage('Reqit: duplicate was not applied.');
          return;
        }
        treeProvider.refresh();
      } catch {
        vscode.window.showWarningMessage('Reqit: request file is not accessible.');
      }
    }),
    vscode.commands.registerCommand('reqit.deleteRequest', async (node?: unknown) => {
      if (!treeProvider.isRequestNode(node) || !node.request.name || !/\.http$/i.test(node.uri.path)) {
        vscode.window.showWarningMessage('Reqit: only named HTTP requests in the Reqit explorer can be deleted.');
        return;
      }
      // VS Code WorkspaceEdit keeps the canonical file dirty, reviewable and undoable.
      // This is not race-safe no-follow final-I/O confinement; #56 still tracks that gate.
      try {
        const folder = vscode.workspace.workspaceFolders?.find((f) =>
          node.uri.scheme === f.uri.scheme &&
          node.uri.authority === f.uri.authority &&
          node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
        );
        if (!folder) return;
        const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
        let current = node.uri;
        while (current.path.length >= rootPath.length) {
          const stat = await vscode.workspace.fs.stat(current);
          if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
            vscode.window.showWarningMessage('Reqit: cannot delete a request under a symbolic link.');
            return;
          }
          if (current.path === rootPath) break;
          current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
        }
        const confirm = await vscode.window.showWarningMessage(
          `Reqit: delete request “${node.request.name}” from this file? This can be undone in the editor.`,
          { modal: true },
          'Delete',
        );
        if (confirm !== 'Delete') return;
        const doc = await vscode.workspace.openTextDocument(node.uri);
        const version = doc.version;
        const plan = planDeleteRequest(doc.getText(), node.request, node.sectionHash);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!plan) {
          vscode.window.showWarningMessage('Reqit: cannot delete request; file changed, invalid, or oversized.');
          return;
        }
        const edit = new vscode.WorkspaceEdit();
        const start = doc.positionAt(plan.offset);
        const end = doc.positionAt(plan.offset + plan.length);
        edit.delete(node.uri, new vscode.Range(start.line, start.character, end.line, end.character));
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!await vscode.workspace.applyEdit(edit)) {
          vscode.window.showErrorMessage('Reqit: delete was not applied.');
          return;
        }
        treeProvider.refresh();
      } catch {
        vscode.window.showWarningMessage('Reqit: request file is not accessible.');
      }
    }),
    vscode.commands.registerCommand('reqit.renameRequest', async (node?: unknown) => {
      if (!treeProvider.isRequestNode(node) || !node.request.name) {
        vscode.window.showWarningMessage('Reqit: only named requests in the Reqit explorer can be renamed.');
        return;
      }
      try {
        const folder = vscode.workspace.workspaceFolders?.find((f) =>
          node.uri.scheme === f.uri.scheme &&
          node.uri.authority === f.uri.authority &&
          node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
        );
        if (!folder) return;
        const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
        let current = node.uri;
        while (current.path.length >= rootPath.length) {
          const stat = await vscode.workspace.fs.stat(current);
          if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
            vscode.window.showWarningMessage('Reqit: cannot rename a request under a symbolic link.');
            return;
          }
          if (current.path === rootPath) break;
          current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
        }
        const proposed = await vscode.window.showInputBox({
          title: 'Rename Request',
          prompt: 'Enter new name for the request',
          value: node.request.name,
          validateInput: (value) => {
            const trimmed = value.trim();
            if (!trimmed) return 'Name cannot be empty';
            if (trimmed.length > 128) return 'Name cannot exceed 128 characters';
            if ([...trimmed].some((ch) => ch === '#' || ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return 'Name contains disallowed characters (# or control characters)';
            return null;
          },
        });
        if (!proposed) return;
        const trimmed = proposed.trim();
        if (trimmed === node.request.name) return;
        const doc = await vscode.workspace.openTextDocument(node.uri);
        const version = doc.version;
        const plan = planRenameRequest(doc.getText(), node.request, trimmed);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!plan) {
          vscode.window.showWarningMessage('Reqit: cannot rename request; name may already exist or file changed.');
          return;
        }
        const edit = new vscode.WorkspaceEdit();
        edit.replace(node.uri, doc.lineAt(plan.line).range, plan.text);
        if (doc.version !== version) {
          vscode.window.showWarningMessage('Reqit: request file changed; retry the edit.');
          return;
        }
        if (!await vscode.workspace.applyEdit(edit)) {
          vscode.window.showErrorMessage('Reqit: rename was not applied.');
          return;
        }
        treeProvider.refresh();
      } catch {
        vscode.window.showWarningMessage('Reqit: request file is not accessible.');
      }
    }),
    vscode.commands.registerCommand('reqit.toggleFavoriteRequest', async (node?: unknown) => {
      // Validate node structure and ensure it belongs to an approved workspace folder.
      if (!treeProvider.isRequestNode(node)) {
        vscode.window.showWarningMessage('Reqit: toggle a favorite from a request row in the Reqit explorer.');
        return;
      }
      // Fail closed at final I/O against symlinks: leaf AND every ancestor
      // directory below the approved `.requests/` root, so a cached row under
      // `nested/` cannot have its parent swapped for a symlink pointing
      // outside the workspace.
      try {
        const chain: typeof node.uri[] = [];
        const folder = vscode.workspace.workspaceFolders?.find((f) =>
          node.uri.scheme === f.uri.scheme &&
          node.uri.authority === f.uri.authority &&
          node.uri.path.startsWith(`${f.uri.path.replace(/\/$/, '')}/.requests/`),
        );
        if (!folder) return;
        const rootPath = vscode.Uri.joinPath(folder.uri, '.requests').path;
        let current = node.uri;
        while (current.path.length > rootPath.length) {
          chain.push(current);
          current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
        }
        chain.push(current);
        for (const target of chain) {
          const stat = await vscode.workspace.fs.stat(target);
          if ((stat.type & vscode.FileType.SymbolicLink) !== 0) {
            vscode.window.showWarningMessage(
              'Reqit: cannot toggle favorite under a symbolic link; edit the real file directly.',
            );
            return;
          }
        }
      } catch {
        vscode.window.showWarningMessage('Reqit: request file is not accessible.');
        return;
      }
      const doc = await vscode.workspace.openTextDocument(node.uri);
      const docText = doc.getText();
      const currentParsed = parseHttpFile(docText);
      const currentReq = currentParsed.requests.find(
        (r) => r.requestLineIndex === node.request.requestLineIndex,
      );
      // Require the request identity at that line to match the clicked row.
      if (
        !currentReq ||
        currentReq.method !== node.request.method ||
        currentReq.url !== node.request.url ||
        currentReq.name !== node.request.name
      ) {
        vscode.window.showWarningMessage(
          'Reqit: request in the document has changed since the explorer was refreshed; refresh and try again.',
        );
        return;
      }
      const plan = planFavoriteToggle(docText, node.request.requestLineIndex);
      if (!plan) {
        vscode.window.showWarningMessage(
          'Reqit: cannot toggle this favorite from the explorer — edit its `# @favorite` directive in the file instead.',
        );
        return;
      }
      const edit = new vscode.WorkspaceEdit();
      const range = new vscode.Range(
        plan.edit.startLine,
        0,
        plan.edit.endLineExclusive,
        0,
      );
      edit.replace(node.uri, range, plan.edit.newText);
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) {
        vscode.window.showErrorMessage('Reqit: favorite change was not applied.');
        return;
      }
      // Reviewable by design: the `.requests/` file becomes dirty instead of
      // being silently rewritten.
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('reqit.showRecent', () => {
      treeProvider.setRecentOnly(!treeProvider.isRecentOnly());
      updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.showFavorites', () => {
      treeProvider.setFavoritesOnly(!treeProvider.isFavoritesOnly());
      updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.filterRequests', async () => {
      const generation = ++filterPickerGeneration;
      const choices = [
        { label: 'All methods', method: undefined as string | undefined },
        ...[...HTTP_METHODS, 'GRPC'].map((method) => ({ label: method, method })),
      ];
      const picked = await vscode.window.showQuickPick(choices, {
        title: 'Filter requests by method',
        placeHolder: 'Filters requests inside files; folders and files remain visible',
        canPickMany: false,
      });
      if (generation !== filterPickerGeneration || !picked || !choices.includes(picked)) return;
      treeProvider.setMethodFilter(picked.method);
      updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.searchRequestsByName', async () => {
      const generation = ++nameSearchPromptGeneration;
      const input = await vscode.window.showInputBox({
        title: 'Search requests by name',
        placeHolder: 'Case-insensitive literal match on ### request names (empty clears)',
        validateInput: (value: string) =>
          value.length > REQUEST_NAME_SEARCH_MAX_LENGTH
            ? `Name search must be ${REQUEST_NAME_SEARCH_MAX_LENGTH} characters or fewer.`
            : undefined,
      });
      if (generation !== nameSearchPromptGeneration || input === undefined) return;
      treeProvider.setNameFilter(input);
      updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.searchRequestsByUrl', async () => {
      const generation = ++urlSearchPromptGeneration;
      const input = await vscode.window.showInputBox({
        title: 'Search requests by URL',
        placeHolder: 'Literal HTTP URL text, without resolving variables (empty clears)',
        password: true,
        validateInput: (value: string) =>
          value.length > REQUEST_NAME_SEARCH_MAX_LENGTH
            ? `URL search must be ${REQUEST_NAME_SEARCH_MAX_LENGTH} characters or fewer.`
            : undefined,
      });
      if (generation !== urlSearchPromptGeneration || input === undefined) return;
      treeProvider.setUrlFilter(input);
      updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.searchRequestsByTag', async () => {
      const generation = ++tagSearchPromptGeneration;
      const input = await vscode.window.showInputBox({
        title: 'Search requests by tag',
        placeHolder: 'Case-insensitive exact match on # @tag values (empty clears)',
        password: true,
        validateInput: (value: string) =>
          value.length > REQUEST_NAME_SEARCH_MAX_LENGTH
            ? `Tag search must be ${REQUEST_NAME_SEARCH_MAX_LENGTH} characters or fewer.`
            : value.includes(',')
              ? 'Tag search matches one tag; commas separate tags inside a # @tag directive.'
              : undefined,
      });
      if (generation !== tagSearchPromptGeneration) return;
      if (input === undefined) {
        // Escape keeps the active filter (native-view search semantics).
        if (treeProvider.hasTagSearchFilter()) updateRequestsTreeDescription();
        return;
      }
      if (treeProvider.setTagFilter(input)) updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.searchRequestsByText', async () => {
      const generation = ++textSearchPromptGeneration;
      const input = await vscode.window.showInputBox({
        title: 'Search request text',
        placeHolder: 'Literal text within each request section, unresolved (empty clears)',
        // Masked: request bodies and headers can contain secrets.
        password: true,
        validateInput: (value: string) =>
          value.length > REQUEST_NAME_SEARCH_MAX_LENGTH
            ? `Text search must be ${REQUEST_NAME_SEARCH_MAX_LENGTH} characters or fewer.`
            : undefined,
      });
      if (generation !== textSearchPromptGeneration) return;
      if (input === undefined) {
        // Escape keeps the active filter (native-view search semantics).
        if (treeProvider.hasTextSearchFilter()) updateRequestsTreeDescription();
        return;
      }
      if (treeProvider.setTextFilter(input)) updateRequestsTreeDescription();
    }),
    vscode.commands.registerCommand('reqit.selectEnv', () => envManager.pickEnv()),
    vscode.commands.registerCommand('reqit.saveSseTranscript', () => saveLastSseTranscript()),
    vscode.commands.registerCommand('reqit.stopSseStream', async () => {
      const stopped = stopSseStreams();
      if (stopped === 0) {
        void vscode.window.showInformationMessage('Reqit: no active SSE stream to stop.');
        return;
      }
      void vscode.window.showInformationMessage(
        `Reqit: stopped ${stopped} SSE stream${stopped === 1 ? '' : 's'}.`,
      );
    }),
    vscode.commands.registerCommand(
      'reqit.copyAsCurl',
      async (arg?: { documentUri: string; requestLineIndex: number; revealSecrets?: boolean }) => {
        if (!arg) {
          vscode.window.showWarningMessage('Reqit: use the Copy as curl codelens.');
          return;
        }
        if (arg.revealSecrets) {
          const choice = await vscode.window.showWarningMessage(
            'Copy cURL with secret values?',
            { modal: true, detail: 'This places plaintext secrets on the clipboard. They may enter shell history or logs.' },
            'Reveal and copy',
          );
          if (choice !== 'Reveal and copy') return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.documentUri));
        const parsed = parseHttpFile(doc.getText());
        const req = parsed.requests.find((r) => r.requestLineIndex === arg.requestLineIndex);
        if (!req) {
          vscode.window.showErrorMessage('Reqit: request not found at codelens position.');
          return;
        }
        // Chain stage FIRST, mirroring runRequest (issue #47 review D):
        // the clipboard must reproduce the request Send Request WOULD
        // issue — chain refs included — and consume the same secret
        // provenance so the export path cannot bypass redaction.
        const chained = prepareChainSend(
          { url: req.url, headers: req.headers, body: req.body },
          chainStore,
        );
        if (chained.diagnostics.length > 0) {
          const refs = [...new Set(chained.diagnostics.map((d) => d.variable))].join(', ');
          vscode.window.showErrorMessage(
            `Reqit: unresolved chain references: ${refs} — run the source request first.`,
          );
          return;
        }
        const { resolve, secretValues } = await envManager.buildResolver();
        const substituted = substituteRequest(
          { url: chained.url, headers: chained.headers, body: chained.body },
          { resolve },
        );
        if (substituted.diagnostics.length > 0) {
          const names = [...new Set(substituted.diagnostics.map((d) => d.variable))].join(', ');
          vscode.window.showErrorMessage(
            `Reqit: unresolved variables (${envManager.active}): ${names}`,
          );
          return;
        }
        let copyAuthSecrets: string[] = [];
        let copyUrl = substituted.url;
        let copyHeaders = substituted.headers;
        if (req.directives['auth']) {
          try {
            const auth = await authManager.buildAuth(req.directives['auth']);
            copyAuthSecrets = auth.secretValues;
            copyUrl = mergeQuery(copyUrl, auth.resolved.query);
            const base = Object.fromEntries(copyHeaders.map((header) => [header.name, header.value]));
            copyHeaders = Object.entries({ ...auth.resolved.headers, ...base }).map(([name, value]) => ({ name, value }));
          } catch (err) {
            vscode.window.showErrorMessage(
              `Reqit: auth '${req.directives['auth']}' failed — ${(err as Error).message ?? String(err)}`,
            );
            return;
          }
        }
        // Same taint closure as runRequest (issue #47 review S5): env-injected
        // expansions of secret text — including complete post-substitution
        // derived variants — join the clipboard redaction set.
        const copyClosure = deriveSecretVariants(
          [...chained.resolvedSecrets, ...secretValues, ...copyAuthSecrets],
          substituted.injected,
        );
        const copySecrets = copyClosure.variants;
        // Fail closed on provenance overflow OR a truncated derivation
        // closure while secrets are in play, mirroring runRequest (issue #47
        // review r7 SEC1 + r9): either state means the redaction set may be
        // missing the exact derived value that reached the wire.
        const hasSecretCandidates = chained.resolvedSecrets.length > 0 || secretValues.length > 0 || copyAuthSecrets.length > 0;
        if (hasSecretCandidates && (substituted.injectedOverflow || copyClosure.truncated)) {
          vscode.window.showErrorMessage(
            'Reqit: too many substitutions to guarantee secret redaction — copy blocked. Reduce templated references (over 1000 recorded substitutions or over-bound secret template expansions) and try again.',
          );
          return;
        }
        let opts;
        try {
          opts = toUndiciRequest({
            ...req,
            url: copyUrl,
            headers: copyHeaders,
            body: substituted.body,
          });
        } catch (err) {
          vscode.window.showErrorMessage(
            `Reqit: invalid request — ${redactSecretText(
              sanitizeSseErrorText((err as Error).message ?? String(err)),
              copySecrets,
            )}`,
          );
          return;
        }
        const cmd = requestToCurl(opts, {
          // Chain secret captures AND env secrets (with taint closure) are
          // redaction inputs on reveal=false copies (issue #47 review D).
          redact: arg.revealSecrets ? [] : copySecrets,
        });
        await vscode.env.clipboard.writeText(cmd);
        vscode.window.showInformationMessage(
          arg.revealSecrets
            ? 'Reqit: curl copied (with secrets — handle with care).'
            : 'Reqit: curl copied (secrets redacted).',
        );
      },
    ),
    vscode.commands.registerCommand('reqit.setSecret', async () => {
      const secrets = envManager.listSecrets();
      if (secrets.length === 0) {
        vscode.window.showInformationMessage(
          'Reqit: no secrets declared in .http-env.json (use { "$secret": true }).',
        );
        return;
      }
      const pick = await vscode.window.showQuickPick(
        secrets.map((s) => ({ label: `${s.env}.${s.name}`, env: s.env, name: s.name })),
        { placeHolder: 'Select secret to set' },
      );
      if (!pick) return;
      await envManager.setSecret(pick.env, pick.name);
    }),
    vscode.commands.registerCommand('reqit.manageConfiguration', () => configView.show()),
    vscode.commands.registerCommand('reqit.openAuthFile', () => authManager.openAuthFile()),
    vscode.commands.registerCommand('reqit.setAuthSecret', async () => {
      const refs = authManager.listSecretRefs();
      if (refs.length === 0) {
        vscode.window.showInformationMessage('Reqit: no auth secrets are declared in .http-auth.json.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        refs.map((ref) => ({
          label: `${ref.profile}.${ref.field}`,
          profile: ref.profile,
          field: ref.field,
        })),
        { placeHolder: 'Select auth secret to set' },
      );
      if (!pick) return;
      await authManager.setSecret(pick.profile, pick.field);
    }),
    vscode.commands.registerCommand('reqit.authorizeOAuth2', async () => {
      const profiles = authManager.availableProfiles;
      const pick = await vscode.window.showQuickPick(profiles, {
        placeHolder: 'Select OAuth2 auth profile',
      });
      if (!pick) return;
      try {
        await authManager.authorizeOAuth2(pick);
        vscode.window.showInformationMessage(`Reqit: OAuth2 profile '${pick}' authorized.`);
      } catch (err) {
        vscode.window.showErrorMessage(
          `Reqit: OAuth2 authorization failed — ${(err as Error).message ?? String(err)}`,
        );
      }
    }),
    vscode.commands.registerCommand('reqit.clearCookies', async () => {
      await cookieManager.clear();
      vscode.window.showInformationMessage('Reqit: workspace cookies cleared.');
    }),
    vscode.commands.registerCommand(
      'reqit.showChainPreview',
      (arg?: { preview: string }) => {
        if (arg?.preview) {
          void vscode.window.showInformationMessage(`Reqit: ${arg.preview}`);
        }
      },
    ),
    vscode.commands.registerCommand(
      'reqit.runFile',
      async (arg?: { documentUri: string }) => {
        if (!arg) {
          vscode.window.showWarningMessage('Reqit: use the Run File codelens.');
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.documentUri));
        const { resolve, secretValues } = await envManager.buildResolver();
        const { request } = await import('undici');
        const output = await runHttpFile(doc.getText(), {
          resolve,
          secretValues,
          send: async (options) => {
            const response = await request(options.url, {
              method: options.method,
              headers: options.headers,
              body: options.body,
            });
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers)) {
              headers[name] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
            }
            return {
              status: response.statusCode,
              headers,
              body: await response.body.text(),
            };
          },
        });
        for (const diagnostic of output.diagnostics) {
          vscode.window.showErrorMessage(
            `Reqit: run file line ${diagnostic.line + 1}: ${diagnostic.message}`,
          );
        }
        for (const result of output.results) {
          if (!result.ok) {
            vscode.window.showErrorMessage(`Reqit: run file failed: ${result.error}`);
            continue;
          }
          renderResponse(context, {
            request: {
              method: result.method,
              url: result.url,
              headers: {},
            },
            status: result.status ?? 0,
            headers: result.responseHeaders ?? {},
            body: result.responseBody ?? '',
            elapsedMs: result.elapsedMs,
          });
        }
        chainCodeLensEmitter.fire();
        if (output.ok) {
          vscode.window.showInformationMessage(
            `Reqit: run file completed ${output.results.length} request${output.results.length === 1 ? '' : 's'}.`,
          );
        }
      },
    ),
    vscode.commands.registerCommand(
      'reqit.sendRequest',
      async (arg?: { documentUri: string; requestLineIndex: number }) => {
        if (!arg) {
          vscode.window.showWarningMessage('Reqit: use the Send Request codelens.');
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.documentUri));
        const parsed = parseHttpFile(doc.getText());
        const req = parsed.requests.find((r) => r.requestLineIndex === arg.requestLineIndex);
        if (!req) {
          vscode.window.showErrorMessage('Reqit: request not found at codelens position.');
          return;
        }
        // Enforce the documented per-file name uniqueness BEFORE recording
        // can let two source requests fight over one store name (issue #47
        // review E): duplicates block the send with an actionable error.
        // Only VALID names can collide in the store (invalid ones are
        // never recorded and already warn per-send), so the duplicate scan
        // excludes them and keeps the invalid-name warning behavior.
        const allNames = parsed.requests
          .map((r) => r.directives['name'])
          .filter((n): n is string => n !== undefined && isValidChainName(n));
        const dupDiags = validateRequestNames(allNames);
        if (dupDiags.length > 0) {
          vscode.window.showErrorMessage(
            `Reqit: cannot run chained file — ${dupDiags.slice(0, 3).join('; ')}${dupDiags.length > 3 ? `; and ${dupDiags.length - 3} more` : ''}`,
          );
          return;
        }
        // Surface parser-level bounds (capture-limit truncation) for THIS
        // request instead of silently dropping directives (issue #47 F).
        const parseDiags = parsed.diagnostics.filter(
          (d) => d.line === arg.requestLineIndex && d.message.includes('capture limit'),
        );
        if (parseDiags.length > 0) {
          vscode.window.showWarningMessage(`Reqit: ${parseDiags.map((d) => d.message).join('; ')}`);
        }
        // Recent tracks only attempted validated source requests. No rendered URL,
        // response, body, or secret value is stored; the provider holds hashes.
        treeProvider.recordRecent({
          uriString: doc.uri.toString(),
          requestLineIndex: req.requestLineIndex,
          name: req.name,
          method: req.method,
          url: req.url,
        });
        await runRequest(context, req, envManager, authManager, cookieManager);
      },
    ),
    vscode.commands.registerCommand(
      'reqit.sendGrpcRequest',
      async (arg?: { documentUri: string; requestLineIndex: number }) => {
        if (!arg) {
          vscode.window.showWarningMessage('Reqit: use the Send Request codelens on a .grpc file.');
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.documentUri));
        const { requests, diagnostics } = parseGrpcFile(doc.getText());
        const req = requests.find((r) => r.requestLineIndex === arg.requestLineIndex);
        if (!req) {
          const diag = diagnostics.find((d) => d.line <= arg.requestLineIndex);
          const detail = diag ? ` (${diag.message})` : '';
          vscode.window.showErrorMessage(
            `Reqit: gRPC request not found at codelens position${detail}.`,
          );
          return;
        }
        // Wire runner (server-reflection + mTLS via @grpc/grpc-js) ships in a
        // follow-up PR under issue #24. Until then we render the parsed
        // request into the response panel so users can verify the parser did
        // the right thing and copy things by hand if they need to.
        renderGrpcInfo(context, { request: req });
      },
    ),
    vscode.languages.registerCodeLensProvider({ language: 'http' }, new HttpCodeLensProvider()),
    vscode.languages.registerCodeLensProvider({ language: 'grpc' }, new GrpcCodeLensProvider()),
  );
}

export function deactivate(): void {
  // Abort every live SSE session so no stream outlives the host.
  sseStreams.abortAll();
}

class HttpCodeLensProvider implements vscode.CodeLensProvider {
  readonly onDidChangeCodeLenses = chainCodeLensEmitter.event;
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const { requests } = parseHttpFile(document.getText());
    const lenses: vscode.CodeLens[] = [];
    for (const r of requests) {
      const range = new vscode.Range(r.requestLineIndex, 0, r.requestLineIndex, 0);
      const args = [{ documentUri: document.uri.toString(), requestLineIndex: r.requestLineIndex }];
      const preview = buildChainCodelensPreview(
        { url: r.url, headers: r.headers, body: r.body },
        r.captures,
        chainStore,
      );
      lenses.push(
        new vscode.CodeLens(range, {
          title: '▶ Send Request',
          command: 'reqit.sendRequest',
          arguments: args,
        }),
        ...(r.requestLineIndex === requests[0]?.requestLineIndex
          ? [
              new vscode.CodeLens(range, {
                title: '▶ Run File',
                command: 'reqit.runFile',
                arguments: [{ documentUri: document.uri.toString() }],
              }),
            ]
          : []),
        new vscode.CodeLens(range, {
          title: '$(clippy) Copy as curl',
          command: 'reqit.copyAsCurl',
          arguments: args,
        }),
        new vscode.CodeLens(range, {
          title: preview.title,
          command: 'reqit.showChainPreview',
          arguments: [{ preview: preview.title }],
        }),
      );
    }
    return lenses;
  }
}

class GrpcCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const parsed = parseGrpcFile(document.getText());
    const specs = buildGrpcCodeLenses(parsed, document.uri.toString());
    return specs.map(
      (s) =>
        new vscode.CodeLens(new vscode.Range(s.line, 0, s.line, 0), {
          title: s.title,
          command: s.command,
          arguments: [s.arg],
        }),
    );
  }
}

function buildLastSseTranscript(
  records: readonly SseTranscriptRecord[],
): LastSseTranscript | undefined {
  if (records.length === 0) return undefined;
  const firstTimestamp = records[0]?.timestampMs ?? Date.now();
  return {
    content: serializeSseTranscript(records),
    suggestedFileName: buildSseTranscriptFileName(firstTimestamp),
    eventCount: records.length,
  };
}

async function saveSseTranscript(transcript: LastSseTranscript): Promise<void> {
  const workspace = vscode.workspace.workspaceFolders?.[0];
  const defaultUri = workspace
    ? vscode.Uri.joinPath(workspace.uri, '.requests', '.history', transcript.suggestedFileName)
    : undefined;

  const target = await vscode.window.showSaveDialog({
    saveLabel: 'Save SSE transcript',
    filters: { JSONL: ['jsonl'] },
    defaultUri,
  });
  if (!target) return;

  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(target, '..'));
  await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(transcript.content));
  vscode.window.showInformationMessage(
    `Reqit: saved SSE transcript (${transcript.eventCount} events).`,
  );
}

async function saveLastSseTranscript(): Promise<void> {
  const transcript = lastSseTranscript;
  if (!transcript || !transcript.content) {
    vscode.window.showInformationMessage('Reqit: no SSE transcript captured yet.');
    return;
  }

  try {
    await saveSseTranscript(transcript);
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    vscode.window.showErrorMessage(`Reqit: failed to save SSE transcript — ${message}`);
  }
}

async function buildTlsAgent(tls: TlsMaterial | undefined): Promise<import('undici').Agent | undefined> {
  if (!tls) return undefined;
  const { Agent } = await import('undici');
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const resolveTlsPath = (filePath: string): string =>
    path.isAbsolute(filePath) ? filePath : path.resolve(workspace ?? process.cwd(), '.requests', filePath);
  if (tls.format === 'pfx') {
    if (!tls.pfxPath) throw new Error('mTLS PFX path is missing');
    return new Agent({
      connect: {
        pfx: await readFile(resolveTlsPath(tls.pfxPath)),
        ...(tls.passphrase ? { passphrase: tls.passphrase } : {}),
      },
    });
  }
  if (!tls.certPath || !tls.keyPath) throw new Error('mTLS PEM cert/key paths are missing');
  return new Agent({
    connect: {
      cert: await readFile(resolveTlsPath(tls.certPath)),
      key: await readFile(resolveTlsPath(tls.keyPath)),
      ...(tls.caPath ? { ca: await readFile(resolveTlsPath(tls.caPath)) } : {}),
      ...(tls.passphrase ? { passphrase: tls.passphrase } : {}),
    },
  });
}

async function runRequest(
  context: vscode.ExtensionContext,
  req: ParsedRequest,
  envManager: EnvManager,
  authManager: AuthManager,
  cookieManager: CookieManager,
): Promise<void> {
  // Chain stage FIRST: resolve `{{name.response…}}` / capture references
  // against the run store before environment substitution. Unresolved
  // chain references block the send — a raw `{{login.…}}` on the wire is
  // never what the user meant (issue #47).
  const chainName = req.directives['name'];
  const chained = prepareChainSend(
    { url: req.url, headers: req.headers, body: req.body },
    chainStore,
  );
  if (chained.diagnostics.length > 0) {
    const refs = [...new Set(chained.diagnostics.map((d) => d.variable))].join(', ');
    const details = chained.diagnostics.map((d) => `${d.variable}: ${d.message}`).join('; ');
    vscode.window.showErrorMessage(
      `Reqit: unresolved chain references (${envManager.active}): ${refs} — ${details}`,
    );
    return;
  }
  // A declared-but-invalid `@name` can never be referenced; surface it now
  // rather than recording an unusable entry (recording skips it too).
  if (chainName !== undefined && !isValidChainName(chainName)) {
    vscode.window.showWarningMessage(
      `Reqit: ${validateRequestNames([chainName])[0]} — this response will not be referenceable.`,
    );
  }

  const { resolve, secretValues } = await envManager.buildResolver();
  const substituted = substituteRequest(
    { url: chained.url, headers: chained.headers, body: chained.body },
    { resolve },
  );
  if (substituted.diagnostics.length > 0) {
    const names = [...new Set(substituted.diagnostics.map((d) => d.variable))].join(', ');
    vscode.window.showErrorMessage(`Reqit: unresolved variables (${envManager.active}): ${names}`);
    return;
  }
  let authHeaders: Record<string, string> = {};
  let authQuery: Record<string, string> = {};
  let authTls: TlsMaterial | undefined;
  let authSecretValues: string[] = [];
  const authName = req.directives['auth'];
  if (authName) {
    try {
      const auth = await authManager.buildAuth(authName);
      authHeaders = auth.resolved.headers;
      authQuery = auth.resolved.query;
      authTls = auth.resolved.tls;
      authSecretValues = auth.secretValues;
    } catch (err) {
      vscode.window.showErrorMessage(
        `Reqit: auth '${authName}' failed — ${(err as Error).message ?? String(err)}`,
      );
      return;
    }
  }
  const requestHeaders = Object.fromEntries(
    substituted.headers.map((header) => [header.name, header.value]),
  );
  const mergedHeaders = { ...authHeaders, ...requestHeaders };
  if (!Object.keys(mergedHeaders).some((name) => name.toLowerCase() === 'cookie')) {
    const cookie = cookieManager.cookieHeader(substituted.url);
    if (cookie) mergedHeaders.Cookie = cookie;
  }
  const requestUrl = mergeQuery(substituted.url, authQuery);
  const requestForUndici: ParsedRequest = {
    ...req,
    url: requestUrl,
    headers: Object.entries(mergedHeaders).map(([name, value]) => ({ name, value })),
    body: substituted.body,
  };
  // Compute the redaction set BEFORE the first fallible step whose error
  // text can echo substituted request data (issue #47 review C). Sources:
  // (a) chain-resolved secret captures, (b) the active environment's
  // SecretStorage values — a capture may hold a template like `{{inner}}`
  // that the env stage later expands into the real secret, so the capture
  // value alone never appears in the final wire string. Scrubbing is
  // longest-first with the JSON-escaped form inside `redactSecretText`.
  //
  // Taint closure (issue #47 review F1-R3 + S5): the expansion is not limited
  // to SecretStorage — if a secret's text contains ANY reference the env
  // stage injected (ordinary env var or builtin like `$guid`, which cannot
  // be recomputed), the injected value is what reached the wire for that
  // secret and must join the redaction set. `deriveSecretVariants` closes
  // the set completely: besides each injected component it adds the FULL
  // post-substitution secret (`prefix{{inner}}suffix` → `prefixINsuffix`,
  // including the collapse case where an empty expansion leaves neither the
  // template nor the component as a substring) and chained expansions, with
  // bounded growth for hostile self-referencing templates.
  const renderClosure = deriveSecretVariants(
    [...chained.resolvedSecrets, ...secretValues, ...authSecretValues],
    substituted.injected,
  );
  const renderSecrets = renderClosure.variants;
  // Fail closed on provenance overflow OR a truncated derivation closure
  // while ANY secret is in play (issue #47 review r7 SEC1 + r9): once
  // recording stopped at MAX_INJECTED_RECORDS, or the bounded fixpoint cut
  // off a template expansion, the redaction set may be missing the exact
  // derived value that reached the wire. Block instead of sending an
  // unreconcilable request. With zero secret candidates the closure provably
  // contributes nothing and legitimate huge templated bodies keep working.
  if (
    (chained.resolvedSecrets.length > 0 || secretValues.length > 0 || authSecretValues.length > 0) &&
    (substituted.injectedOverflow || renderClosure.truncated)
  ) {
    vscode.window.showErrorMessage(
      'Reqit: too many substitutions to guarantee secret redaction — request blocked. Reduce templated references (over 1000 recorded substitutions or over-bound secret template expansions) and try again.',
    );
    return;
  }
  // One helper for every user-facing text derived from this request's
  // substitution stage: transport/validator error messages and stacks all
  // route through here (issue #47 review C — a raw exception can embed the
  // secret-bearing URL or bare secret text).
  const redactUserText = (text: string): string =>
    redactSecretText(sanitizeSseErrorText(text, 4000), renderSecrets);
  let opts;
  try {
    opts = toUndiciRequest(requestForUndici);
  } catch (err) {
    vscode.window.showErrorMessage(
      `Reqit: invalid request — ${redactUserText((err as Error).message ?? String(err))}`,
    );
    return;
  }
  // Rendered echo of the request with secret capture values redacted: the
  // wire request carries them, derived surfaces must not (see
  // `redactSecretText`). EVERY string field in the render copy is scrubbed
  // — url, header values, AND body — because the rendered request object
  // crosses into the webview (issue #47 review B2: url+headers-only redaction
  // leaked secret-substituted bodies).
  const renderRequest = {
    ...opts,
    url: redactSecretText(opts.url, renderSecrets),
    headers: Object.fromEntries(
      Object.entries(opts.headers).map(([k, v]) => [k, redactSecretText(String(v), renderSecrets)]),
    ),
    ...(opts.body !== undefined ? { body: redactSecretText(opts.body, renderSecrets) } : {}),
  };

  // Dynamic import — keeps activation cheap and avoids bundling undici into the activation path.
  const { request } = await import('undici');
  let dispatcher: import('undici').Dispatcher | undefined;
  try {
    dispatcher = await buildTlsAgent(authTls);
  } catch (err) {
    vscode.window.showErrorMessage(
      `Reqit: mTLS configuration failed — ${(err as Error).message ?? String(err)}`,
    );
    return;
  }
  const started = Date.now();
  // Register the session BEFORE the first byte arrives so `Stop stream`
  // can also cancel a request hanging on response headers (the SSE stop
  // acceptance path must reach every live lifecycle state).
  const stream = sseStreams.start();
  try {
    const res = await request(opts.url, {
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
      signal: stream.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
    const responseHeaders: Record<string, string> = Object.fromEntries(
      Object.entries(res.headers).map(([k, v]) => [
        k,
        Array.isArray(v) ? v.join(', ') : String(v ?? ''),
      ]),
    );
    const setCookieHeaders = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie'] as string[]
      : typeof res.headers['set-cookie'] === 'string'
        ? [res.headers['set-cookie']]
        : [];
    if (setCookieHeaders.length > 0) {
      await cookieManager.storeResponse(opts.url, setCookieHeaders);
    }
    // Recorded request bodies are scrubbed with the SAME redaction set the
    // render echo uses (issue #47 review F1-R3): the store outlives the
    // current environment, so `{{name.request.body.$…}}` must never be able
    // to re-surface a secret that was only current at record time. The wire
    // request keeps the real body; only the STORE copy is scrubbed — via
    // the JSON-aware scrubber so a numeric/boolean secret cannot break
    // `{{name.request.body.$…}}` references to UNRELATED fields for the
    // rest of the run (issue #47 review r7 LOGIC3).
    // Refusal contract (issue #47 review r11): when no scrub candidate can
    // be BOTH valid JSON AND secret-free (a secret lives in the JSON
    // structure itself), the scrubber returns `null` and the store records
    // an EMPTY body — the truthful "no recordable body" state. Later
    // `{{name.request.body.$…}}` references then fail closed with the
    // actionable "not valid JSON" diagnostic instead of either leaking the
    // secret or silently serving corrupt JSON. The wire request is
    // unaffected; only referenceability is refused.
    const recordedBody = scrubRecordedBody(opts.body ?? '', renderSecrets) ?? '';
    if (isSseResponse(res.headers)) {
      // SSE streams have no single response body to capture from; record
      // the exchange with an empty body so at least `{{name.response.status}}`
      // and header references resolve downstream. Event-level capture is
      // outside this slice.
      const sseRecord = recordChainExchange(chainStore, chainName, req.captures, recordedBody, {
        received: true,
        status: res.statusCode,
        headers: responseHeaders,
        body: '',
      });
      reportCaptureDiagnostics(sseRecord.diagnostics);
      chainCodeLensEmitter.fire();
      // The TRANSPORT keeps the real wire `opts` (reconnects replay it —
      // secrets must survive there); only the VIEW copy is redacted
      // (issue #47 review B1).
      await streamSseResponse(
        context,
        req,
        opts,
        renderRequest,
        res,
        responseHeaders,
        started,
        stream,
        renderSecrets,
      );
      return;
    }
    const bodyText = await readTextWithByteLimit(
      res.body as AsyncIterable<Uint8Array | string>,
      DEFAULT_RESOURCE_LIMITS.responseBodyBytes,
    );
    const elapsedMs = Date.now() - started;
    const exchangeRecord = recordChainExchange(chainStore, chainName, req.captures, recordedBody, {
      received: true,
      status: res.statusCode,
      headers: responseHeaders,
      body: bodyText,
    });
    reportCaptureDiagnostics(exchangeRecord.diagnostics);
    chainCodeLensEmitter.fire();
    renderResponse(context, {
      request: renderRequest,
      status: res.statusCode,
      headers: responseHeaders,
      body: bodyText,
      elapsedMs,
    });
  } catch (err) {
    const elapsedMs = Date.now() - started;
    // Transport failure / user cancellation: record NOTHING. Downstream
    // chain references keep failing loudly against the last genuinely
    // received state (issue #47 error semantics).
    if (stream.signal.aborted) {
      // The user stopped this request while it was waiting for response
      // headers: `Stop stream` already reported it; don't double-report
      // a deliberate cancellation as a transport failure.
      return;
    }
    const message = redactUserText((err as Error).message ?? String(err));
    vscode.window.showErrorMessage(`Reqit: request failed — ${message}`);
    renderResponse(context, {
      request: renderRequest,
      status: 0,
      headers: {},
      body: `// Error after ${elapsedMs}ms\n${redactUserText((err as Error).stack ?? (err as Error).message ?? String(err))}`,
      elapsedMs,
    });
  } finally {
    // Deregister unconditionally: `release()` is idempotent and never
    // aborts, so this covers non-SSE responses, request failures, AND a
    // throw inside streamSseResponse's setup before its own finally is
    // reached. By the time this runs the SSE driver has settled (or its
    // setup threw), so no live session is deregistered early.
    stream.release();
  }
}

/**
 * Drive an SSE response into the streaming response webview.
 *
 * Detection lives in the caller (`isSseResponse`). This helper owns:
 *   - decoding the undici body stream into UTF-8 text chunks,
 *   - handing them to the pure {@link runSseTransport} driver,
 *   - refreshing the webview after each event (throttled to a paint),
 *   - surfacing @sse-until compile errors as a warning note without
 *     killing the stream.
 *
 * Reconnect / `Last-Event-ID` is wired through the pure core transport
 * helper (`runSseTransportWithReconnect`) with a bounded reconnect budget.
 * The extension adapter only opens sockets and paints the webview.
 */
async function streamSseResponse(
  context: vscode.ExtensionContext,
  req: ParsedRequest,
  opts: import('../core/request.js').UndiciRequestOptions,
  viewOpts: import('../core/request.js').UndiciRequestOptions,
  res: { statusCode: number; body: AsyncIterable<unknown> },
  responseHeaders: Record<string, string>,
  _started: number,
  stream: SseStreamHandle,
  renderSecrets: readonly string[],
): Promise<void> {
  // `opts` is the REAL wire request and stays exclusive to the transport
  // (reconnects replay it verbatim); `viewOpts` is the redacted copy that
  // may cross into the rendered panel (issue #47 review B1).
  const requestForView = viewOpts;
  const directives = sseOptionsFromDirectives(req.directives);
  const events: SseRenderEvent[] = [];
  const transcriptRecords: SseTranscriptRecord[] = [];
  lastSseTranscript = undefined;
  const initialNote =
    directives.diagnostics.length > 0
      ? `SSE directives ignored: ${directives.diagnostics.map((d) => `${d.directive} (${d.message})`).join('; ')}`
      : undefined;
  const state: SseRenderState = {
    request: requestForView,
    status: res.statusCode,
    headers: responseHeaders,
    elapsedMs: 0,
    events,
    streaming: true,
    ...(initialNote !== undefined ? { note: initialNote } : {}),
    // The webview "Stop stream" button routes here via the validated
    // message channel. `stream.abort()` is idempotent and id-scoped: it
    // only ever stops THIS session (never whatever happens to be last).
    onStop: () => {
      stream.abort();
    },
  };
  const handle = renderSseResponse(context, state);
  // The registry handle is created by the caller (before the first byte)
  // and owned here until the driver settles; `stream.release()` below is
  // the single deregistration point for the SSE path.

  /**
   * Destroy the live HTTP body when the user stops the stream (or the
   * extension deactivates), so the socket is released immediately instead
   * of lingering until the server closes it. Rejections from a destroyed
   * body are absorbed by the transport's abort race in `runSseTransport`.
   */
  const destroyBodyOnStop = (body: { destroy?: () => void } | AsyncIterable<unknown>): void => {
    const destroyable = body as { destroy?: () => void };
    if (typeof destroyable.destroy === 'function') {
      try {
        destroyable.destroy();
      } catch {
        // Body already gone — nothing to release.
      }
    }
  };
  closeOnAbort(stream.signal, () => {
    destroyBodyOnStop(res.body);
  });

  const decodeBody = (body: AsyncIterable<Uint8Array | string>): AsyncIterable<string> =>
    (async function* (): AsyncGenerator<string> {
      const decoder = new TextDecoder('utf-8');
      for await (const chunk of body) {
        if (typeof chunk === 'string') {
          yield chunk;
        } else {
          yield decoder.decode(chunk, { stream: true });
        }
      }
      const tail = decoder.decode();
      if (tail.length > 0) yield tail;
    })();

  let usedInitialResponse = false;
  const { request } = await import('undici');

  const options: Parameters<typeof runSseTransportWithReconnect>[0] = {
    connect: async ({ headers }) => {
      if (!usedInitialResponse) {
        usedInitialResponse = true;
        return decodeBody(res.body as AsyncIterable<Uint8Array | string>);
      }
      const reconnectResponse = await request(opts.url, {
        method: opts.method,
        headers: {
          ...opts.headers,
          ...headers,
        },
        body: opts.body,
        // Bind the reconnect request to the stream's stop signal so a
        // "Stop stream" during connect() cancels the in-flight socket
        // instead of resolving later with an orphaned body.
        signal: stream.signal,
      });
      if (
        !isSseResponse(reconnectResponse.headers as Record<string, string | string[] | undefined>)
      ) {
        const contentType = reconnectResponse.headers['content-type'];
        const contentTypeText = Array.isArray(contentType)
          ? contentType.join(', ')
          : String(contentType ?? 'unknown');
        throw new Error(
          `SSE reconnect response is not event-stream (content-type=${contentTypeText})`,
        );
      }
      state.status = reconnectResponse.statusCode;
      state.headers = Object.fromEntries(
        Object.entries(reconnectResponse.headers).map(([k, v]) => [
          k,
          Array.isArray(v) ? v.join(', ') : String(v ?? ''),
        ]),
      );
      closeOnAbort(stream.signal, () => {
        destroyBodyOnStop(reconnectResponse.body);
      });
      return decodeBody(reconnectResponse.body.setEncoding('utf8'));
    },
    signal: stream.signal,
    onEvent: (event, meta) => {
      const eventTimestampMs = Date.now();
      events.push({ event, meta, timestamp: new Date(eventTimestampMs).toISOString() });
      // Capture through the production allowlist boundary: even though
      // `opts` (auth headers included) is in scope here, only the three
      // record fields can enter the transcript.
      // The transcript is a PERSISTED derived surface (saved .jsonl outlives
      // the session), so it gets the canonical redaction pass the documented
      // boundary requires (issue #47 review r7 SEC3 + r9: `type` and
      // `lastEventId` are attacker-controlled strings too). The LIVE view
      // above keeps the raw event data — the accepted display boundary.
      transcriptRecords.push(
        pickSseTranscriptRecord({
          event: {
            // Avoid copying retry from the raw event by default. It is
            // conditionally reintroduced below only when its decimal text
            // carries no secret substring.
            type: redactSecretText(event.type, renderSecrets),
            data: redactSecretText(event.data, renderSecrets),
            ...(event.lastEventId !== undefined
              ? { lastEventId: redactSecretText(event.lastEventId, renderSecrets) }
              : {}),
            // Numeric retry field: mask by OMISSION whenever its serialized
            // form CONTAINS a known secret (r10 — numeric values cannot carry
            // a string redaction marker without breaking the JSONL schema).
            ...(typeof event.retry === 'number' &&
            redactSecretText(String(event.retry), renderSecrets) === String(event.retry)
              ? { retry: event.retry }
              : {}),
          },
          index: meta.index,
          timestampMs: eventTimestampMs,
          sentRequest: opts,
        }),
      );
      state.elapsedMs = meta.elapsedMs;
      handle.update({ ...state, events: [...events] });
    },
    ...(directives.options.until !== undefined ? { until: directives.options.until } : {}),
    ...(directives.options.maxEvents !== undefined
      ? { maxEvents: directives.options.maxEvents }
      : {}),
    ...(directives.options.maxDurationMs !== undefined
      ? { maxDurationMs: directives.options.maxDurationMs }
      : {}),
    ...(directives.options.idleMs !== undefined ? { idleMs: directives.options.idleMs } : {}),
  };

  try {
    const result = await runSseTransportWithReconnect(options);
    const parts: string[] = [];
    if (initialNote) parts.push(initialNote);
    if (result.untilError) parts.push(`@sse-until error: ${result.untilError}`);
    if (result.reconnectCount > 0) {
      parts.push(`reconnected ${result.reconnectCount}x`);
    }
    if (result.reason === 'reconnect-limit') {
      parts.push('reconnect limit reached');
    }
    const finalNote = parts.length > 0 ? parts.join(' | ') : undefined;
    handle.update({
      ...state,
      streaming: false,
      stopReason: result.reason,
      elapsedMs: result.durationMs,
      events: [...events],
      ...(finalNote !== undefined ? { note: finalNote } : {}),
    });
    // Dispose the message channel IMMEDIATELY after the terminal render —
    // BEFORE awaiting the transcript prompt, which can stay unresolved
    // indefinitely. A completed session must never keep a live stop
    // listener (or panel ownership) while the user decides on the save.
    // Idempotent; the finally below stays as the failure-path net.
    handle.dispose();

    lastSseTranscript = buildLastSseTranscript(transcriptRecords);
    // The driver has finished: deregister BEFORE awaiting any follow-up
    // prompt, so `Stop stream` can never report or touch this dead
    // session while the user decides on the transcript save. (release()
    // is idempotent; the finally below stays as a failure-path net.)
    stream.release();
    if (lastSseTranscript !== undefined) {
      const transcript = lastSseTranscript;
      const action = await vscode.window.showInformationMessage(
        `Reqit: SSE stream captured ${transcript.eventCount} events.`,
        'Save transcript',
      );
      if (action === 'Save transcript') {
        try {
          await saveSseTranscript(transcript);
        } catch (err) {
          const message = (err as Error).message ?? String(err);
          vscode.window.showWarningMessage(
            `Reqit: stream completed but transcript save failed — ${message}`,
          );
        }
      }
    }
  } catch (err) {
    // Same redaction discipline as the plain path (issue #47 review C): a
    // transport error can embed the secret-bearing URL or bare secret text.
    const message = redactSecretText(
      sanitizeSseErrorText((err as Error).message ?? String(err)),
      renderSecrets,
    );
    lastSseTranscript = buildLastSseTranscript(transcriptRecords);
    handle.update({
      ...state,
      streaming: false,
      stopReason: 'end-of-stream',
      events: [...events],
      note: `SSE transport failed: ${message}`,
    });
    vscode.window.showErrorMessage(`Reqit: SSE stream failed \u2014 ${message}`);
  } finally {
    // Driver finished (naturally, stopped, or failed): deregister so a
    // later `Stop stream` never targets a dead session. Idempotent and
    // never aborts, so the transcript above is unaffected.
    stream.release();
    // Release the webview message channel and panel ownership too, on
    // EVERY terminal path (success, stop, transport failure): a completed
    // session must never keep a live stop listener behind the rendered
    // (now dead) button.
    handle.dispose();
  }
}
