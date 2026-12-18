import { chmodSync, chownSync, lstatSync, readFileSync, rmSync, statSync } from 'fs';
import { createConnection, createServer, type Socket } from 'net';
import { ERROR, JSONRPC_VERSION, parseRequest, RISK_CLASS, type RpcError, type RpcRequest, type RpcResponse } from '../protocol/index';

export type Handler = (request: RpcRequest) => Promise<RpcResponse>;

export interface IpcServer {
  close(): Promise<void>;
}

export interface ListenOptions {
  /** Socket file mode; default 0600. */
  mode?: number;
  /** Group name to chown the socket to (the daemon must be a member). */
  group?: string;
  /** Max bytes of one message, newline excluded; default 64 KiB. */
  maxMessageBytes?: number;
  /** Per-request handler timeout; default 30 s. */
  requestTimeoutMs?: number;
  /** Requests one connection may have running at once; more wait their turn. Default 8. */
  maxInFlight?: number;
  /** Concurrent connections beyond this are dropped; default unlimited. */
  maxConnections?: number;
}

/** Thrown by a handler to answer with a specific error code instead of INTERNAL. */
export class RpcFault extends Error {
  constructor(
    readonly code: RpcError['code'],
    message: string,
    readonly data?: RpcError['data'],
  ) {
    super(message);
  }
}

const reply = (socket: Socket, response: RpcResponse) => {
  if (socket.writable) socket.write(`${JSON.stringify(response)}\n`);
};
const fail = (id: RpcResponse['id'], error: RpcError): RpcResponse => ({ jsonrpc: JSONRPC_VERSION, id, error });
const TOO_LARGE = `${JSON.stringify(fail(null, { code: ERROR.INVALID_REQUEST, message: 'message too large' }))}\n`;
/** A peer that never reads would keep the half-closed socket, and its connection slot, forever. */
const OVERSIZE_FLUSH_MS = 1_000;

function gid(group: string): number {
  const line = readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.split(':')[0] === group);
  if (!line) throw new Error(`group ${group} not found`);
  return Number(line.split(':')[2]);
}

async function run(handler: Handler, request: RpcRequest, timeoutMs: number): Promise<RpcResponse> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      handler(request),
      new Promise<never>((_, reject) => {
        // A trade still running behind the timeout may yet place its order: the caller must not repeat it.
        const late = RISK_CLASS[request.method] === 'trade' ? new RpcFault(ERROR.UNCONFIRMED, 'unconfirmed') : new RpcFault(ERROR.INTERNAL, 'request timed out');
        timer = setTimeout(() => reject(late), timeoutMs);
      }),
    ]);
  } catch (err) {
    // Never leak a stack or an internal message across the socket.
    return fail(request.id, err instanceof RpcFault ? { code: err.code, message: err.message, ...(err.data && { data: err.data }) } : { code: ERROR.INTERNAL, message: 'internal error' });
  } finally {
    clearTimeout(timer);
  }
}

/** Only a refused connection to the same socket inode is evidence of a stale listener. */
async function removeStaleSocket(path: string): Promise<void> {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error(`IPC path is not a socket: ${path}`);

  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    const occupied = () => {
      probe.destroy();
      reject(new Error(`IPC socket already in use: ${path}`));
    };
    probe.once('connect', occupied);
    probe.setTimeout(500, occupied);
    probe.once('error', (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else reject(error);
    });
  });

  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current) return;
  if (current.dev !== existing.dev || current.ino !== existing.ino) throw new Error(`IPC socket changed while checking: ${path}`);
  rmSync(path, { force: true });
}

/** Unix socket JSON-RPC 2.0, newline-delimited. Removes a stale socket, then verifies the mode it ends up with. */
export async function listen(socketPath: string, handler: Handler, options: ListenOptions = {}): Promise<IpcServer> {
  const mode = options.mode ?? 0o600;
  const max = options.maxMessageBytes ?? 64 * 1024;
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const maxInFlight = options.maxInFlight ?? 8;
  const sockets = new Set<Socket>();
  let closing = false;

  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    // One peer cannot run unbounded work at once by pipelining: at most maxInFlight run, the rest wait,
    // and the socket stops reading while any wait, so the queue never outgrows one read.
    let inFlight = 0;
    const waiting: RpcRequest[] = [];
    socket.on('close', () => {
      sockets.delete(socket);
      waiting.length = 0;
    });
    socket.on('error', () => socket.destroy());
    // After an oversize message nothing more from this peer may run, even if it keeps writing into a half-open socket.
    const rejectOversize = () => {
      buffer = Buffer.alloc(0);
      waiting.length = 0;
      socket.removeAllListeners('data');
      socket.pause();
      socket.end(TOO_LARGE, () => socket.destroy());
      const flushDeadline = setTimeout(() => socket.destroy(), OVERSIZE_FLUSH_MS).unref();
      socket.once('close', () => clearTimeout(flushDeadline));
    };
    const pump = () => {
      // A request whose answer can no longer reach the peer (gone or rejected) must not run: it may be a trade.
      if (!socket.writable) return void (waiting.length = 0);
      // A closed server starts nothing new: a request still waiting must not run after the daemon has locked for shutdown.
      while (!closing && inFlight < maxInFlight && waiting.length > 0) {
        inFlight++;
        void run(handler, waiting.shift()!, timeoutMs).then((r) => {
          inFlight--;
          reply(socket, r);
          pump();
        });
      }
      if (waiting.length > 0) socket.pause();
      else socket.resume();
    };
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let nl: number;
      while ((nl = buffer.indexOf(0x0a)) >= 0) {
        const line = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        if (line.length > max) return rejectOversize();
        if (line.length === 0) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line.toString('utf8'));
        } catch {
          reply(socket, fail(null, { code: ERROR.PARSE_ERROR, message: 'parse error' }));
          continue;
        }
        const parsed = parseRequest(raw);
        if (!parsed.ok) reply(socket, fail(parsed.id, parsed.error));
        else {
          waiting.push(parsed.request);
          pump();
        }
      }
      if (buffer.length > max) rejectOversize();
    });
  });

  if (options.maxConnections !== undefined) server.maxConnections = options.maxConnections;

  await removeStaleSocket(socketPath);
  // The socket is created 0600 so it is never briefly wider than intended.
  const previous = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
  } finally {
    process.umask(previous);
  }
  const close = () =>
    new Promise<void>((resolve) => {
      closing = true;
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  try {
    if (options.group) chownSync(socketPath, -1, gid(options.group));
    chmodSync(socketPath, mode);
    const actual = statSync(socketPath).mode & 0o777;
    if (actual !== mode) {
      throw new Error(`socket ${socketPath} has mode ${actual.toString(8)}, expected ${mode.toString(8)}`);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
