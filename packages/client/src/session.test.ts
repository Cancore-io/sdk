import type { FetchLike } from './http';
import { createSession, type KeySigner } from './session';

const baseUrl = 'https://api.example';
const signer: KeySigner = { public_key: 'ab'.repeat(32), signMessage: async () => '00', signChallenge: async () => 'sig' };
const jwt = (sub: string, exp: number) => `h.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.s`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('BUG-1943 session transport', () => {
  test('a 401 body is cancelled when the request is sent again, so it does not hold its connection', async () => {
    let cancelled = false;
    let dataCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/auth/challenge') return json({ challenge: 'Welcome to Cancore 2026-12-18 sig:1' });
      if (path === '/auth/login-signature') return json({ token: jwt('u1', 4_000_000_000), user: { id: 'u1' } });
      if (dataCalls++ > 0) return json({ ok: true });
      return new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), { status: 401 });
    };
    const session = createSession({ baseUrl, signer, fetchImpl });

    const res = await session.request(`${baseUrl}/orders`, {});

    expect(res.status).toBe(200);
    expect(cancelled).toBe(true);
  });

  test('a refresh that returns after a direct login does not put the older token back', async () => {
    const nowMs = Date.parse('2026-12-18T12:00:00Z');
    const expired = jwt('u1', nowMs / 1000 - 10);
    const fromLogin = jwt('u1', nowMs / 1000 + 3600);
    const fromRefresh = jwt('u1-refreshed', nowMs / 1000 + 3600);
    let logins = 0;
    let releaseRefresh: (res: Response) => void = () => undefined;
    const bearers: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/auth/challenge') return json({ challenge: 'Welcome to Cancore 2026-12-18 sig:1' });
      if (path === '/auth/login-signature') {
        return json({ token: logins++ === 0 ? expired : fromLogin, refreshToken: `r${logins}`, user: { id: 'u1' } });
      }
      if (path === '/auth/refresh') return new Promise<Response>((resolve) => { releaseRefresh = resolve; });
      bearers.push(new Headers(init.headers).get('authorization') ?? '');
      return json({ ok: true });
    };
    const session = createSession({ baseUrl, signer, fetchImpl, now: () => nowMs });
    await session.login();

    const pending = session.request(`${baseUrl}/orders`, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.login();
    releaseRefresh(json({ token: fromRefresh, refreshToken: 'r-stale' }));
    await pending;

    expect(bearers).toEqual([`Bearer ${fromLogin}`]);
    await expect(session.token()).resolves.toBe(fromLogin);
  });

  test('a refresh that fails after a direct login does not sign in once more', async () => {
    const nowMs = Date.parse('2026-12-18T12:00:00Z');
    const expired = jwt('u1', nowMs / 1000 - 10);
    const fromLogin = jwt('u1', nowMs / 1000 + 3600);
    const signIns: string[] = [];
    let failRefresh: (res: Response) => void = () => undefined;
    const fetchImpl: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/auth/challenge') return json({ challenge: 'Welcome to Cancore 2026-12-18 sig:1' });
      if (path === '/auth/login-signature') {
        signIns.push(path);
        return json({ token: signIns.length === 1 ? expired : fromLogin, refreshToken: 'r1', user: { id: 'u1' } });
      }
      if (path === '/auth/refresh') return new Promise<Response>((resolve) => { failRefresh = resolve; });
      return json({ ok: true });
    };
    const session = createSession({ baseUrl, signer, fetchImpl, now: () => nowMs });
    await session.login();

    const pending = session.request(`${baseUrl}/orders`, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    await session.login();
    failRefresh(json({ statusCode: 401, message: 'Refresh token revoked' }, 401));
    await pending;

    expect(signIns).toHaveLength(2);
    await expect(session.token()).resolves.toBe(fromLogin);
  });
});
