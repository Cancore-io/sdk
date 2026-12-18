import { createConnection } from 'net';
import { JSONRPC_VERSION, type Method, type Params, type Result, type RpcError, type RpcResponse } from '../protocol/index';

export interface IpcClient {
  call<M extends Method>(method: M, params: Params<M>): Promise<Result<M>>;
  close(): void;
  /** True once the connection is gone (daemon restarted or the socket was closed): reconnect instead of reusing. */
  readonly closed: boolean;
}

/** A JSON-RPC error answer from the daemon. */
export class RpcCallError extends Error {
  constructor(readonly error: RpcError) {
    super(error.message);
  }
}

/** Valid JSON is not yet a response: `null`, a number or `error: null` would throw where its fields are read. */
function parseResponse(line: string): RpcResponse | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  return !('error' in v) || (typeof v.error === 'object' && v.error !== null && !Array.isArray(v.error)) ? (v as RpcResponse) : undefined;
}

export function connect(socketPath: string): Promise<IpcClient> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
    let nextId = 1;
    let buffer = '';
    const failAll = (err: Error) => {
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const response = parseResponse(buffer.slice(0, nl));
        if (!response) {
          // A garbled line means the stream is no longer trustworthy: fail every call and drop it.
          failAll(new Error('malformed response'));
          socket.destroy();
          return;
        }
        buffer = buffer.slice(nl + 1);
        const p = typeof response.id === 'number' ? pending.get(response.id) : undefined;
        if (!p) {
          // An id-less error (oversize, parse) is about the connection, not one call.
          if ('error' in response) failAll(new RpcCallError(response.error));
          continue;
        }
        pending.delete(response.id as number);
        if ('error' in response) p.reject(new RpcCallError(response.error));
        else p.resolve(response.result as never);
      }
    });
    let closed = false;
    socket.on('close', () => {
      closed = true;
      failAll(new Error('connection closed'));
    });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      socket.on('error', failAll);
      resolve({
        call: <M extends Method>(method: M, params: Params<M>) =>
          new Promise<Result<M>>((res, rej) => {
            // A write to a destroyed socket never calls back: without this the call would hang forever.
            if (closed || socket.destroyed) return rej(new Error('connection closed'));
            const id = nextId++;
            pending.set(id, { resolve: res as (v: never) => void, reject: rej });
            socket.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method, params })}\n`, (err) => {
              if (err && pending.delete(id)) rej(err);
            });
          }),
        // Not end(): the daemon reads no EOF while it holds queued requests, and would run them for nobody.
        close: () => socket.destroy(),
        get closed() {
          return closed || socket.destroyed;
        },
      });
    });
  });
}
