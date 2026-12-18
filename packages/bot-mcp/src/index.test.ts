import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { startServer } from './index';

/** A stand-in daemon: answers every request with an empty result and records each connection it accepted. */
async function fakeDaemon(path: string) {
  const accepted: Socket[] = [];
  const server: Server = createServer((socket) => {
    accepted.push(socket);
    let buf = '';
    socket.on('data', (d) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const { id } = JSON.parse(buf.slice(0, nl)) as { id: number };
        buf = buf.slice(nl + 1);
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { locked: false, paused: false, strategies: [], version: 't' } })}\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  return { accepted, close: () => new Promise((r) => server.close(r)) };
}

/** Runs startServer on stand-in stdio and speaks MCP JSON-RPC lines to it. */
async function agentSession(socketPath: string) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  jest.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as never);
  jest.spyOn(process, 'stdout', 'get').mockReturnValue(stdout as never);
  const answers = new Map<number, (v: unknown) => void>();
  let buf = '';
  stdout.on('data', (d) => {
    buf += d.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl)) as { id: number };
      buf = buf.slice(nl + 1);
      answers.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown) => {
    const id = nextId++;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((r) => answers.set(id, r));
  };
  await startServer({ socketPath });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const status = () => request('tools/call', { name: 'trade_status', arguments: {} });
  return { stdin, status };
}

const closed = (socket: Socket) => new Promise<void>((r) => (socket.destroyed ? r() : socket.once('close', () => r())));

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'bot-mcp-'))));
afterEach(() => {
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('BUG-1944 bot-mcp daemon connection lifecycle', () => {
  it('closes its daemon connection when the agent closes stdin, so no slot of maxConnections is held for good', async () => {
    const path = join(dir, 'd.sock');
    const daemon = await fakeDaemon(path);
    try {
      const agent = await agentSession(path);
      await agent.status();
      expect(daemon.accepted).toHaveLength(1);
      agent.stdin.end();
      await closed(daemon.accepted[0]!);
    } finally {
      await daemon.close();
    }
  });

  it('concurrent calls after a daemon restart share one reconnect instead of each leaking a socket', async () => {
    const path = join(dir, 'd.sock');
    const daemon = await fakeDaemon(path);
    try {
      const agent = await agentSession(path);
      await agent.status();
      daemon.accepted[0]!.destroy();
      await new Promise((r) => setTimeout(r, 20));
      await Promise.all(Array.from({ length: 5 }, () => agent.status()));
      expect(daemon.accepted).toHaveLength(2);
      agent.stdin.end();
      await closed(daemon.accepted[1]!);
    } finally {
      await daemon.close();
    }
  });
});
