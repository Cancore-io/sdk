import { ceremonyCancelled, runConnectCeremony } from './connect';
import {
  RpcCode,
  rpcError,
  type CancoreSession,
  type Cip0103Provider,
  type FetchLike,
  type ProviderListener,
  type ProviderRpcError,
  type RequestArgs,
  type StreamLike,
  type WindowLike,
} from './types';

/**
 * A CIP-0103 provider for a Cancore wallet, remote (asynchronous) profile.
 *
 * Why this exists at all, given `@canton-network/core-provider-dapp` already
 * ships a `DappAsyncProvider` for exactly this transport: its `HttpTransport`
 * throws the whole JSON-RPC envelope — `{jsonrpc, id, error: {code, …}}` — so
 * what a dApp catches has no numeric `code` at the top, which is the one thing
 * EIP-1193 and CIP-0103 promise. Every error handler written against the
 * standard misses. It also adopts a session token from ANY `postMessage`
 * carrying `SPLICE_WALLET_IDP_AUTH_SUCCESS` without reading `event.origin`,
 * which lets any frame on the dApp's page repoint the provider at another
 * wallet. Both are upstream's to fix; neither is something we can ship over.
 *
 * What this is NOT: a second implementation of the wallet. The methods are the
 * server's (`apps/trading/src/dapp-rpc`); this is the client that reaches them,
 * plus the consent ceremony that gets a grant in the first place.
 */

/** The CIP's ten, and our three vendor extensions. Anything else is -32601 here. */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'status',
  'connect',
  'isConnected',
  'disconnect',
  'getActiveNetwork',
  'listAccounts',
  'getPrimaryAccount',
  'signMessage',
  'prepareExecute',
  // Both are answered `4200 Unsupported Method` BY THE WALLET, on purpose, and
  // both are listed here so that refusal is what a dApp receives — `-32601` from
  // this library would say the method does not exist, which is a different
  // sentence: the name is right, the provider is not obliged.
  //
  //   ledgerApi           — a server-side provider MUST NOT proxy ledger reads
  //                         per the CIP, and handing out an access token is
  //                         worse (CAN-776 §2.2, CAN-842).
  //   prepareExecuteAndWait — it answers only when the transaction is complete,
  //                         and in the remote profile completion waits on a
  //                         human in another tab. Blocking the response is also
  //                         withholding the `userUrl` that sends them there, so
  //                         the wait could only ever time out. Use
  //                         `prepareExecute` and the `txChanged` event.
  'ledgerApi',
  'prepareExecuteAndWait',
  'cancore_streamTicket',
  'cancore_getTxOutcome',
  'cancore_getMessageSignature',
]);

/**
 * Methods the wallet checks against the base scope every grant carries
 * (`DAPP_RPC_METHOD_SCOPES` in backend). A 4100 on one of these says the grant
 * itself is revoked or expired; on any other method it may only mean the grant
 * lacks that method's scope, and the grant is still good for the rest.
 */
const BASE_SCOPE_METHODS: ReadonlySet<string> = new Set([
  'status',
  'connect',
  'isConnected',
  'getActiveNetwork',
  'cancore_streamTicket',
]);

/** Event names as they travel on the SSE wire (CAN-776 PR-2). */
const STREAM_EVENTS = ['connected', 'statusChanged', 'accountsChanged', 'txChanged', 'messageSignature'];

/** The stream has no replay buffer; a reconnect storm would only make that worse. */
const STREAM_RETRY_MS = 3000;
/** Doubling stops here: an outage of any length still ends with a stream, within this long. */
const STREAM_RETRY_MAX_MS = 30_000;

export interface CancoreProviderOptions {
  /** Wallet origin, e.g. `https://app-dev.cancore.app`. */
  host: string;
  /** Name shown on the consent screen. */
  appName?: string;
  /** Scopes to request. Default is the read-only pair; add `wallet:sign` to sign. */
  scopes?: string[];
  /** A grant the dApp already holds — skips the ceremony. */
  session?: CancoreSession;
  win?: WindowLike;
  fetchImpl?: FetchLike;
  openStream?: (url: string) => StreamLike;
  /** Test seam: `setTimeout`, so a retry does not hold a suite open. */
  schedule?: (run: () => void, ms: number) => void;
}

interface Ceremony {
  grant: Promise<CancoreSession>;
  cancel: AbortController;
}

