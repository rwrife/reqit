import * as vscode from 'vscode';
import { sanitizeNewRequestFolderName } from '../core/createFolder.js';
import { RequestsTreeProvider } from './requestsTree.js';

async function approvedFolder(
  tree: RequestsTreeProvider,
  node: unknown,
): Promise<{ workspace: vscode.WorkspaceFolder; uri: vscode.Uri } | undefined> {
  if (!tree.isFolderNode(node)) return undefined;
  const workspace = (vscode.workspace.workspaceFolders ?? []).find((folder) =>
    node.uri.scheme === folder.uri.scheme &&
    node.uri.authority === folder.uri.authority &&
    node.uri.path.startsWith(`${folder.uri.path.replace(/\/$/, '')}/.requests/`),
  );
  return workspace ? { workspace, uri: node.uri } : undefined;
}

async function assertSafeFolderChain(root: vscode.Uri, uri: vscode.Uri): Promise<boolean> {
  try {
    let current = uri;
    while (current.path.length >= root.path.length) {
      const stat = await vscode.workspace.fs.stat(current);
      if ((stat.type & vscode.FileType.SymbolicLink) !== 0) return false;
      if ((stat.type & vscode.FileType.Directory) === 0) return false;
      if (current.path === root.path) return true;
      current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
    }
  } catch {
    return false;
  }
  return false;
}

function parentUri(uri: vscode.Uri): vscode.Uri {
  const slash = uri.path.lastIndexOf('/');
  return uri.with({ path: slash > 0 ? uri.path.slice(0, slash) : '/' });
}

export async function renameCollectionFolder(tree: RequestsTreeProvider, node?: unknown): Promise<void> {
  const target = await approvedFolder(tree, node);
  if (!target) return;
  const root = vscode.Uri.joinPath(target.workspace.uri, '.requests');
  if (!await assertSafeFolderChain(root, target.uri)) return;
  const proposed = await vscode.window.showInputBox({
    title: 'Rename Collection Folder',
    prompt: 'Enter a new portable folder name',
    value: target.uri.path.slice(target.uri.path.lastIndexOf('/') + 1),
    validateInput: (value) => sanitizeNewRequestFolderName(value)
      ? null
      : 'Use 1–128 letters, digits, dots, _ or -; no paths',
  });
  if (!proposed) return;
  const name = sanitizeNewRequestFolderName(proposed);
  if (!name) return;
  const destination = vscode.Uri.joinPath(parentUri(target.uri), name);
  if (destination.toString() === target.uri.toString()) return;
  try {
    await vscode.workspace.fs.stat(destination);
    vscode.window.showWarningMessage('Reqit: folder not renamed; destination already exists.');
  } catch {
    if (!await assertSafeFolderChain(root, target.uri)) return;
    try {
      await vscode.workspace.fs.rename(target.uri, destination, { overwrite: false });
      tree.refresh();
    } catch {
      vscode.window.showWarningMessage('Reqit: folder was not renamed; destination may have changed.');
    }
  }
}

export async function duplicateCollectionFolder(tree: RequestsTreeProvider, node?: unknown): Promise<void> {
  const target = await approvedFolder(tree, node);
  if (!target) return;
  const root = vscode.Uri.joinPath(target.workspace.uri, '.requests');
  if (!await assertSafeFolderChain(root, target.uri)) return;
  const sourceName = target.uri.path.slice(target.uri.path.lastIndexOf('/') + 1);
  const name = sanitizeNewRequestFolderName(`${sourceName}-copy`);
  if (!name) return;
  const destination = vscode.Uri.joinPath(parentUri(target.uri), name);
  try {
    await vscode.workspace.fs.stat(destination);
    vscode.window.showWarningMessage('Reqit: folder not duplicated; destination already exists.');
    return;
  } catch {
    // missing as expected
  }

  const copyDirectory = async (from: vscode.Uri, to: vscode.Uri): Promise<void> => {
    await vscode.workspace.fs.createDirectory(to);
    const entries = await vscode.workspace.fs.readDirectory(from);
    for (const [entryName, entryType] of entries) {
      if (entryType & vscode.FileType.SymbolicLink) continue;
      const source = vscode.Uri.joinPath(from, entryName);
      const copy = vscode.Uri.joinPath(to, entryName);
      if (entryType & vscode.FileType.Directory) await copyDirectory(source, copy);
      if (entryType & vscode.FileType.File) {
        await vscode.workspace.fs.writeFile(copy, await vscode.workspace.fs.readFile(source));
      }
    }
  };
  try {
    await copyDirectory(target.uri, destination);
    tree.refresh();
  } catch {
    vscode.window.showWarningMessage('Reqit: folder was not duplicated completely.');
  }
}

export async function deleteCollectionFolder(tree: RequestsTreeProvider, node?: unknown): Promise<void> {
  const target = await approvedFolder(tree, node);
  if (!target) return;
  const root = vscode.Uri.joinPath(target.workspace.uri, '.requests');
  if (!await assertSafeFolderChain(root, target.uri)) return;
  const name = target.uri.path.slice(target.uri.path.lastIndexOf('/') + 1);
  const confirm = await vscode.window.showWarningMessage(
    `Delete collection folder “${name}” and all of its local files?`,
    { modal: true },
    'Delete',
  );
  if (confirm !== 'Delete') return;
  if (!await assertSafeFolderChain(root, target.uri)) return;
  try {
    await vscode.workspace.fs.delete(target.uri, { recursive: true, useTrash: true });
    tree.refresh();
  } catch {
    vscode.window.showWarningMessage('Reqit: folder was not deleted.');
  }
}
