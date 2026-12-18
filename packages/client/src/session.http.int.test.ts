import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSession, type KeySigner } from './session';

const signer: KeySigner = { public_key: 'ab'.repeat(32), signMessage: async () => '00', signChallenge: async () => 'sig' };
const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub, exp: 4_000_000_000 })).toString('base64url')}.s`;

/**
 * Real HTTP on 127.0.0.1 with the runtime's own fetch: the first data request is answered 401 with a body that never
 * ends, so only the client dropping that body can close its connection.
 */
describe('BUG-1943 a 401 over real HTTP', () => {
  test('the client closes the 401 response it does not read, and the retry goes through', async () => {
    let unauthorizedClosed!: () => void;
    const closed = new Promise<void>((resolve) => { unauthorizedClosed = resolve; });
    let dataRequests = 0;
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (path === '/auth/challenge') return send({ challenge: 'Welcome to Cancore 2026-12-18 sig:1' });
      if (path === '/auth/login-signature') return send({ token: jwt('u1'), user: { id: 'u1' } });
      if (dataRequests++ > 0) return send({ ok: true });
      res.writeHead(401, { 'content-type': 'application/json' });
      const drip = setInterval(() => res.write(' '), 20);
      res.on('close', () => {
        clearInterval(drip);
        unauthorizedClosed();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    try {
      const session = createSession({ baseUrl, signer });
      const res = await session.request(`${baseUrl}/orders`, {});
      expect(res.status).toBe(200);
      await expect(Promise.race([closed.then(() => 'closed'), new Promise((r) => { giveUp = setTimeout(() => r('still open'), 2_000); })])).resolves.toBe('closed');
    } finally {
      clearTimeout(giveUp);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
