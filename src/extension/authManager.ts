import * as vscode from 'vscode';
import * as http from 'node:http';
import {
  applyAuth,
  listAuthSecretRefs,
  parseAuthFile,
  type AuthFile,
  type OAuth2TokenResolver,
  type ResolvedAuth,
} from '../core/auth.js';
import { isSecretMarker } from '../core/auth.js';
import {
  buildAuthCodeBody,
  buildAuthorizationUrl,
  buildClientCredentialsBody,
  generatePkce,
  generateState,
  parseAuthorizationRedirect,
  parseTokenResponse,
} from '../core/oauth2.js';

const AUTH_PREFIX = 'reqit.auth.';
const OAUTH_PREFIX = 'reqit.oauth.';

interface CachedOAuthToken {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresAtMs?: number;
}

export class AuthManager implements vscode.Disposable {
  private profiles: AuthFile = {};
  private loadError: string | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {
    // Reloaded by its configuration command and send path. Avoid adding
    // another workspace watcher to keep request-tree watch ownership isolated.
  }

  private readonly disposables: vscode.Disposable[] = [];

  get availableProfiles(): string[] {
    return Object.keys(this.profiles);
  }

  get loadErrorMessage(): string | undefined {
    return this.loadError;
  }

  async init(): Promise<void> {
    if (!this.context.secrets) return;
    await this.reload();
  }

  async reload(): Promise<void> {
    if (!this.context.secrets) return;
    const uri = this.authFileUri();
    if (!uri) {
      this.profiles = {};
      this.loadError = undefined;
      return;
    }
    try {
      const parsed = parseAuthFile(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'));
      if (parsed.ok) {
        this.profiles = parsed.profiles;
        this.loadError = undefined;
      } else {
        this.profiles = {};
        this.loadError = parsed.error;
      }
    } catch {
      this.profiles = {};
      this.loadError = undefined;
    }
  }

  async buildAuth(name: string): Promise<{
    resolved: ResolvedAuth;
    secretValues: string[];
  }> {
    const profile = this.profiles[name];
    if (!profile) throw new Error(`Auth profile '${name}' is not defined`);

    const secretValues: string[] = [];

    for (const ref of listAuthSecretRefs(this.profiles)) {
      if (ref.profile !== name) continue;
      const value = await this.getSecret(name, ref.field);
      if (value !== undefined) {
        this.secretCache.set(`${name}.${ref.field}`, value);
        secretValues.push(value);
      }
    }
    const cachedOAuth = await this.context.secrets.get(this.oauthKey(name));
    if (cachedOAuth) {
      try {
        const parsed = JSON.parse(cachedOAuth) as CachedOAuthToken;
        if (parsed.expiresAtMs === undefined || parsed.expiresAtMs > Date.now()) {
          this.oauthCache.set(name, parsed);
        }
      } catch {
        // Ignore malformed cache entries; obtaining a fresh token remains explicit.
      }
    }

    const oauthResolver: OAuth2TokenResolver = (profileName, auth) =>
      this.resolveOAuthTokenSync(profileName, auth);

    const resolved = applyAuth({
      name,
      profile,
      resolve: (profileName, field) =>
        this.resolveSecretSync(profileName, field),
      resolveOAuthToken: oauthResolver,
    });
    void this.ensureOAuthToken(name, profile);
    return { resolved, secretValues };
  }

  inspect(name: string): Record<string, unknown> | undefined {
    const profile = this.profiles[name];
    if (!profile) return undefined;
    return JSON.parse(JSON.stringify(profile, (_key, value) =>
      isSecretMarker(value) ? { $secret: true, redacted: true } : value,
    )) as Record<string, unknown>;
  }

  listSecretRefs(): Array<{ profile: string; field: string }> {
    return listAuthSecretRefs(this.profiles);
  }

  async setSecret(profile: string, field: string): Promise<void> {
    const value = await vscode.window.showInputBox({
      title: `Reqit auth secret: ${profile}.${field}`,
      prompt: 'Stored in VS Code SecretStorage. Never written to auth JSON or Git.',
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return;
    await this.context.secrets.store(this.secretKey(profile, field), value);
  }

  async authorizeOAuth2(name: string): Promise<void> {
    const profile = this.profiles[name];
    if (!profile || profile.type !== 'oauth2') {
      throw new Error(`OAuth2 profile '${name}' is not defined`);
    }
    if (profile.flow === 'clientCredentials') {
      const clientSecret = typeof profile.clientSecret === 'string'
        ? profile.clientSecret
        : await this.getSecret(name, 'clientSecret');
      if (!clientSecret) throw new Error(`Missing secret for ${name}.clientSecret`);
      const { request } = await import('undici');
      const body = buildClientCredentialsBody(profile, clientSecret);
      const res = await request(profile.tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
      });
      const text = await res.body.text();
      const token = parseTokenResponse({ status: res.statusCode, body: text });
      await this.storeOAuthToken(name, token.accessToken, token.tokenType, token.refreshToken, token.expiresAtMs);
      return;
    }

    const pkce = generatePkce();
    const state = generateState();
    const redirect = new URL(profile.redirectUri);
    const port = redirect.port ? Number(redirect.port) : (redirect.protocol === 'https:' ? 443 : 80);
    const expectedPath = redirect.pathname || '/';
    let server: http.Server | undefined;
    const completion = new Promise<void>((resolve, reject) => {
      server = http.createServer(async (req, res) => {
        try {
          const redirectUrl = new URL(req.url ?? '/', redirect);
          if (redirectUrl.pathname !== expectedPath) {
            res.writeHead(404).end('Not found');
            return;
          }
          const parsed = parseAuthorizationRedirect(redirectUrl.toString(), state);
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Reqit authorization complete. You can close this window.');

          const clientSecret = typeof profile.clientSecret === 'string'
            ? profile.clientSecret
            : await this.getSecret(name, 'clientSecret');
          const body = buildAuthCodeBody({
            profile,
            code: parsed.code,
            verifier: pkce.verifier,
            clientSecret,
          });
          const { request } = await import('undici');
          const tokenRes = await request(profile.tokenUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              accept: 'application/json',
            },
            body,
          });
          const tokenText = await tokenRes.body.text();
          const token = parseTokenResponse({ status: tokenRes.statusCode, body: tokenText });
          await this.storeOAuthToken(name, token.accessToken, token.tokenType, token.refreshToken, token.expiresAtMs);
          server?.close();
          resolve();
        } catch (err) {
          server?.close();
          reject(err);
        }
      });
      server.listen(port, redirect.hostname || '127.0.0.1');
      server.once('error', reject);
    });
    await new Promise<void>((resolve, reject) => {
      if (!server) return reject(new Error('OAuth2 loopback listener failed to start'));
      if (server.listening) return resolve();
      server.once('listening', resolve);
      server.once('error', reject);
    });

    const authorizationUrl = buildAuthorizationUrl({
      profile,
      state,
      codeChallenge: pkce.challenge,
    });
    await vscode.env.openExternal(vscode.Uri.parse(authorizationUrl));
    await completion;
  }

