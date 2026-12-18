import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BIN = resolve(__dirname, '../dist/bin.js');

interface Gateway {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

// A gateway that answers the device flow with the link it is given: a real HTTP server, as a compromised one would be.
async function gatewaySending(verificationUri: string): Promise<Gateway> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    const body =
      req.url === '/auth/device/authorize'
        ? { deviceCode: 'dev', userCode: 'ABCD-EFGH', verificationUri, expiresIn: 600, interval: 1 }
        : { status: 'denied' };
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((done) => server.close(() => done())) };
}

function recordingLaunchers(): { binDir: string; launched: () => string[] } {
  const binDir = mkdtempSync(join(tmpdir(), 'bug-1931-launcher-'));
  const log = join(binDir, 'launched.log');
  for (const name of ['open', 'xdg-open']) {
    const path = join(binDir, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`);
    chmodSync(path, 0o755);
  }
  return { binDir, launched: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

async function connectWallet(gateway: Gateway, appUrl: string, binDir: string): Promise<Record<string, unknown>> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: {
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: binDir,
      CANCORE_API_URL: gateway.url,
      CANCORE_APP_URL: appUrl,
      CANCORE_GRANT_FILE: join(binDir, 'grants.json'),
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'bug-1931', version: '0' });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: 'cancore_connect_wallet', arguments: { waitSeconds: 5 } });
    const [first] = result.content as Array<{ type: string; text: string }>;
    return JSON.parse(first?.text ?? '{}') as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

// A cold start of the bundled binary on a busy runner takes seconds.
jest.setTimeout(20_000);

describe('BUG-1931 the cancore-mcp binary never hands a non-web link to the OS launcher', () => {
  if (!existsSync(BIN)) throw new Error(`${BIN} is missing: run npm run build first`);

  test.each([
    ['localhost:3000', 'file:///etc/passwd'],
    ['app-dev.cancore.app:443', 'smb://evil.example/share/payload.exe'],
  ])('BUG-1931 CANCORE_APP_URL=%s refuses %s before asking the gateway', async (appUrl, link) => {
    const gateway = await gatewaySending(link);
    const { binDir, launched } = recordingLaunchers();
    try {
      const out = await connectWallet(gateway, appUrl, binDir);
      await settle(500);

      expect(out.error).toMatch(/is not an http\(s\) URL/);
      expect(out).not.toHaveProperty('page');
      expect(gateway.requests).toEqual([]);
      expect(launched()).toEqual([]);
    } finally {
      await gateway.close();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('BUG-1931 a file: link from the gateway is refused on an http wallet URL', async () => {
    const gateway = await gatewaySending('file:///etc/passwd');
    const { binDir, launched } = recordingLaunchers();
    try {
      const out = await connectWallet(gateway, 'http://localhost:3000', binDir);
      await settle(500);

      expect(out.error).toMatch(/is not on http:\/\/localhost:3000/);
      expect(gateway.requests).toEqual(['POST /auth/device/authorize']);
      expect(launched()).toEqual([]);
    } finally {
      await gateway.close();
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('BUG-1931 the consent page of a local http wallet still reaches the launcher', async () => {
    const gateway = await gatewaySending('/wallet/authorize?code=ABCD-EFGH');
    const { binDir, launched } = recordingLaunchers();
    try {
      const out = await connectWallet(gateway, 'http://localhost:3000', binDir);
      for (let i = 0; i < 20 && launched().length === 0; i++) await settle(100);

      expect(out.status).toBe('denied');
      expect(launched()).toEqual(['http://localhost:3000/wallet/authorize?code=ABCD-EFGH']);
    } finally {
      await gateway.close();
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
