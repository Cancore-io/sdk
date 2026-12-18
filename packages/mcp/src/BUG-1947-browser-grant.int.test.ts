import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadGrant } from './grant';
import { CancoreSession } from './session';

const BIN = resolve(__dirname, '../dist/bin.js');

interface Gateway {
  url: string;
  requests: string[];
  revoked: Set<string>;
  /** Holds every GET /agent/intents until released, so a reconnect can land while it is in flight. */
  releaseIntents: () => void;
  intentsArrived: Promise<void>;
  close: () => Promise<void>;
}

// A strict router, as the real gateway is: `//auth/device/token` is a 404, never the token endpoint.
async function strictGateway(device: 'pending' | 'granted'): Promise<Gateway> {
  const requests: string[] = [];
  const revoked = new Set<string>();
  let issued = 0;
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let arrived!: () => void;
  const intentsArrived = new Promise<void>((done) => (arrived = done));
  const bearer = (req: IncomingMessage) => String(req.headers.authorization ?? '').replace(/^Bearer /, '');

  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    const answer = (status: number, body: unknown) => {
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && req.url === '/auth/device/authorize') {
      issued += 1;
      return answer(200, { deviceCode: `dc${issued}`, userCode: 'ABCD-EFGH', verificationUri: '/wallet/authorize', expiresIn: 600, interval: 1 });
    }
    if (req.method === 'POST' && req.url === '/auth/device/token') {
      return answer(200, device === 'pending' ? { status: 'pending' } : { status: 'granted', token: `tok${issued}` });
    }
    if (req.method === 'DELETE' && req.url === '/auth/sessions/current') {
      revoked.add(bearer(req));
      return answer(200, {});
    }
    if (req.method === 'GET' && req.url === '/agent/intents') {
      const token = bearer(req);
      arrived();
      void released.then(() => (revoked.has(token) ? answer(401, { message: 'revoked' }) : answer(200, { intents: [] })));
      return;
    }
    answer(404, { message: 'not found' });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    revoked,
    releaseIntents: release,
    intentsArrived,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

function session(apiBaseUrl: string, grantPath: string): CancoreSession {
  return new CancoreSession({ apiBaseUrl, appBaseUrl: 'http://localhost:3000', appName: 'bug-1947', grantPath });
}

// A cold start of the bundled binary on a busy runner takes seconds; the shortest wait is five.
jest.setTimeout(30_000);

describe('BUG-1947 cancore-mcp reports what really happened to the browser and the grant', () => {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build first`);

  test('BUG-1947 on a box with no browser launcher the binary answers opened: false', async () => {
    const gateway = await strictGateway('pending');
    // An empty PATH holds neither `open` nor `xdg-open`: the headless SSH box from the ticket.
    const home = mkdtempSync(join(tmpdir(), 'bug-1947-headless-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: {
        PATH: home,
        HOME: home,
        CANCORE_API_URL: gateway.url,
        CANCORE_APP_URL: 'http://localhost:3000',
        CANCORE_GRANT_FILE: join(home, 'grants.json'),
      },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'bug-1947', version: '0' });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: 'cancore_connect_wallet', arguments: { waitSeconds: 5 } });
      const [first] = result.content as Array<{ type: string; text: string }>;
      const out = JSON.parse(first?.text ?? '{}') as Record<string, unknown>;

      expect(out.status).toBe('pending');
      expect(out.page).toBe('http://localhost:3000/wallet/authorize');
      expect(out.opened).toBe(false);
    } finally {
      await client.close();
      await gateway.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('BUG-1947 a trailing slash on the gateway URL authorizes against the real routes and keys the grant without it', async () => {
    const gateway = await strictGateway('granted');
    const home = mkdtempSync(join(tmpdir(), 'bug-1947-slash-'));
    const grants = join(home, 'grants.json');
    try {
      const out = await session(`${gateway.url}/`, grants).connectWallet({ waitSeconds: 5 });

      expect(out.status).toBe('granted');
      expect(gateway.requests).toEqual(['POST /auth/device/authorize', 'POST /auth/device/token']);
      expect(loadGrant(grants, gateway.url)?.token).toBe('tok1');
      expect(Object.keys(JSON.parse(readFileSync(grants, 'utf8')) as object)).toEqual([gateway.url]);
    } finally {
      await gateway.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('BUG-1947 a 401 for a call in flight during a forced reconnect keeps the new grant', async () => {
    const gateway = await strictGateway('granted');
    const home = mkdtempSync(join(tmpdir(), 'bug-1947-race-'));
    const grants = join(home, 'grants.json');
    try {
      await session(gateway.url, grants).connectWallet({ waitSeconds: 5 });
      expect(loadGrant(grants, gateway.url)?.token).toBe('tok1');

      const inFlight = session(gateway.url, grants).listIntents();
      await gateway.intentsArrived;
      const reconnect = await session(gateway.url, grants).connectWallet({ waitSeconds: 5, force: true });
      expect(reconnect.status).toBe('granted');
      expect(gateway.revoked).toEqual(new Set(['tok1']));

      gateway.releaseIntents();
      const refused = await inFlight;

      expect(refused.error).toMatch(/cancore_connect_wallet/);
      expect(loadGrant(grants, gateway.url)?.token).toBe('tok2');
    } finally {
      await gateway.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