  async openAuthFile(): Promise<void> {
    const uri = this.authFileUri();
    if (!uri) {
      void vscode.window.showErrorMessage('Reqit: open a workspace folder first.');
      return;
    }
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.writeFile(
        uri,
        Buffer.from('{}\n', 'utf8'),
      );
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  }

  private async storeOAuthToken(
    name: string,
    accessToken: string,
    tokenType: string,
    refreshToken?: string,
    expiresAtMs?: number,
  ): Promise<void> {
    const cached: CachedOAuthToken = {
      accessToken,
      tokenType,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    };
    this.oauthCache.set(name, cached);
    await this.context.secrets.store(this.oauthKey(name), JSON.stringify(cached));
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }

  private authFileUri(): vscode.Uri | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return undefined;
    return vscode.Uri.joinPath(folder.uri, '.requests', '.http-auth.json');
  }

  private secretKey(profile: string, field: string): string {
    return `${AUTH_PREFIX}${profile}.${field}`;
  }

  private async getSecret(profile: string, field: string): Promise<string | undefined> {
    return this.context.secrets.get(this.secretKey(profile, field));
  }

  private secretCache = new Map<string, string>();

  private resolveSecretSync(profile: string, field: string): string | undefined {
    const key = `${profile}.${field}`;
    return this.secretCache.get(key);
  }

  private resolveOAuthTokenSync(
    profile: string,
    _auth: unknown,
  ): { accessToken: string; tokenType?: string } | undefined {
    const key = this.oauthKey(profile);
    void this.context.secrets.get(key).then((raw) => {
      if (!raw) return;
      try {
        const cached = JSON.parse(raw) as CachedOAuthToken;
        if (cached.expiresAtMs !== undefined && cached.expiresAtMs <= Date.now()) return;
        this.oauthCache.set(profile, cached);
      } catch {
        return;
      }
    });
    const cached = this.oauthCache.get(profile);
    if (!cached) return undefined;
    if (cached.expiresAtMs !== undefined && cached.expiresAtMs <= Date.now()) return undefined;
    return { accessToken: cached.accessToken, tokenType: cached.tokenType };
  }

  private oauthCache = new Map<string, CachedOAuthToken>();

  private oauthKey(profile: string): string {
    return `${OAUTH_PREFIX}${profile}`;
  }

  private async ensureOAuthToken(_name: string, _profile: unknown): Promise<void> {
    return;
  }
}
