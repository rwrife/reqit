import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import {
  CookieJar,
  cookieSchema,
  type Cookie,
  type CookieJarSnapshot,
} from '../core/cookieJar.js';

export class CookieManager implements vscode.Disposable {
  private jar = new CookieJar();

  constructor(private readonly context: vscode.ExtensionContext) {}

  async init(): Promise<void> {
    if (!this.context.secrets?.get) return;
    const raw = await this.context.secrets.get(this.secretKey());
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const valid = parsed
        .map((item) => cookieSchema.safeParse(item))
        .filter((result): result is { success: true; data: Cookie } => result.success)
        .map((result) => result.data);
      this.jar = new CookieJar(valid);
    } catch {
      await this.context.secrets.delete(this.secretKey());
    }
  }

  snapshot(domain?: string): CookieJarSnapshot {
    return this.jar.snapshot(Date.now(), domain);
  }

  async storeResponse(url: string, setCookieHeaders: readonly string[]): Promise<void> {
    this.jar.setFromResponse(url, setCookieHeaders, Date.now());
    await this.persist();
  }

  cookieHeader(url: string): string | undefined {
    return this.jar.getCookieHeader(url, Date.now());
  }

  async clear(): Promise<void> {
    this.jar.clear();
    if (!this.context.secrets?.delete) return;
    await this.context.secrets.delete(this.secretKey());
  }

  async clearDomain(domain: string): Promise<void> {
    this.jar.clearDomain(domain);
    await this.persist();
  }

  dispose(): void {}

  private async persist(): Promise<void> {
    if (!this.context.secrets?.store) return;
    await this.context.secrets.store(
      this.secretKey(),
      JSON.stringify(this.jar.snapshot(Date.now())),
    );
  }

  private secretKey(): string {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? 'no-workspace';
    const id = createHash('sha256').update(folder).digest('hex');
    return `reqit.cookies.local-v1.${id}`;
  }
}