export class CancoreProvider implements Cip0103Provider {
  private readonly listeners = new Map<string, ProviderListener[]>();
  private readonly options: CancoreProviderOptions;
  private session: CancoreSession | null;
  private stream: StreamLike | null = null;
  private listening: Promise<void> | null = null;
  private closed = false;
  private streamFailures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryGeneration = 0;
  private ceremony: Ceremony | null = null;
  private connectEpoch = 0;
  private nextId = 1;

  constructor(options: CancoreProviderOptions) {
    this.options = options;
    this.session = options.session ?? null;
  }

  async request(args: RequestArgs): Promise<unknown> {
    const { method, params } = args;
    if (!KNOWN_METHODS.has(method)) {
      throw rpcError(RpcCode.METHOD_NOT_FOUND, `Method ${method} not found`);
    }
    if (method === 'disconnect') return this.disconnect(params);
    if (method !== 'connect') return this.send(method, params);

    // Synchronous up to here: `window.open` must still be inside the click.
    // A second `connect` joins the running ceremony: opening `cancore-connect` again reloads the popup mid-login.
    const ceremony = this.session ? null : (this.ceremony ??= this.beginCeremony());
    if (ceremony) {
      const epoch = this.connectEpoch;
      const session = await ceremony.grant;
      // `close()` or `disconnect` may land after the grant arrived but before this resumes: it cancelled this `connect` too.
      if (epoch !== this.connectEpoch) throw ceremonyCancelled();
      this.session ??= session;
      // Held until now, not dropped as the grant settles: a `connect` in between would find neither and open a second window.
      if (this.ceremony === ceremony) this.ceremony = null;
    }
    // Before the RPC, never after: `connect` answers on the stream
    // (`statusChanged` + `connected`), and a stream opened afterwards has
    // already missed them.
    await this.listen();
    return this.send('connect', params);
  }

  on(event: string, listener: ProviderListener): this {
    const bucket = this.listeners.get(event);
    if (bucket) bucket.push(listener);
    else this.listeners.set(event, [listener]);
    return this;
  }

