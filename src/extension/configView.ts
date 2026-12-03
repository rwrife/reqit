import * as vscode from 'vscode';
import type { AuthManager } from './authManager.js';
import type { CookieManager } from './cookieManager.js';
import type { EnvManager } from './envManager.js';

export class ConfigView {
  private panel: vscode.WebviewPanel | undefined;

  constructor(
    private readonly env: EnvManager,
    private readonly auth: AuthManager,
    private readonly cookies: CookieManager,
  ) {}

  async show(): Promise<void> {
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'reqit.config',
        'Reqit Configuration',
        vscode.ViewColumn.Active,
        { enableScripts: true },
      );
      this.panel.onDidDispose(() => {
        this.panel = undefined;
      });
      this.panel.webview.onDidReceiveMessage(async (message: { type?: string; domain?: string }) => {
        if (message.type === 'clearCookies') {
          await this.cookies.clear();
        } else if (message.type === 'clearCookieDomain' && message.domain) {
          await this.cookies.clearDomain(message.domain);
        }
        await this.refresh();
      });
    }
    await this.refresh();
    this.panel.reveal(vscode.ViewColumn.Active);
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private async refresh(): Promise<void> {
    if (!this.panel) return;
    await this.env.reload();
    await this.auth.reload();
    const environment = this.env.active;
    const envRows = this.env.envRows().map((row) => ({
      environment,
      ...row,
    }));
    const authRows = this.auth.availableProfiles.map((name) => ({
      name,
      profile: this.auth.inspect(name),
    }));
    const cookieRows = this.cookies.snapshot();
    this.panel.webview.html = this.html(envRows, authRows, cookieRows);
  }

  private escape(value: unknown): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private html(
    envRows: Array<{ environment: string; name: string; initial: unknown; current: unknown; secret: boolean }>,
    authRows: Array<{ name: string; profile: Record<string, unknown> | undefined }>,
    cookieRows: Array<{ name: string; domain: string; path: string; expiresAtMs?: number; secure: boolean; httpOnly: boolean }>,
  ): string {
    const envTable = envRows.length
      ? envRows.map((row) => `
          <tr><td>${this.escape(row.environment)}</td><td>${this.escape(row.name)}</td>
          <td>${row.secret ? 'SecretStorage (redacted)' : this.escape(row.initial)}</td>
          <td>${row.secret ? 'SecretStorage (redacted)' : this.escape(row.current)}</td>
          <td>${row.secret ? 'Yes' : 'No'}</td></tr>`).join('')
      : '<tr><td colspan="5">No environment variables</td></tr>';
    const authTable = authRows.length
      ? authRows.map((row) => `
          <tr><td>${this.escape(row.name)}</td><td><code>${this.escape(JSON.stringify(row.profile))}</code></td></tr>`).join('')
      : '<tr><td colspan="2">No auth profiles</td></tr>';
    const cookieTable = cookieRows.length
      ? cookieRows.map((row) => `
          <tr><td>${this.escape(row.name)}</td><td>${this.escape(row.domain)}</td><td>${this.escape(row.path)}</td>
          <td>${row.expiresAtMs ? this.escape(new Date(row.expiresAtMs).toISOString()) : 'Session'}</td>
          <td>${row.secure ? 'Yes' : 'No'}</td><td>${row.httpOnly ? 'Yes' : 'No'}</td></tr>`).join('')
      : '<tr><td colspan="6">No cookies</td></tr>';
    return `<!doctype html><html><body>
      <style>
        body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:16px}
        table{border-collapse:collapse;width:100%;margin:8px 0 24px}th,td{border:1px solid var(--vscode-panel-border);padding:8px;text-align:left}
        th{background:var(--vscode-editorWidget-background)}button{margin-right:8px}
        code{white-space:pre-wrap}
      </style>
      <h1>Reqit Configuration</h1>
      <h2>Environments</h2>
      <table><thead><tr><th>Environment</th><th>Variable</th><th>Initial</th><th>Current</th><th>Secret</th></tr></thead><tbody>${envTable}</tbody></table>
      <h2>Auth profiles</h2>
      <table><thead><tr><th>Profile</th><th>Effective shape (secrets redacted)</th></tr></thead><tbody>${authTable}</tbody></table>
      <h2>Cookies</h2>
      <button id="clearCookies">Clear all workspace cookies</button>
      <table><thead><tr><th>Name</th><th>Domain</th><th>Path</th><th>Expiry</th><th>Secure</th><th>HTTP-only</th></tr></thead><tbody>${cookieTable}</tbody></table>
      <script>
        const vscode=acquireVsCodeApi();
        document.getElementById('clearCookies').addEventListener('click',()=>vscode.postMessage({type:'clearCookies'}));
      </script>
    </body></html>`;
  }
}
