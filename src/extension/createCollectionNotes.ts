import * as vscode from 'vscode';
import { RequestsTreeProvider } from './requestsTree.js';

/** Prepare local collection notes without writing through an unconfined URI. */
export async function createCollectionNotes(tree: RequestsTreeProvider, node?: unknown): Promise<void> {
  if (node === undefined || !tree.isFolderNode(node)) return;
  const workspace = (vscode.workspace.workspaceFolders ?? []).find((folder) =>
    folder.uri.scheme === 'file' && folder.uri.authority === node.uri.authority &&
    node.uri.path.startsWith(`${folder.uri.path.replace(/\/$/, '')}/.requests/`));
  if (node.uri.scheme !== 'file' || !workspace) return;
  const root = vscode.Uri.joinPath(workspace.uri, '.requests');
  try {
    let current = node.uri;
    while (current.path.length >= root.path.length) {
      const stat = await vscode.workspace.fs.stat(current);
      if ((stat.type & vscode.FileType.SymbolicLink) !== 0 ||
          (stat.type & vscode.FileType.Directory) === 0) return;
      if (current.path === root.path) break;
      current = current.with({ path: current.path.slice(0, current.path.lastIndexOf('/')) });
    }
    const target = vscode.Uri.joinPath(node.uri, 'README.md');
    let exists = false;
    try {
      await vscode.workspace.fs.stat(target);
      exists = true;
    } catch {
      // Create a new portable documentation file.
    }
    if (!exists) {
      const edit = new vscode.WorkspaceEdit();
      edit.createFile(target, { overwrite: false, ignoreIfExists: false });
      edit.insert(target, new vscode.Position(0, 0), '# Collection notes\n');
      if (!await vscode.workspace.applyEdit(edit)) {
        vscode.window.showWarningMessage('Reqit: collection notes were not created.');
        return;
      }
    }
    const document = await vscode.workspace.openTextDocument(target);
    await vscode.window.showTextDocument(document);
    vscode.window.showInformationMessage('Reqit: collection notes are stored as README.md beside the requests.');
    tree.refresh();
  } catch {
    vscode.window.showWarningMessage('Reqit: could not open a collection notes template.');
  }
}
