import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BIN = resolve(__dirname, '../dist/bin.js');
const APP_URL = 'http://localhost:3000';

interface Gateway {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

async function gateway(interval: unknown, pollStatus: 'pending' | 'granted'): Promise<Gateway> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/auth/device/authorize') {
      res.end(JSON.stringify({ deviceCode: 'dc', userCode: 'ABCD-EFGH', verificationUri: '/wallet/authorize?code=ABCD-EFGH', expiresIn: 600, interval }));
    } else if (req.url === '/auth/device/token') {
      res.end(JSON.stringify(pollStatus === 'granted' ? { status: 'granted', token: 'tok-1953' } : { status: 'pending' }));
    } else {
      res.end(JSON.stringify({ intents: [] }));
    }
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((done) => server.close(() => done())) };
}

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bug-1953-'));
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

async function withServer<T>(gw: Gateway, dir: string, run: (call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: {
      PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: dir,
      CANCORE_API_URL: gw.url,
      CANCORE_APP_URL: APP_URL,
      CANCORE_GRANT_FILE: join(dir, 'grants.json'),
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'bug-1953', version: '0' });
  await client.connect(transport);
  try {
    return await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as Array<{ type: string; text: string }>;
      return JSON.parse(first?.text ?? '{}') as Record<string, unknown>;
    });
  } finally {
    await client.close();
  }
}

// A cold start of the bundled binary on a busy runner takes seconds; the wait itself is 5 s.
jest.setTimeout(30_000);

describe('BUG-1953 cancore-mcp edge cases against a live local gateway', () => {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build first`);

  test.each([[0.0001], ['0.0001'], [-1]])('BUG-1953 a gateway interval of %p polls at most once a second', async (interval) => {
    const gw = await gateway(interval, 'pending');
    const dir = sandbox();
    try {
      const out = await withServer(gw, dir, (call) => call('cancore_connect_wallet', { waitSeconds: 5 }));

      expect(out.status).toBe('pending');
      const polls = gw.requests.filter((r) => r === 'POST /auth/device/token').length;
      expect(polls).toBeGreaterThan(0);
      expect(polls).toBeLessThanOrEqual(6);
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('BUG-1953 a grant file holding [] takes the approved grant, and dot intent ids never reach the gateway', async () => {
    const gw = await gateway(1, 'granted');
    const dir = sandbox();
    writeFileSync(join(dir, 'grants.json'), '[]\n', { mode: 0o600 });
    try {
      const refusals = await withServer(gw, dir, async (call) => {
        expect((await call('cancore_connect_wallet', { waitSeconds: 5 })).status).toBe('granted');
        return Promise.all(['', '.', '..'].map((intentId) => call('cancore_intent_status', { intentId })));
      });

      const file = JSON.parse(readFileSync(join(dir, 'grants.json'), 'utf8')) as Record<string, { token: string }>;
      expect(Array.isArray(file)).toBe(false);
      expect(file[gw.url]?.token).toBe('tok-1953');
      for (const out of refusals) expect(out.error).toMatch(/invalid intentId/);
      expect(gw.requests.filter((r) => r.startsWith('GET '))).toEqual([]);
    } finally {
      await gw.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
