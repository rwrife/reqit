import { describe, expect, it } from 'vitest';
import { CookieJar, parseSetCookie } from '../src/core/cookieJar.js';

describe('CookieJar', () => {
  it('matches cookies by domain and path and emits a Cookie header', () => {
    const jar = new CookieJar([], 500);
    jar.setFromResponse(
      'https://api.example.com/v1/login',
      ['sid=abc; Domain=example.com; Path=/; HttpOnly; Secure'],
      1_700_000_000_000,
    );
    expect(jar.getCookieHeader('https://api.example.com/v1/users', 1_700_000_000_000))
      .toBe('sid=abc');
  });

  it('does not send secure cookies to insecure URLs', () => {
    const cookie = parseSetCookie(
      'https://api.example.com/',
      'sid=abc; Domain=example.com; Path=/; Secure',
      1_700_000_000_000,
    );
    expect(cookie).toBeDefined();
    const jar = new CookieJar(cookie ? [cookie] : []);
    expect(jar.getCookieHeader('http://api.example.com/', 1_700_000_000_000)).toBeUndefined();
  });

  it('rejects public-suffix domains but allows a registrable parent domain', () => {
    expect(parseSetCookie('https://api.example.com/', 'sid=x; Domain=com')).toBeUndefined();
    expect(parseSetCookie('https://api.example.co.uk/', 'sid=x; Domain=co.uk')).toBeUndefined();
    expect(parseSetCookie('https://ryrife.github.io/', 'sid=x; Domain=github.io')).toBeUndefined();
    expect(parseSetCookie('https://api.example.com/', 'sid=x; Domain=example.com')?.hostOnly).toBe(false);
  });

  it('treats previously stored cookies without scope metadata as host-only', () => {
    const jar = new CookieJar([{
      name: 'legacy',
      value: 'secret',
      domain: 'example.com',
      path: '/',
      secure: false,
      httpOnly: false,
      createdAtMs: 1,
    }]);

    expect(jar.getCookieHeader('https://api.example.com/')).toBeUndefined();
    expect(jar.getCookieHeader('https://example.com/')).toBe('legacy=secret');
  });

  it('expires and prunes cookies', () => {
    const jar = new CookieJar();
    jar.set({
      name: 'sid',
      value: 'abc',
      domain: 'example.com',
      path: '/',
      expiresAtMs: 10,
      secure: false,
      httpOnly: false,
      createdAtMs: 1,
    });
    expect(jar.snapshot(11)).toEqual([]);
  });

  it('bounds retained cookies and supports domain clearing', () => {
    const jar = new CookieJar([], 2);
    for (const name of ['a', 'b', 'c']) {
      jar.set({
        name,
        value: name,
        domain: 'example.com',
        path: '/',
        secure: false,
        httpOnly: false,
        createdAtMs: Date.now(),
      });
    }
    expect(jar.snapshot()).toHaveLength(2);
    jar.clearDomain('example.com');
    expect(jar.snapshot()).toEqual([]);
  });
});
