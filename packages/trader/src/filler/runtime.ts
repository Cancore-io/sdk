/**
 * Clock, logger, the WebSocket factory and HTTP — everything the SDK would
 * otherwise reach for as a global. Injected so tests drive time and frames, and
 * so the package needs neither a global `WebSocket` (absent in Node 20, which
 * `engines` allows) nor Node types in its published declarations.
 */

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/** Cancels a scheduled callback; calling it twice, or after the callback ran, does nothing. */
export type Cancel = () => void;

/**
 * Process time. Deadlines on the wire (`windowCloseAt`, `acceptBy`, `replyBy`)
 * are compared against `now()`; nonce leases are NOT — they expire by store
 * time (`FillerStore.now()`), because replicas' clocks differ.
 */
export interface Clock {
  /** Unix milliseconds. */
  now(): number;
  /** Runs `callback` once after `delayMs`. */
  schedule(delayMs: number, callback: () => void): Cancel;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
};

/**
 * `clock` until `stop()`, which cancels every callback still pending and drops any scheduled after it: no timer of a
 * stopped filler fires. A promise waiting on a cancelled callback never settles.
 */
export function stoppableClock(clock: Clock): Clock & { stop(): void } {
  const pending = new Set<{ cancel: Cancel }>();
  let stopped = false;
  return {
    now: () => clock.now(),
    schedule(delayMs, callback) {
      if (stopped) return () => undefined;
      const timer: { cancel: Cancel } = { cancel: () => undefined };
      pending.add(timer);
      timer.cancel = clock.schedule(delayMs, () => {
        pending.delete(timer);
        callback();
      });
      return () => {
        pending.delete(timer);
        timer.cancel();
      };
    },
    stop() {
      stopped = true;
      for (const timer of pending) timer.cancel();
      pending.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

/**
 * Structured logging. The SDK never passes signatures, signed payloads,
 * prepared transactions or key material in `message` or `fields` (sdk.md S8).
 */
export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const ignore = (): void => undefined;
export const silentLogger: Logger = { debug: ignore, info: ignore, warn: ignore, error: ignore };

// ---------------------------------------------------------------------------
// WebSocket to filler-gateway
// ---------------------------------------------------------------------------

/** Callbacks the SDK hands to the factory; the adapter calls them. */
export interface FillerSocketHandlers {
  onOpen(): void;
  /** One text frame, as received (protocol §3.1: one JSON object per UTF-8 text frame). */
  onMessage(text: string): void;
  /** Called once, whether the SDK, the server or the network closed it. */
  onClose(code: number, reason: string): void;
  onError(error: unknown): void;
}

/** One connection. `send` takes one text frame; `close` is idempotent. */
export interface FillerSocket {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * Opens a connection to `url` (`wss://<filler-gateway host>/v1`) offering
 * `protocols` as `Sec-WebSocket-Protocol`, and reports on it through
 * `handlers`. The SDK calls it on every (re)connect, after logging in over
 * REST; one call, one connection. `protocols` is `['cancore-filler.v1',
 * 'bearer.<token>']`: pass it through unchanged, and never log it — the second
 * entry is the bearer token. A refused upgrade (401, 429, 503, …) is reported
 * as an error and a close before `onOpen`. With the `ws` package:
 *
 * ```ts
 * const webSocket: WebSocketFactory = (url, h, protocols) => {
 *   const ws = new WebSocket(url, [...protocols]);
 *   ws.on('open', h.onOpen);
 *   ws.on('message', (data, isBinary) => { if (!isBinary) h.onMessage(data.toString('utf8')); });
 *   ws.on('close', (code, reason) => h.onClose(code, reason.toString('utf8')));
 *   ws.on('error', h.onError);
 *   return { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) };
 * };
 * ```
 */
export type WebSocketFactory = (url: string, handlers: FillerSocketHandlers, protocols: readonly string[]) => FillerSocket;

// ---------------------------------------------------------------------------
// HTTP (REST fallback of filler-gateway)
// ---------------------------------------------------------------------------

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Readonly<Record<string, string>>;
  body?: string;
}

export interface HttpResponse {
  readonly status: number;
  /** Response headers; read for `Retry-After` on a 429. The global `fetch` provides them. */
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

/**
 * The slice of `fetch` the SDK uses. The global `fetch` of Node 20+ fits it
 * as is and is the default; inject one to add a proxy, mTLS or a test double.
 */
export type HttpFetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;

/** Each start owns its loop. A cancelled sweep settling after restart cannot rearm itself. */
export function repeatSweep(clock: Clock, intervalMs: number, work: () => Promise<void>): Cancel {
  let cancelled = false;
  let cancel: Cancel;
  const arm = () => {
    if (!cancelled) cancel = clock.schedule(intervalMs, () => void work().finally(arm));
  };
  arm();
  return () => {
    cancelled = true;
    cancel();
  };
}