  removeListener(event: string, listener: ProviderListener): this {
    const bucket = this.listeners.get(event);
    if (bucket) this.listeners.set(event, bucket.filter((known) => known !== listener));
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.length === 0) return false;
    for (const listener of [...bucket]) listener(...args);
    return true;
  }

  /** Drops the stream. The grant stays valid — `disconnect` is what revokes it. */
  close(): void {
    this.closed = true;
    this.cancelRetry();
    this.cancelCeremony();
    this.stream?.close();
    this.stream = null;
  }

  /**
   * The wallet revokes the grant on `disconnect`. Kept, it would skip the next
   * ceremony and every `connect` after would answer 4100; its stream would
   * also stand in for the new grant's.
   */
  private async disconnect(params: unknown): Promise<unknown> {
    // A consent window still open would otherwise store a grant the dApp has just let go of.
    this.cancelCeremony();
    const session = this.session;
    try {
      return await this.send('disconnect', params);
    } finally {
      // Even when the wallet refused or was unreachable: the dApp asked to let
      // go, and a kept grant that is already dead would answer 4100 forever.
      if (session) this.forget(session);
    }
  }

  /** Only the grant still held: a newer one is not what the wallet just answered about. */
  private forget(session: CancoreSession): void {
    if (this.session !== session) return;
    this.cancelRetry();
    this.stream?.close();
    this.stream = null;
    this.session = null;
    this.streamFailures = 0;
  }

  private beginCeremony(): Ceremony {
    const cancel = new AbortController();
    const win = this.options.win ?? (globalThis as { window?: WindowLike }).window;
    const grant = win
      ? runConnectCeremony({
          host: this.options.host,
          appName: this.options.appName ?? 'A dApp',
          scopes: this.options.scopes ?? ['wallet:connect', 'wallet:accounts'],
          win,
          signal: cancel.signal,
        })
      : Promise.reject(rpcError(RpcCode.DISCONNECTED, 'Connecting needs a browser window for the consent screen'));
    const ceremony: Ceremony = {
      cancel,
      grant: grant.catch((error: unknown) => {
        if (this.ceremony === ceremony) this.ceremony = null;
        throw error;
      }),
    };
    return ceremony;
  }

  private async send(method: string, params: unknown): Promise<unknown> {
    const session = this.session;
    if (!session) {
      throw rpcError(RpcCode.DISCONNECTED, 'No Cancore grant yet — call connect first');
    }
    const call = { jsonrpc: '2.0', id: this.nextId++, method, params };
    const fetchImpl = this.options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);

    let response;
    try {
      response = await fetchImpl(session.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
        body: JSON.stringify(call),
      });
    } catch (cause) {
      throw rpcError(RpcCode.DISCONNECTED, 'The Cancore wallet could not be reached', String(cause));
    }

    const body = (await response.json().catch(() => null)) as {
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: unknown };
    } | null;

    const failure = readRpcError(body);
    if (failure) {
      // A dead grant would otherwise skip every next ceremony and answer 4100 for good.
      if (failure.code === RpcCode.UNAUTHORIZED && BASE_SCOPE_METHODS.has(method)) this.forget(session);
      throw failure;
    }
    if (!response.ok) {
      throw rpcError(RpcCode.INTERNAL, `The wallet answered HTTP ${response.status} with no RPC error`);
    }
    return body?.result;
  }

  /**
   * Opens the event stream, once.
   *
   * The credential in the URL is a one-shot 30-second ticket, not the grant:
   * `EventSource` cannot set headers, so whatever authenticates the stream ends
   * up in access logs and `Referer`. That also means the browser's own
   * reconnect — which replays the same spent ticket — cannot work, so a dropped
   * stream is re-opened here with a fresh one.
   *
   * A caller arriving mid-attempt joins it instead of returning early: a
   * `connect` must not answer before its stream is up.
   */
  private async listen(): Promise<void> {
    if (this.stream || this.closed) return;
    this.listening ??= this.subscribe().finally(() => (this.listening = null));
    return this.listening;
  }

  private async subscribe(): Promise<void> {
    const openStream = this.options.openStream ?? defaultStream;
    if (!openStream) return;
    const session = this.session;
    let issued: { ticket?: unknown };
    try {
      issued = (await this.send('cancore_streamTicket', undefined)) as { ticket?: unknown };
    } catch (error) {
      // The refusal of a grant already replaced is not the answer for the one that replaced it.
      if (this.closed || !this.session || this.session === session) throw error;
      return this.subscribe();
    }
    // `close()`, `disconnect` or a whole new `connect` may have landed while the ticket was in flight.
    if (this.closed) return;
    // A ticket of a revoked grant must not open the stream of the grant that replaced it.
    if (this.session !== session) return this.subscribe();
    if (typeof issued?.ticket !== 'string') return;
    const url = `${session!.rpcUrl}/events?token=${encodeURIComponent(issued.ticket)}`;
    const stream = openStream(url);
    for (const name of STREAM_EVENTS) {
      stream.addEventListener(name, (event) => this.emit(name, parseFrame(event.data)));
    }
    stream.addEventListener('open', () => (this.streamFailures = 0));
    stream.addEventListener('error', () => {
      if (this.stream === stream) this.reopen();
    });
    this.stream = stream;
  }

  /** One pending retry at most: a second chain would double the ticket requests and the backoff step. */
  private reopen(): void {
    if (this.closed || !this.session) return;
    this.cancelRetry();
    this.stream?.close();
    this.stream = null;
    const delay = Math.min(STREAM_RETRY_MS * 2 ** this.streamFailures++, STREAM_RETRY_MAX_MS);
    const generation = this.retryGeneration;
    const retry = () => {
      if (generation !== this.retryGeneration) return;
      this.retryTimer = null;
      void this.listen()
        // A revoked or expired grant was already dropped by `send`, and only if it was still the one held;
        // without a grant `reopen` stops, and the next `connect` runs the ceremony.
        .catch(() => {})
        .then(() => {
          if (!this.stream) this.reopen();
        });
    };
    // An injected `schedule` gives no handle to clear: its late call is dropped by the generation check.
    if (this.options.schedule) this.options.schedule(retry, delay);
    else this.retryTimer = setTimeout(retry, delay);
  }

  private cancelCeremony(): void {
    this.connectEpoch++;
    this.ceremony?.cancel.abort();
    this.ceremony = null;
  }

  private cancelRetry(): void {
    this.retryGeneration++;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}

function defaultStream(url: string): StreamLike {
  const Source = (globalThis as { EventSource?: new (url: string) => StreamLike }).EventSource;
  if (!Source) throw rpcError(RpcCode.INTERNAL, 'This runtime has no EventSource');
  return new Source(url);
}

/** A frame that is not JSON is handed over as the string it is, never dropped. */
function parseFrame(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

/** The whole point: the code the wallet sent, where EIP-1193 says it goes. */
function readRpcError(body: {
  error?: { code?: unknown; message?: unknown; data?: unknown };
} | null): ProviderRpcError | null {
  const error = body?.error;
  if (!error || typeof error.code !== 'number') return null;
  const message = typeof error.message === 'string' ? error.message : 'The wallet refused the request';
  return rpcError(error.code, message, error.data);
}
