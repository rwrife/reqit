import { z } from 'zod';
import { getDomain } from 'tldts';

export const cookieSchema = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(8192),
  domain: z.string().min(1).max(253),
  hostOnly: z.boolean().default(true),
  path: z.string().min(1).max(2048).default('/'),
  expiresAtMs: z.number().finite().nonnegative().optional(),
  secure: z.boolean().default(false),
  httpOnly: z.boolean().default(false),
  sameSite: z.enum(['strict', 'lax', 'none']).optional(),
  createdAtMs: z.number().finite().nonnegative(),
});

export type Cookie = z.infer<typeof cookieSchema>;
export type CookieJarSnapshot = Cookie[];

export const COOKIE_JAR_MAX_COOKIES = 500;
export const COOKIE_JAR_MAX_VALUE_LENGTH = 8192;

function normalizeDomain(input: string): string {
  return input.trim().toLowerCase().replace(/^\./, '').replace(/\.$/, '');
}

function domainMatches(host: string, cookieDomain: string): boolean {
  const h = normalizeDomain(host);
  const d = normalizeDomain(cookieDomain);
  return h === d || h.endsWith(`.${d}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  const req = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
  const cp = cookiePath.startsWith('/') ? cookiePath : `/${cookiePath}`;
  if (req === cp) return true;
  if (!req.startsWith(cp)) return false;
  if (cp.endsWith('/')) return true;
  return req.charAt(cp.length) === '/';
}

function stableCookieKey(cookie: Cookie): string {
  return `${normalizeDomain(cookie.domain)}\u0000${cookie.path}\u0000${cookie.name}`;
}

export function parseSetCookie(url: string, setCookie: string, nowMs = Date.now()):
  Cookie | undefined {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return undefined;
  }
  const parts = setCookie.split(';').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const first = parts[0].match(/^([^=]+)=(.*)$/);
  if (!first) return undefined;
  const name = first[1].trim();
  if (!name || name.length > 256) return undefined;
  const value = first[2];
  if (value.length > COOKIE_JAR_MAX_VALUE_LENGTH) return undefined;

  let domain = normalizeDomain(parsedUrl.hostname);
  let hostOnly = true;
  let path = '/';
  let expiresAtMs: number | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: 'strict' | 'lax' | 'none' | undefined;

  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    const rawName = (eq >= 0 ? part.slice(0, eq) : part).trim().toLowerCase();
    const rawValue = eq >= 0 ? part.slice(eq + 1).trim() : '';
    if (rawName === 'domain' && rawValue) {
      const requestedDomain = normalizeDomain(rawValue);
      const host = normalizeDomain(parsedUrl.hostname);
      if (!requestedDomain || (host !== requestedDomain && !host.endsWith(`.${requestedDomain}`))) {
        return undefined;
      }
      if (getDomain(requestedDomain, { allowPrivateDomains: true }) === null) return undefined;
      domain = requestedDomain;
      hostOnly = false;
    } else if (rawName === 'path' && rawValue) {
      path = rawValue.startsWith('/') ? rawValue : `/${rawValue}`;
    } else if (rawName === 'expires' && rawValue) {
      const ms = Date.parse(rawValue);
      if (!Number.isNaN(ms)) expiresAtMs = ms;
    } else if (rawName === 'max-age' && /^-?\d+$/.test(rawValue)) {
      const seconds = Number(rawValue);
      expiresAtMs = seconds <= 0 ? 0 : nowMs + seconds * 1000;
    } else if (rawName === 'secure') {
      secure = true;
    } else if (rawName === 'httponly') {
      httpOnly = true;
    } else if (rawName === 'samesite') {
      const value = rawValue.toLowerCase();
      if (value === 'strict' || value === 'lax' || value === 'none') sameSite = value;
    }
  }

  if (secure && parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'wss:') {
    return undefined;
  }
  const cookie: Cookie = {
    name,
    value,
    domain,
    hostOnly,
    path,
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    secure,
    httpOnly,
    ...(sameSite !== undefined ? { sameSite } : {}),
    createdAtMs: nowMs,
  };
  return cookieSchema.parse(cookie);
}

export class CookieJar {
  private cookies = new Map<string, Cookie>();

  constructor(
    initial: readonly z.input<typeof cookieSchema>[] = [],
    private readonly maxCookies = COOKIE_JAR_MAX_COOKIES,
  ) {
    for (const cookie of initial) {
      const parsed = cookieSchema.safeParse(cookie);
      if (parsed.success) this.cookies.set(stableCookieKey(parsed.data), parsed.data);
    }
  }

  snapshot(nowMs = Date.now(), domain?: string): CookieJarSnapshot {
    this.prune(nowMs);
    return [...this.cookies.values()]
      .filter((cookie) => domain === undefined || domainMatches(domain, cookie.domain))
      .sort((a, b) =>
        a.domain.localeCompare(b.domain) ||
        b.path.length - a.path.length ||
        a.name.localeCompare(b.name),
      );
  }

  set(cookie: z.input<typeof cookieSchema>, nowMs = Date.now()): void {
    const parsed = cookieSchema.parse(cookie);
    if (parsed.expiresAtMs !== undefined && parsed.expiresAtMs <= nowMs) {
      this.cookies.delete(stableCookieKey(parsed));
      return;
    }
    this.cookies.set(stableCookieKey(parsed), parsed);
    this.prune(nowMs);
  }

  setFromResponse(url: string, setCookieHeaders: readonly string[], nowMs = Date.now()): void {
    for (const header of setCookieHeaders) {
      const cookie = parseSetCookie(url, header, nowMs);
      if (cookie) this.set(cookie, nowMs);
    }
  }

  getCookieHeader(url: string, nowMs = Date.now()): string | undefined {
    this.prune(nowMs);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    const cookies = [...this.cookies.values()]
      .filter((cookie) =>
        (cookie.hostOnly
          ? normalizeDomain(parsed.hostname) === normalizeDomain(cookie.domain)
          : domainMatches(parsed.hostname, cookie.domain)) &&
        pathMatches(parsed.pathname || '/', cookie.path) &&
        (!cookie.secure || parsed.protocol === 'https:' || parsed.protocol === 'wss:')
      )
      .sort((a, b) =>
        b.path.length - a.path.length ||
        a.createdAtMs - b.createdAtMs ||
        a.name.localeCompare(b.name),
      );
    if (cookies.length === 0) return undefined;
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  clearDomain(domain: string): void {
    const normalized = normalizeDomain(domain);
    for (const cookie of [...this.cookies.values()]) {
      if (domainMatches(normalized, cookie.domain)) {
        this.cookies.delete(stableCookieKey(cookie));
      }
    }
  }

  clear(): void {
    this.cookies.clear();
  }

  private prune(nowMs: number): void {
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
      }
    }
    if (this.cookies.size <= this.maxCookies) return;
    const oldest = [...this.cookies.entries()].sort(
      (a, b) => a[1].createdAtMs - b[1].createdAtMs,
    );
    while (this.cookies.size > this.maxCookies) {
      const entry = oldest.shift();
      if (!entry) break;
      this.cookies.delete(entry[0]);
    }
  }
}
