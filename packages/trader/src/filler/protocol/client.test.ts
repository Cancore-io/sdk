/**
 * The protocol client against crafted frames (sdk.md S15): a FakeSocket plays
 * filler-gateway on WebSocket, a fake fetch plays it on REST (the login among
 * it), a FakeClock drives heartbeat and backoff. No server.
 */
import {
  FILLER_AUTH_TYPES,
  FILLER_CLOSE_CODES,
  FILLER_PROTOCOL_DOMAIN,
  hashFillerMessage,
  hashTicketIntent,
  type Hex,
  type QuoteMessage,
  type TicketDecline,
  type TicketIntentMessage,
  type TicketReceiptEvm,
} from '@cancore/contracts';
import { FillerStoppedError, GatewayError, UnsupportedVersionError } from '../errors';
import { createFiller, createFrameIds, type FillerConfig } from '../filler';
import type { WebSocketFactory } from '../runtime';
import { recoverAddress, recoverTypedDataSigner, type FillSigner } from '../signer';
import {
  createFakeFetch,
  createFakeGatewayLogin,
  createFakeWebSocketFactory,
  createRecordingEventSink,
  createRecordingLogger,
  createTestGatewaySigner,
  createTestTypedDataSigner,
  FakeClock,
  FakeEvmRpc,
  InMemoryFillerStore,
  type FakeSocket,
} from '../testing';
import { FillerProtocolClient, isFinalTicketRefusal, TICKET_PULL_TIMEOUT_MS, type Delivery } from './client';
import { createSealer } from './envelope';
import { keccakHex } from './frames';
import { GatewayRest, TICKET_POST_TIMEOUT_MS } from './rest';
import { backoffDelay, CLOSE_HEARTBEAT, CLOSE_LOGIN_TIMEOUT, CLOSE_SOCKET_ERROR, CLOSE_UNSUPPORTED_VERSION, GatewaySession } from './session';

const GATEWAY_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const OTHER_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const QUOTE_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FILLER = 'acme-1';
const URL_ = 'wss://filler-gateway.example/v1';
const HEARTBEAT_MS = 1_000;
const ORDER_HASH: Hex = `0x${'11'.repeat(32)}`;

/** Lets pending promise chains (the REST login, signing, store writes) run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

const pathOf = (url: string) => new URL(url).pathname;

/** BUG-1914: an adapter whose `close` throws, or one that never reports the close. */
type CloseFault = 'throws' | 'silent';

function faultyClose(factory: WebSocketFactory, fault: CloseFault): WebSocketFactory {
  return (url, handlers, protocols) => {
    const socket = factory(url, fault === 'silent' ? { ...handlers, onClose: () => undefined } : handlers, protocols);
    if (fault === 'throws') socket.close = () => { throw new Error(`close refused for ${protocols.join(', ')}`); };
    return socket;
  };
}

function harness(options: { random?: () => number; tokenTtlMs?: number; heartbeatIntervalMs?: number; webSocket?: WebSocketFactory; closeFault?: CloseFault } = {}) {
  const clock = new FakeClock();
  const store = new InMemoryFillerStore(clock);
  const logger = createRecordingLogger();
  const events = createRecordingEventSink();
  const gateway = createTestGatewaySigner(GATEWAY_KEY, clock);
  const impostor = createTestGatewaySigner(OTHER_KEY, clock);
  const quoteSigner = createTestTypedDataSigner(QUOTE_KEY);
  const ws = createFakeWebSocketFactory();
  const tickets: { OFFERED: unknown[]; ISSUED: unknown[] } = { OFFERED: [], ISSUED: [] };
  const gw = createFakeGatewayLogin(gateway, {
    fillerId: FILLER,
    clock,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? HEARTBEAT_MS,
    ...(options.tokenTtlMs !== undefined ? { tokenTtlMs: options.tokenTtlMs } : {}),
  });
  const http = createFakeFetch({
    ...gw.routes,
    'GET /v1/filler/tickets': (request) => {
      const status = new URL(request.url).searchParams.get('status') as 'OFFERED' | 'ISSUED';
      return { status: 200, body: { items: tickets[status], nextCursor: null } };
    },
  });
  const nextId = createFrameIds('replica-1', clock.now());
  const seal = createSealer({ fillerId: FILLER, messageSigner: quoteSigner, clock });
  const client = new FillerProtocolClient({ store, clock, logger, events, restPollIntervalMs: 2_000, seal });
  const rest = new GatewayRest({ gatewayUrl: URL_, fillerId: FILLER, gatewaySigner: gateway.address, quoteSigner, seal, fetch: http.fetch, clock, logger, nextId });
  const session = new GatewaySession(
    {
      url: URL_,
      fillerId: FILLER,
      gatewaySigner: gateway.address,
      tokens: rest,
      seal,
      webSocket: options.webSocket ?? (options.closeFault ? faultyClose(ws.factory, options.closeFault) : ws.factory),
      clock,
      logger,
      random: options.random ?? (() => 0),
      nextId,
      reconnect: { initialDelayMs: 500, maxDelayMs: 30_000 },
      heartbeatMisses: 3,
      loginTimeoutMs: 15_000,
      maxMessageAgeMs: 30_000,
    },
    client,
  );
  client.attach(session, rest);

  /** The newest socket, once the REST login before it has run. */
  const connected = async (): Promise<FakeSocket> => {
    await settle();
    return ws.sockets.at(-1)!;
  };
  /** Lets the newest connect log in and filler-gateway accept it (auth.ok first). */
  const login = async (): Promise<FakeSocket> => {
    const socket = await connected();
    expect(gw.accept(socket)).toBe(true);
    await settle();
    return socket;
  };
  const requests = (path: string) => http.requests.filter((r) => pathOf(r.url) === path);

  const offer = (over: Record<string, unknown> = {}) =>
    gateway.frame({
      type: 'ticket.offer',
      fillerId: FILLER,
      orderHash: ORDER_HASH,
      attempt: 1,
      order: {},
      amountOut: '100',
      validFrom: '1790000000',
      validUntil: '1790000180',
      acceptBy: clock.now() + 5_000,
      ...over,
    });

  return { clock, store, logger, events, gateway, impostor, quoteSigner, ws, http, gw, tickets, client, session, rest, connected, login, requests, offer };
}

const record = (h: ReturnType<typeof harness>, type: string) => {
  const seen: Delivery[] = [];
  h.client.on(type, async (delivery) => void seen.push(delivery));
  return seen;
};

/** A signed challenge; a field set to undefined in `over` is left out. */
const challengeFrame = (h: ReturnType<typeof harness>, over: Record<string, unknown> = {}) => {
  const body: Record<string, unknown> = { fillerId: FILLER, nonce: `0x${'ab'.repeat(32)}`, expiresAt: String(Math.floor(h.clock.now() / 1000) + 30), ...over };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  return h.gateway.frame({ type: 'auth.challenge', ...body });
};

describe('login: REST first, then the WebSocket with the token (protocol §3.5 «Session»)', () => {
  test('GET challenge?fillerId= → FillerAuth by the quote key → POST /v1/filler/auth; the upgrade offers cancore-filler.v1 + bearer.<token>; auth.ok resolves start()', async () => {
    const h = harness();
    const started = h.client.start();
    const socket = await h.connected();

    const [challenge] = h.requests('/v1/filler/auth/challenge');
    expect(challenge!.url).toBe('https://filler-gateway.example/v1/filler/auth/challenge?fillerId=acme-1');
    const [auth] = h.requests('/v1/filler/auth');
    const response = JSON.parse(auth!.body!) as Record<string, unknown>;
    const nonce = `0x${'1'.padStart(64, '0')}`;
    expect(response).toMatchObject({ type: 'auth.response', fillerId: FILLER, keyAddress: h.quoteSigner.address, protocolVersion: '1', nonce, sentAt: h.clock.now() });
    const signer = recoverTypedDataSigner(
      { domain: FILLER_PROTOCOL_DOMAIN, types: FILLER_AUTH_TYPES, primaryType: 'FillerAuth', message: { fillerId: FILLER, nonce, expiresAt: String(Math.floor(h.clock.now() / 1000) + 30) } },
      response.sig as Hex,
    );
    expect(signer).toBe(h.quoteSigner.address);
    expect(recoverAddress(hashFillerMessage(response), response.msgSig as Hex)).toBe(h.quoteSigner.address);

    expect(socket.url).toBe(URL_);
    expect(socket.protocols).toEqual(['cancore-filler.v1', 'bearer.tok-1']);
    expect(h.gw.accept(socket)).toBe(true);
    await expect(started).resolves.toBeUndefined();
    expect(socket.sent).toHaveLength(0); // nothing goes out on the socket for the login
    expect(h.client.connected).toBe(true);
    expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'authenticated' }));
  });

  test('one login serves REST and the WebSocket: a REST call meanwhile shares it', async () => {
    const h = harness();
    void h.client.start();
    const listed = h.rest.listTickets('OFFERED');
    await h.login();
    await listed;
    expect(h.requests('/v1/filler/auth')).toHaveLength(1);
    expect(h.requests('/v1/filler/tickets').every((r) => r.headers?.authorization === 'Bearer tok-1')).toBe(true);
  });

  test('before auth.ok the SDK sends nothing: frames are refused, inbound frames other than auth.ok and error are dropped', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.connected();
    socket.open();
    expect(h.client.send(await h.client.seal({ type: 'ping', id: 'p' }))).toBe(false);
    socket.receive(h.offer());
    socket.receive(challengeFrame(h));
    await settle();
    expect(socket.sent).toHaveLength(0);
    expect(offers).toHaveLength(0);
    expect(h.store.journal()).toHaveLength(0);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ message: 'filler-gateway: frame before auth.ok dropped' }));
  });

  test.each([
    ['addressed to another fillerId', { fillerId: 'someone-else' }, 'other-fillerId'],
    ['addressed to no one', { fillerId: undefined }, 'no-fillerId'],
  ])('a challenge %s is refused: no auth.response, no socket; the login is retried with backoff', async (_what, over, reason) => {
    const h = harness();
    h.http.routes['GET /v1/filler/auth/challenge'] = () => ({ status: 200, body: challengeFrame(h, over) });
    void h.client.start();
    await settle();
    expect(h.requests('/v1/filler/auth')).toHaveLength(0);
    expect(h.ws.sockets).toHaveLength(0);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ message: 'filler-gateway: login failed, retrying', fields: expect.objectContaining({ error: expect.stringContaining(reason) }) }));
    h.clock.advance(250);
    await settle();
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(2);
  });

  test('a challenge not signed by the pinned key is refused', async () => {
    const h = harness();
    h.http.routes['GET /v1/filler/auth/challenge'] = () => ({
      status: 200,
      body: h.impostor.frame({ type: 'auth.challenge', fillerId: FILLER, nonce: `0x${'ab'.repeat(32)}`, expiresAt: String(Math.floor(h.clock.now() / 1000) + 30) }),
    });
    void h.client.start();
    await settle();
    expect(h.requests('/v1/filler/auth')).toHaveLength(0);
    expect(h.ws.sockets).toHaveLength(0);
  });

  test('an unsigned refusal of the challenge route (404) becomes a typed error and a retry with backoff', async () => {
    const h = harness();
    h.http.routes['GET /v1/filler/auth/challenge'] = () => ({ status: 404, body: { type: 'error', code: 'UNKNOWN_REQUEST', message: 'unknown fillerId' } });
    await expect(h.rest.validToken()).rejects.toMatchObject({ code: 'UNKNOWN_REQUEST', known: true, httpStatus: 404, message: expect.stringContaining('unsigned') });
    void h.client.start();
    await settle();
    expect(h.ws.sockets).toHaveLength(0);
    h.clock.advance(250);
    await settle();
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(3);
  });

  test('POST /v1/filler/auth refused unsigned 401 (no live challenge): the next attempt starts over from a fresh challenge', async () => {
    const h = harness();
    let refusals = 1;
    h.http.routes['POST /v1/filler/auth'] = (request) =>
      refusals-- > 0 ? { status: 401, body: { type: 'error', code: 'UNAUTHENTICATED', message: 'no live challenge for this fillerId' } } : h.gw.routes['POST /v1/filler/auth']!(request);
    await expect(h.rest.validToken()).rejects.toMatchObject({ code: 'UNAUTHENTICATED', known: true, httpStatus: 401, message: expect.stringContaining('unsigned') });
    refusals = 1;
    void h.client.start();
    await settle();
    expect(h.ws.sockets).toHaveLength(0);
    h.clock.advance(250);
    const socket = await h.connected();
    const nonces = h.requests('/v1/filler/auth').map((r) => (JSON.parse(r.body!) as { nonce: string }).nonce);
    expect(new Set(nonces).size).toBe(nonces.length); // every attempt answers its own challenge
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(3);
    expect(socket.token).toBe('tok-1');
  });

  test('POST /v1/filler/auth refused unsigned 404 / 429: a typed hint; the 429 holds the login class back', async () => {
    const h = harness();
    h.http.routes['POST /v1/filler/auth'] = () => ({ status: 404, body: { type: 'error', code: 'UNKNOWN_REQUEST', message: 'filler not ACTIVE' } });
    await expect(h.rest.validToken()).rejects.toMatchObject({ code: 'UNKNOWN_REQUEST', httpStatus: 404 });
    h.http.routes['POST /v1/filler/auth'] = () => ({ status: 429, headers: { 'Retry-After': '9' }, body: { type: 'error', code: 'RATE_LIMITED', message: 'login class', retryAfterMs: 8_500 } });
    await expect(h.rest.validToken()).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429, retryAfterMs: 8_500 });
    expect(h.rest.limits.remainingMs('login')).toBe(8_500);
    const challenges = h.requests('/v1/filler/auth/challenge').length;
    await expect(h.rest.validToken()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(challenges); // no request while paused
  });

  test('an unverified refusal of POST /v1/filler/auth is only a hint: a forged UNSUPPORTED_VERSION does not stop the filler', async () => {
    const h = harness();
    h.http.routes['POST /v1/filler/auth'] = () => ({ status: 400, body: h.impostor.frame({ type: 'error', code: 'UNSUPPORTED_VERSION', message: 'forged' }) });
    const refused = h.rest.validToken();
    await expect(refused).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION', message: expect.stringContaining('unsigned') });
    await expect(refused).rejects.not.toBeInstanceOf(UnsupportedVersionError);
    void h.client.start();
    await settle();
    h.clock.advance(250);
    await settle();
    expect(h.session.state).not.toBe('failed');
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(3); // retried, with backoff
  });

  test('UNSUPPORTED_VERSION on the socket: start() rejects with a typed error and no reconnect loop follows', async () => {
    const h = harness();
    const started = h.client.start();
    const socket = await h.connected();
    socket.open();
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'UNSUPPORTED_VERSION', message: 'this filler-gateway speaks "2"' }));
    socket.drop(1008, 'UNSUPPORTED_VERSION');
    await expect(started).rejects.toBeInstanceOf(UnsupportedVersionError);
    h.clock.advance(10 * 60_000);
    await settle();
    expect(h.ws.sockets).toHaveLength(1);
    expect(h.session.state).toBe('failed');
  });

  test('UNSUPPORTED_VERSION from POST /v1/filler/auth: start() rejects, no socket is ever opened', async () => {
    const h = harness();
    h.http.routes['POST /v1/filler/auth'] = () => ({ status: 400, body: h.gateway.frame({ type: 'error', code: 'UNSUPPORTED_VERSION', message: 'protocolVersion "1" is not served' }) });
    const started = h.client.start();
    await expect(started).rejects.toBeInstanceOf(UnsupportedVersionError);
    h.clock.advance(10 * 60_000);
    await settle();
    expect(h.ws.sockets).toHaveLength(0);
    expect(h.session.state).toBe('failed');
  });

  test('a refused upgrade (401) drops the token: the next attempt logs in again and offers the new one', async () => {
    const h = harness();
    void h.client.start();
    const first = await h.connected();
    first.refuse(401);
    h.clock.advance(250);
    const second = await h.connected();
    expect(h.ws.sockets).toHaveLength(2);
    expect(h.requests('/v1/filler/auth')).toHaveLength(2);
    expect(second.token).toBe('tok-2');
    expect(h.gw.accept(second)).toBe(true);
  });

  test('a close before auth.ok drops the token; a close after it keeps it, unless the key was changed (4002)', async () => {
    const h = harness();
    void h.client.start();
    (await h.connected()).drop(1006); // opened nothing, said nothing
    h.clock.advance(250);
    const second = await h.login();
    expect(second.token).toBe('tok-2');

    second.drop(1006);
    h.clock.advance(250);
    const third = await h.login();
    expect(third.token).toBe('tok-2');

    third.drop(4002, 'message key changed');
    h.clock.advance(250);
    expect((await h.connected()).token).toBe('tok-3');
  });

  test('the token is renewed before expiresAt: a reconnect never offers an expiring one', async () => {
    const h = harness({ tokenTtlMs: 120_000, heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const first = await h.login();
    expect(first.token).toBe('tok-1');
    h.clock.advance(60_000);
    first.drop(1006);
    h.clock.advance(250);
    const second = await h.login();
    expect(second.token).toBe('tok-1'); // 60 s left: still well inside its lifetime
    h.clock.advance(35_000); // 25 s left: inside the renewal margin
    second.drop(1006);
    h.clock.advance(250);
    const third = await h.login();
    expect(third.token).toBe('tok-2');
    expect(h.requests('/v1/filler/auth')).toHaveLength(2);
  });

  test('no auth.ok within loginTimeoutMs: the connection is closed and retried with a fresh login', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.connected();
    socket.open();
    h.clock.advance(15_000);
    expect(socket.closed).toBeDefined();
    h.clock.advance(250);
    expect((await h.connected()).token).toBe('tok-2');
  });

  test('a login that never answers is cut by loginTimeoutMs too', async () => {
    const h = harness();
    let hang = true;
    h.http.routes['GET /v1/filler/auth/challenge'] = (request) => (hang ? new Promise(() => undefined) : h.gw.routes['GET /v1/filler/auth/challenge']!(request));
    void h.client.start();
    await settle();
    expect(h.session.state).toBe('connecting');
    h.clock.advance(15_000);
    expect(h.session.state).toBe('waiting');
    expect(h.ws.sockets).toHaveLength(0);
    hang = false;
    h.clock.advance(250);
    expect((await h.connected()).token).toBe('tok-1'); // a new login, not the hung one
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(2);
  });

  test('stop() before the first login rejects start() with FillerStoppedError', async () => {
    const h = harness();
    const started = h.client.start();
    await h.client.stop();
    await expect(started).rejects.toBeInstanceOf(FillerStoppedError);
    h.clock.advance(60_000);
    await settle();
    expect(h.ws.sockets).toHaveLength(0);
  });

  test('the token never reaches the logs, even from an adapter error that quotes the subprotocols', async () => {
    const h = harness({
      webSocket: (_url, _handlers, protocols) => {
        throw new Error(`invalid subprotocol "${protocols[1]}"`);
      },
    });
    void h.client.start();
    await settle();
    h.clock.advance(250);
    await settle();
    const logged = JSON.stringify(h.logger.entries);
    expect(h.requests('/v1/filler/auth')).toHaveLength(2); // each failed connect dropped its token
    expect(logged).toContain('<token>');
    expect(logged).not.toMatch(/tok-\d/);

    const g = harness();
    void g.client.start();
    (await g.connected()).refuse(401);
    g.clock.advance(250);
    const socket = await g.login();
    socket.drop(4029);
    g.clock.advance(250);
    await settle();
    expect(JSON.stringify(g.logger.entries)).not.toMatch(/tok-\d/);
  });
});

describe('rate limits per fillerId (RATE_LIMITED, retryAfterMs)', () => {
  test('a login refused 429 (unsigned, retryAfterMs) is not retried before retryAfterMs', async () => {
    const h = harness();
    let limited = true;
    h.http.routes['GET /v1/filler/auth/challenge'] = (request) =>
      limited ? { status: 429, body: { type: 'error', code: 'RATE_LIMITED', message: 'login rate class over its limit', retryAfterMs: 5_000 } } : h.gw.routes['GET /v1/filler/auth/challenge']!(request);
    void h.client.start();
    await settle();
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(1);
    limited = false;
    h.clock.advance(4_999);
    await settle();
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(1);
    expect(h.ws.sockets).toHaveLength(0);
    h.clock.advance(1);
    await settle();
    expect(h.requests('/v1/filler/auth/challenge')).toHaveLength(2);
    expect(h.ws.sockets).toHaveLength(1);
  });

  test('close 4029: the reconnect waits at least the last retryAfterMs filler-gateway named', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'RATE_LIMITED', message: 'cooling down', retryAfterMs: 20_000 }));
    socket.drop(4029, 'rate limited');
    h.clock.advance(19_999);
    await settle();
    expect(h.ws.sockets).toHaveLength(1);
    h.clock.advance(1);
    await settle();
    expect(h.ws.sockets).toHaveLength(2);
    expect(h.ws.sockets[1]!.token).toBe('tok-1'); // a cooldown is not a bad token
  });

  test('error RATE_LIMITED on the socket holds back the class of the refused frame until retryAfterMs, logged once', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    const quote = (id: string) => h.client.seal<QuoteMessage>({ type: 'quote', id, requestId: 'rq-1', amountOut: '100', validUntil: '1790000100', nonce: '1', sig: `0x${'00'.repeat(65)}` });
    expect(h.client.send(await quote('q-1'))).toBe(true);
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, re: 'q-1', code: 'RATE_LIMITED', message: 'quote rate class over its limit', retryAfterMs: 3_000 }));
    await settle();
    expect(h.client.rateLimitedMs('quote')).toBe(3_000);
    expect(h.client.rateLimitedMs('quote.reconfirm.reply')).toBe(3_000);
    expect(h.client.send(await quote('q-2'))).toBe(false);
    expect(h.client.send(await quote('q-3'))).toBe(false);
    expect(h.logger.entries.filter((e) => e.message === 'filler-gateway: rate limited, frames of this class held back')).toHaveLength(1);
    // another class is not held back
    expect(h.client.send(await h.client.seal({ type: 'ping', id: 'p-1' }))).toBe(true);
    expect(socket.sentFrames().map((f) => f.id)).toEqual(['q-1', 'p-1']);
    h.clock.advance(3_000);
    expect(h.client.send(await quote('q-4'))).toBe(true);
  });

  test('a ticket action is refused locally with the remaining retryAfterMs while the ticket class is paused, session up or down', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    const report = await h.client.seal({ type: 'fill.reported', id: 'f-1', orderHash: ORDER_HASH, attempt: 1, txRef: '0x01' });
    expect(h.client.send(report)).toBe(true);
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, re: 'f-1', code: 'RATE_LIMITED', message: 'ticket class', retryAfterMs: 2_000 }));
    await settle();
    const decline = await h.client.seal<TicketDecline>({ type: 'ticket.decline', id: 'd-1', orderHash: ORDER_HASH, attempt: 1, reason: 'NO_INVENTORY' });
    await expect(h.client.submitTicket({ action: 'decline', message: decline })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 2_000 });
    socket.drop();
    await expect(h.client.submitTicket({ action: 'decline', message: decline })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(h.requests(`/v1/filler/tickets/${ORDER_HASH}/1/decline`)).toHaveLength(0);
  });

  test('REST 429 on a bearer route (unsigned): retryAfterMs of the body, the class is paused, no request goes out before it', async () => {
    const h = harness();
    let limited = true;
    h.http.routes['GET /v1/filler/tickets'] = () =>
      limited
        ? { status: 429, headers: { 'Retry-After': '5' }, body: { type: 'error', code: 'RATE_LIMITED', message: 'read class', retryAfterMs: 4_000 } }
        : { status: 200, body: { items: [], nextCursor: null } };
    await expect(h.rest.listTickets('OFFERED')).rejects.toMatchObject({ name: 'GatewayError', code: 'RATE_LIMITED', httpStatus: 429, retryAfterMs: 4_000 });
    expect(h.requests('/v1/filler/tickets')).toHaveLength(1);
    limited = false;
    h.clock.advance(3_999);
    await expect(h.rest.listTickets('OFFERED')).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 1 });
    expect(h.requests('/v1/filler/tickets')).toHaveLength(1);
    // another class is not paused
    expect(h.rest.limits.remainingMs('ticket')).toBe(0);
    h.clock.advance(1);
    await expect(h.rest.listTickets('OFFERED')).resolves.toEqual([]);
  });

  test('REST 429 is decided by the status: without retryAfterMs in the body, Retry-After (seconds) is the wait', async () => {
    const h = harness();
    h.http.routes['GET /v1/filler/tickets'] = () => ({ status: 429, headers: { 'Retry-After': '7' }, body: 'Too Many Requests' });
    await expect(h.rest.listTickets()).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429, retryAfterMs: 7_000 });
    expect(h.rest.limits.remainingMs('read')).toBe(7_000);
  });

  test('a signed 429 is read the same way', async () => {
    const h = harness();
    h.http.routes['GET /v1/filler/tickets'] = () => ({ status: 429, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'RATE_LIMITED', message: 'read class', retryAfterMs: 2_500 }) });
    await expect(h.rest.listTickets()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 2_500 });
    expect(h.rest.limits.remainingMs('read')).toBe(2_500);
  });

  test('a non-429 refusal of a bearer route must be signed: an unsigned body is not trusted', async () => {
    const h = harness();
    h.http.routes['GET /v1/filler/tickets'] = () => ({ status: 409, body: { type: 'error', code: 'TICKET_CLOSED', message: 'unsigned' } });
    await expect(h.rest.listTickets()).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE', httpStatus: 409 });
    expect(h.rest.limits.remainingMs('read')).toBe(0);
  });

  test('the ticket poll while down does not storm a rate-limited route', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    let calls = 0;
    h.http.routes['GET /v1/filler/tickets'] = () => {
      calls++;
      return { status: 429, headers: { 'Retry-After': '10' }, body: { type: 'error', code: 'RATE_LIMITED', message: 'read class', retryAfterMs: 10_000 } };
    };
    void h.client.start();
    const socket = await h.login();
    const afterLogin = calls; // the pull after login
    socket.drop(4003, 'suspended');
    for (let i = 0; i < 4; i++) {
      h.clock.advance(2_000);
      await settle();
    }
    expect(calls).toBe(afterLogin);
  });
});

describe('heartbeat and reconnect', () => {
  test('SDK close codes cannot be read as gateway supersession or key revocation', () => {
    for (const code of [CLOSE_HEARTBEAT, CLOSE_LOGIN_TIMEOUT, CLOSE_UNSUPPORTED_VERSION, CLOSE_SOCKET_ERROR]) expect(Object.values(FILLER_CLOSE_CODES)).not.toContain(code);
  });

  test('CAN-3238: a socket error closes with a code a WHATWG WebSocket accepts and logs what the error event says', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    socket.error({ type: 'error', message: 'read ECONNRESET' });
    expect(socket.closed?.code).toBe(CLOSE_SOCKET_ERROR);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ message: 'filler-gateway: socket error', fields: { error: 'read ECONNRESET' } }));
    expect(h.logger.entries).not.toContainEqual(expect.objectContaining({ message: 'filler-gateway: close failed' }));
  });

  test.each([0, 0.999_999])('superseded sessions warn and wait at least 30 seconds before reconnect, even after auth.ok resets backoff (jitter %s)', async (random) => {
    const h = harness({ random: () => random, heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    socket.drop(FILLER_CLOSE_CODES.SUPERSEDED, 'superseded by a newer session');
    expect(h.logger.entries).toContainEqual({ level: 'warn', message: 'filler-gateway: session superseded; another instance is using this fillerId', fields: { fillerId: FILLER, retryAfterMs: 30_000 } });
    const logins = h.requests('/v1/filler/auth').length;
    h.clock.advance(29_999);
    await settle();
    expect(h.ws.sockets).toHaveLength(1);
    expect(h.requests('/v1/filler/auth')).toHaveLength(logins);
    h.clock.advance(1);
    const second = await h.login();
    expect(h.ws.sockets).toHaveLength(2);
    second.drop(FILLER_CLOSE_CODES.SUPERSEDED, 'superseded again');
    h.clock.advance(29_999);
    await settle();
    expect(h.ws.sockets).toHaveLength(2);
    h.clock.advance(1);
    await h.connected();
    expect(h.ws.sockets).toHaveLength(3);
    h.client.stop();
  });
  test('a filler-gateway ping is answered with pong re = ping.id; the SDK pings every interval', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.gateway.frame({ type: 'ping', fillerId: FILLER, id: 'ping-7' }));
    await settle();
    const pong = socket.sentFrames().at(-1)!;
    expect(pong).toEqual({ type: 'pong', id: expect.any(String), re: 'ping-7', fillerId: FILLER, sentAt: h.clock.now(), msgSig: expect.any(String) });
    expect(recoverAddress(hashFillerMessage(pong), pong.msgSig as Hex)).toBe(h.quoteSigner.address);
    h.clock.advance(HEARTBEAT_MS);
    await settle();
    const ping = socket.sentFrames().at(-1)!;
    expect(ping).toMatchObject({ type: 'ping', fillerId: FILLER });
    expect(recoverAddress(hashFillerMessage(ping), ping.msgSig as Hex)).toBe(h.quoteSigner.address);
  });

  test('three silent intervals: the socket is closed (4500) and reopened after backoff', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    h.clock.advance(2 * HEARTBEAT_MS);
    expect(socket.closed).toBeUndefined();
    h.clock.advance(HEARTBEAT_MS);
    expect(socket.closed).toEqual({ code: CLOSE_HEARTBEAT, reason: 'heartbeat missed' });
    expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'disconnected' }));
    h.clock.advance(250);
    await settle();
    expect(h.ws.sockets).toHaveLength(2);
  });

  describe.each<CloseFault>(['throws', 'silent'])('BUG-1914: an SDK-initiated close does not wait on the adapter (close %s)', (fault) => {
    test('a missed heartbeat drops ready, starts the REST fallback and reconnects', async () => {
      const h = harness({ closeFault: fault });
      void h.client.start();
      await h.login();
      h.clock.advance(3 * HEARTBEAT_MS);
      expect(h.session.ready).toBe(false);
      expect(h.session.state).toBe('waiting');
      expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'disconnected', detail: expect.objectContaining({ code: CLOSE_HEARTBEAT }) }));
      h.clock.advance(250);
      await h.login();
      expect(h.ws.sockets).toHaveLength(2);
      expect(h.session.ready).toBe(true);
      h.client.stop();
    });

    test('a login timeout reconnects', async () => {
      const h = harness({ closeFault: fault });
      void h.client.start();
      await h.connected();
      h.clock.advance(15_000);
      expect(h.session.state).toBe('waiting');
      h.clock.advance(250);
      await h.login();
      expect(h.ws.sockets).toHaveLength(2);
      expect(h.session.ready).toBe(true);
      h.client.stop();
    });

    test('a socket error drops ready and reconnects', async () => {
      const h = harness({ closeFault: fault });
      void h.client.start();
      const socket = await h.login();
      socket.error(new Error('read ECONNRESET'));
      expect(h.session.state).toBe('waiting');
      expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'disconnected', detail: expect.objectContaining({ code: CLOSE_SOCKET_ERROR }) }));
      expect(JSON.stringify(h.logger.entries)).not.toContain(socket.token!);
      h.clock.advance(250);
      await h.login();
      expect(h.ws.sockets).toHaveLength(2);
      h.client.stop();
    });
  });

  test('BUG-1914: the old socket\'s late close is ignored, so one heartbeat miss schedules one reconnect', async () => {
    const h = harness({ closeFault: 'throws' });
    void h.client.start();
    const socket = await h.login();
    h.clock.advance(3 * HEARTBEAT_MS);
    socket.drop(1006, 'closeTimeout elapsed');
    h.clock.advance(250);
    await h.login();
    // Past any reconnect the late close could have scheduled, short of the new socket's own heartbeat window.
    h.clock.advance(2 * HEARTBEAT_MS);
    await settle();
    expect(h.ws.sockets).toHaveLength(2);
    const disconnects = h.events.events.filter((e) => e.type === 'stage' && e.stage === 'disconnected');
    expect(disconnects).toEqual([expect.objectContaining({ detail: expect.objectContaining({ code: CLOSE_HEARTBEAT }) })]);
    h.client.stop();
  });

  test('any frame from filler-gateway counts as alive', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    for (let i = 0; i < 5; i++) {
      h.clock.advance(HEARTBEAT_MS);
      socket.receive(h.gateway.frame({ type: 'pong', fillerId: FILLER, re: 'x' }));
    }
    expect(socket.closed).toBeUndefined();
  });

  test('backoff doubles to the ceiling, jittered into [0.5, 1) of it, and resets after a login', async () => {
    const policy = { initialDelayMs: 500, maxDelayMs: 30_000 };
    expect([0, 1, 2, 3, 10].map((n) => backoffDelay(n, policy, () => 0))).toEqual([250, 500, 1_000, 2_000, 15_000]);
    expect(backoffDelay(2, policy, () => 0.999_999_9)).toBeLessThan(2_000);
    expect(backoffDelay(2, policy, () => 0.5)).toBe(1_500);

    const h = harness();
    void h.client.start();
    (await h.connected()).drop();
    h.clock.advance(249);
    await settle();
    expect(h.ws.sockets).toHaveLength(1);
    h.clock.advance(1);
    (await h.connected()).drop();
    expect(h.ws.sockets).toHaveLength(2);
    h.clock.advance(499);
    await settle();
    expect(h.ws.sockets).toHaveLength(2);
    h.clock.advance(1);
    const third = await h.login();
    expect(h.ws.sockets).toHaveLength(3);
    third.drop();
    h.clock.advance(250);
    await settle();
    expect(h.ws.sockets).toHaveLength(4);
  });

  test('a socket factory that throws is retried like a dropped connection', async () => {
    const h = harness();
    let calls = 0;
    const session = new GatewaySession(
      {
        url: URL_, fillerId: FILLER, gatewaySigner: h.gateway.address, tokens: h.rest, seal: h.client.seal, clock: h.clock, logger: h.logger,
        webSocket: () => { calls++; throw new Error('ECONNREFUSED'); },
        random: () => 0, nextId: () => 'x', reconnect: { initialDelayMs: 500, maxDelayMs: 30_000 }, heartbeatMisses: 3, loginTimeoutMs: 15_000, maxMessageAgeMs: 30_000,
      },
      h.client,
    );
    session.start();
    for (const delayMs of [250, 500, 1_000]) {
      await settle();
      h.clock.advance(delayMs);
    }
    await settle();
    expect(calls).toBe(4);
    session.stop();
  });
});

describe('frames after login', () => {
  test('a frame with a foreign signature is dropped and logged; nothing is stored or dispatched', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.impostor.frame({ ...h.offer(), sig: undefined }));
    await settle();
    expect(offers).toHaveLength(0);
    expect(h.store.journal()).toHaveLength(0);
    expect(h.logger.entries).toContainEqual({ level: 'warn', message: 'filler-gateway: frame dropped', fields: { reason: 'wrong-signer', type: 'ticket.offer' } });
  });

  test('a frame addressed to another fillerId is dropped', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.offer({ fillerId: 'another-filler' }));
    await settle();
    expect(offers).toHaveLength(0);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ fields: { reason: 'other-fillerId', type: 'ticket.offer' } }));
  });

  test('TC-SDK-2151-03: a frame whose sentAt is more than maxMessageAgeMs from its arrival is dropped as stale, either way', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.offer({ id: 'old', sentAt: h.clock.now() - 30_001 }));
    socket.receive(h.offer({ id: 'ahead', sentAt: h.clock.now() + 30_001 }));
    socket.receive(h.offer({ id: 'edge', sentAt: h.clock.now() - 30_000 }));
    await settle();
    expect(offers.map((o) => o.frame.id)).toEqual(['edge']);
    expect(h.logger.entries.filter((l) => l.fields?.reason === 'stale').map((l) => l.fields?.id)).toEqual(['old', 'ahead']);
  });

  test('TC-SDK-2151-03: a frame reusing the id of one taken with other content is dropped as replayed', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.offer({ id: 'g-1' }));
    socket.receive(h.offer({ id: 'g-1', attempt: 2 }));
    await settle();
    expect(offers).toHaveLength(1);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ fields: { reason: 'replayed', type: 'ticket.offer', id: 'g-1' } }));
  });

  test('TC-SDK-2151-03: an id is retained until maxMessageAgeMs past its arrival; then it is free for another frame', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.offer({ id: 'g-1' }));
    h.clock.advance(30_000);
    socket.receive(h.offer({ id: 'g-1', attempt: 2 }));
    h.clock.advance(1);
    socket.receive(h.offer({ id: 'g-1', attempt: 3 }));
    await settle();
    expect(offers.map((o) => o.frame.attempt)).toEqual([1, 3]);
    expect(h.logger.entries.filter((l) => l.fields?.reason === 'replayed')).toHaveLength(1);
  });

  test('TC-SDK-2151-03: an auth.ok stale on arrival — the session does not open and the clock skew is logged as an error', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.connected();
    socket.open();
    socket.receive(h.gateway.frame({ type: 'auth.ok', id: 'g-ok-skewed', fillerId: FILLER, heartbeatIntervalMs: 60_000, sentAt: h.clock.now() - 45_000 }));
    await settle();
    expect(h.client.connected).toBe(false);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ level: 'error', fields: { skewMs: 45_000, maxMessageAgeMs: 30_000 } }));
  });

  test('TC-SDK-2151-03: filler-gateway numbering its pings per session — ping-1 of the next session is answered, not dropped as replayed', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const first = await h.login();
    first.receive(h.gateway.frame({ type: 'ping', fillerId: FILLER, id: 'ping-1' }));
    await settle();
    first.drop(1006);
    h.clock.advance(250);
    const second = await h.login();
    second.receive(h.gateway.frame({ type: 'ping', fillerId: FILLER, id: 'ping-1' }));
    await settle();
    expect(second.sentFrames().filter((f) => f.type === 'pong').map((f) => f.re)).toEqual(['ping-1']);
    expect(h.logger.entries.filter((l) => l.fields?.reason === 'replayed')).toEqual([]);
  });

  test('a frame cut mid-way is dropped and the session stays up', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    const text = JSON.stringify(h.offer());
    socket.receive(text.slice(0, 40));
    await settle();
    expect(socket.closed).toBeUndefined();
    expect(h.client.connected).toBe(true);
  });

  test('unknown types are ignored without closing; unknown fields reach the handler untouched (V-2)', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.gateway.frame({ type: 'promo.banner', fillerId: FILLER, text: 'new informational type' }));
    socket.receive(h.offer({ futureField: { nested: true } }));
    await settle();
    expect(socket.closed).toBeUndefined();
    expect(offers).toHaveLength(1);
    expect(offers[0]!.frame.futureField).toEqual({ nested: true });
    expect(offers[0]!.channel).toBe('ws');
  });

  test('every verified frame is journalled byte for byte; a byte-identical redelivery is marked not first-seen', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    const text = JSON.stringify(h.offer());
    socket.receive(text);
    socket.receive(text);
    await settle();
    const journal = h.store.journal();
    expect(journal).toHaveLength(1);
    expect(Buffer.from(journal[0]!.raw).toString('utf8')).toBe(text);
    expect(journal[0]).toMatchObject({ direction: 'from-gateway', type: 'ticket.offer', orderHash: ORDER_HASH, attempt: 1, id: keccakHex(new TextEncoder().encode(text)) });
    expect(offers.map((o) => o.firstSeen)).toEqual([true, false]);
  });

  test('quote.request is journalled with its requestId', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    const text = JSON.stringify(h.gateway.frame({ type: 'quote.request', fillerId: FILLER, requestId: 'rq-1', windowCloseAt: h.clock.now() + 500, quoteTtlMs: 30_000 }));
    socket.receive(text);
    await settle();
    expect(h.store.journal()).toEqual([expect.objectContaining({ type: 'quote.request', requestId: 'rq-1', raw: new TextEncoder().encode(text) })]);
  });

  test('quote.ack is kept byte for byte and attached to its quote', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    const quoteHash: Hex = `0x${'cd'.repeat(32)}`;
    const quote: QuoteMessage = { type: 'quote', id: 'q1', fillerId: FILLER, sentAt: h.clock.now(), msgSig: '0x', requestId: 'rq-1', amountOut: '100', validUntil: '1790000100', nonce: '1', sig: '0x' };
    await h.store.quotes.recordQuote({ requestId: 'rq-1', quoteHash, quote, sentAtMs: h.clock.now() });
    const ack = h.gateway.frame({ type: 'quote.ack', fillerId: FILLER, re: 'q1', requestId: 'rq-1', quoteHash, receivedAt: h.clock.now(), status: 'COUNTED' });
    const text = JSON.stringify(ack);
    socket.receive(text);
    await settle();
    const [stored] = await h.store.quotes.listQuotes('rq-1');
    expect(stored!.ack).toMatchObject({ quoteHash, status: 'COUNTED', sig: ack.sig });
    expect(Buffer.from(h.store.journal()[0]!.raw).toString('utf8')).toBe(text);
  });

  test('ticket.intent.ack is kept and moves an intent-sent attempt to intent-acked', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putTicket({ orderHash: ORDER_HASH, attempt: 1, state: 'intent-sent', updatedAtMs: h.clock.now() }));
    const ack = h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, intentHash: `0x${'ef'.repeat(32)}`, receivedAt: h.clock.now() });
    socket.receive(ack);
    socket.receive(ack);
    await settle();
    const ticket = await h.store.withOrder(ORDER_HASH, (tx) => tx.getTicket(1));
    expect(ticket).toMatchObject({ state: 'intent-acked', intentAck: { intentHash: ack.intentHash, sig: ack.sig } });
    expect(h.store.journal().filter((e) => e.type === 'ticket.intent.ack')).toHaveLength(1);
  });

  test('an error frame becomes a typed error for listeners; an unknown code stays generic', async () => {
    const h = harness();
    const errors: GatewayError[] = [];
    h.client.onGatewayError((e) => errors.push(e));
    void h.client.start();
    const socket = await h.login();
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, re: 'q1', code: 'TICKET_CLOSED', message: 'after acceptBy' }));
    socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'SOMETHING_NEW', message: 'later minor' }));
    await settle();
    expect(errors.map((e) => [e.code, e.known, e.re])).toEqual([
      ['TICKET_CLOSED', true, 'q1'],
      ['SOMETHING_NEW', false, undefined],
    ]);
    expect(socket.closed).toBeUndefined();
  });

  test('a store outage is logged; the session stays up', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    h.store.setAvailable(false);
    socket.receive(h.offer());
    await settle();
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ level: 'error', message: 'filler-gateway: frame handling failed' }));
    expect(h.client.connected).toBe(true);
  });
});

describe('REST fallback (protocol §3.6)', () => {
  // Already sealed (the caller seals; a resend is the same bytes); the signatures are placeholders the fake gateway does not check.
  const intent = (): TicketIntentMessage => ({
    type: 'ticket.intent', id: 'i-1', fillerId: FILLER, sentAt: 1790000000000, msgSig: `0x${'00'.repeat(65)}`,
    orderHash: ORDER_HASH, attempt: 1, validFrom: '1790000000', validUntil: '1790000180',
    deliveryKey: `0x${'42'.repeat(20)}`, repayTo: `0x${'00'.repeat(12)}${'42'.repeat(20)}`, sig: `0x${'00'.repeat(65)}`,
  });
  const receipt = (over: Partial<TicketReceiptEvm> = {}): TicketReceiptEvm => ({
    type: 'ticket.receipt', id: 'r-1', fillerId: FILLER, sentAt: 1790000000000, msgSig: `0x${'00'.repeat(65)}`,
    orderHash: ORDER_HASH, attempt: 1, ticketHash: `0x${'01'.repeat(32)}`, ticketSigHash: `0x${'02'.repeat(32)}`, sig: `0x${'03'.repeat(65)}`, ...over,
  });

  test('after a drop the client pulls GET /v1/filler/tickets with a bearer token and handles the items', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    void h.client.start();
    const socket = await h.login();
    await settle();
    h.http.requests.length = 0;
    h.tickets.OFFERED = [h.offer()];
    socket.drop();
    h.clock.advance(0);
    await settle();

    const paths = h.http.requests.map((r) => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`);
    expect(paths).toEqual([
      'GET /v1/filler/tickets?status=OFFERED&limit=100',
      'GET /v1/filler/tickets?status=ISSUED&limit=100',
    ]);
    expect(h.http.requests[0]!.headers).toMatchObject({ authorization: 'Bearer tok-1' });
    expect(offers).toEqual([expect.objectContaining({ channel: 'rest' })]);
  });

  test('the REST login asks for a challenge by fillerId and signs FillerAuth over it', async () => {
    const h = harness();
    await h.rest.listTickets('OFFERED');
    const [challenge, auth] = h.http.requests;
    expect(challenge!.url).toBe('https://filler-gateway.example/v1/filler/auth/challenge?fillerId=acme-1');
    const body = JSON.parse(auth!.body!) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'auth.response', fillerId: FILLER, keyAddress: h.quoteSigner.address, protocolVersion: '1', nonce: `0x${'1'.padStart(64, '0')}` });
    const signer = recoverTypedDataSigner(
      { domain: FILLER_PROTOCOL_DOMAIN, types: FILLER_AUTH_TYPES, primaryType: 'FillerAuth', message: { fillerId: FILLER, nonce: `0x${'1'.padStart(64, '0')}`, expiresAt: String(Math.floor(h.clock.now() / 1000) + 30) } },
      body.sig as Hex,
    );
    expect(signer).toBe(h.quoteSigner.address);
  });

  test('a list item with a bad signature is dropped', async () => {
    const h = harness();
    h.tickets.OFFERED = [h.impostor.frame({ ...h.offer(), sig: undefined }), h.offer({ attempt: 2 })];
    const items = await h.rest.listTickets('OFFERED');
    expect(items.map((i) => i.frame.attempt)).toEqual([2]);
  });

  test('a 401 renews the token once and repeats the call', async () => {
    const h = harness();
    let calls = 0;
    h.http.routes['GET /v1/filler/tickets'] = () =>
      ++calls === 1 ? { status: 401, body: h.gateway.frame({ type: 'error', code: 'UNAUTHENTICATED', message: 'expired' }) } : { status: 200, body: { items: [], nextCursor: null } };
    await expect(h.rest.listTickets()).resolves.toEqual([]);
    expect(h.http.requests.filter((r) => new URL(r.url).pathname === '/v1/filler/auth')).toHaveLength(2);
  });

  test.each([
    { intentHash: ORDER_HASH },
    { attempt: 2 },
    { re: 'another-request' },
    { orderHash: `0x${'22'.repeat(32)}`, re: 'i-1' },
    { type: 'quote.ack', re: 'i-1' },
    { orderHash: 7, re: 'i-1' },
    { re: null },
    { re: '' },
  ])('BUG-1628 refuses an unrelated ticket intent acknowledgement %j', async (override) => {
    const h = harness();
    const ack = h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, intentHash: hashTicketIntent(intent()), receivedAt: h.clock.now(), ...override });
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/intent`] = () => ({ status: 200, body: ack });
    await expect(h.rest.postTicket({ action: 'intent', message: intent() })).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE' });
  });

  test('BUG-1628 accepts an acknowledgement whose orderHash differs from the intent only in case', async () => {
    const h = harness();
    const lower = `0x${'ab'.repeat(32)}` as Hex;
    const ack = h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: `0x${'AB'.repeat(32)}`, attempt: 1, re: intent().id });
    h.http.routes[`POST /v1/filler/tickets/${lower}/1/intent`] = () => ({ status: 200, body: ack });
    await expect(h.rest.postTicket({ action: 'intent', message: { ...intent(), orderHash: lower } })).resolves.toMatchObject({ frame: { sig: ack.sig } });
  });

  test('BUG-1628 refuses an intent acknowledgement without a valid filler-gateway signature and says why', async () => {
    const h = harness();
    const ack = h.impostor.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, re: intent().id });
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/intent`] = () => ({ status: 200, body: ack });
    await expect(h.rest.postTicket({ action: 'intent', message: intent() })).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE', message: expect.stringMatching(/failed verification/) });
  });

  test.each([-30_001, -30_000, 30_000, 30_001])('BUG-1628 applies the symmetric REST acknowledgement window at offset %i', async (offset) => {
    const h = harness();
    const ack = h.gateway.frame({
      type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1,
      re: intent().id, sentAt: h.clock.now() + offset,
    });
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/intent`] = () => ({ status: 200, body: ack });

    const result = h.rest.postTicket({ action: 'intent', message: intent() });
    if (Math.abs(offset) === 30_000) await expect(result).resolves.toMatchObject({ frame: { sig: ack.sig } });
    else await expect(result).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE', message: expect.stringContaining(`skewMs=${-offset}`) });
  });

  test.each<[FillerConfig['transport'], number, number]>([
    [{ maxMessageAgeMs: 60_000 }, 45_000, 60_001],
    [undefined, 30_000, 30_001],
  ])('BUG-1628 createFiller with transport %j holds REST acknowledgements to its window', async (transport, acceptedAge, refusedAge) => {
    const h = harness();
    const validToken = jest.spyOn(GatewayRest.prototype, 'validToken');
    try {
      const filler = createFiller({
        gatewayUrl: URL_,
        fillerId: FILLER,
        gatewaySigner: h.gateway.address,
        ticketSigners: [h.gateway.address],
        quoteSigner: h.quoteSigner,
        fillSigners: { 'eip155:1': { ...createTestTypedDataSigner(FILL_KEY), signTransaction: async () => '0x02' } },
        rpc: { 'eip155:1': [new FakeEvmRpc()] },
        chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } },
        tickets: { deltaIssueMs: 3_000 },
        store: h.store,
        webSocket: h.ws.factory,
        fetch: h.http.fetch,
        clock: h.clock,
        instanceId: 'replica-1',
        ...(transport && { transport }),
      });
      await filler.restToken();
      const rest = validToken.mock.contexts[0] as GatewayRest;

      const path = `POST /v1/filler/tickets/${ORDER_HASH}/1/intent`;
      const replyAt = (age: number) => ({
        status: 200,
        body: h.gateway.frame({
          type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1,
          re: intent().id, sentAt: h.clock.now() - age,
        }),
      });
      h.http.routes[path] = () => replyAt(acceptedAge);
      await expect(rest.postTicket({ action: 'intent', message: intent() })).resolves.toMatchObject({ frame: { re: intent().id } });
      h.http.routes[path] = () => replyAt(refusedAge);
      await expect(rest.postTicket({ action: 'intent', message: intent() })).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE' });
    } finally {
      validToken.mockRestore();
    }
  });

  test('an error body becomes the typed error with its HTTP status', async () => {
    const h = harness();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/intent`] = () => ({
      status: 409,
      body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'TICKET_CLOSED', message: 'after acceptBy' }),
    });
    await expect(h.rest.postTicket({ action: 'intent', message: intent() })).rejects.toMatchObject({ name: 'GatewayError', code: 'TICKET_CLOSED', known: true, httpStatus: 409 });
  });

  test('an error body without a valid filler-gateway signature is not trusted', async () => {
    const h = harness();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/decline`] = () => ({
      status: 409,
      body: h.impostor.frame({ type: 'error', fillerId: FILLER, code: 'TICKET_CLOSED', message: 'forged' }),
    });
    const decline = await h.client.seal<TicketDecline>({ type: 'ticket.decline', id: 'd-1', orderHash: ORDER_HASH, attempt: 1, reason: 'NO_INVENTORY' });
    await expect(h.rest.postTicket({ action: 'decline', message: decline })).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE', httpStatus: 409 });
  });

  // BUG-1615: a WebSocket send proves only that the bytes reached the socket; the HTTP status is the acknowledgement.
  test('submitTicket: a POST even while the session is ready, nothing on the socket; the ack is handled like a frame; a repeat is the same request', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putTicket({ orderHash: ORDER_HASH, attempt: 1, state: 'intent-sent', updatedAtMs: h.clock.now() }));
    const ack = h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, intentHash: hashTicketIntent(intent()), receivedAt: h.clock.now() });
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/intent`] = () => ({ status: 200, body: ack });
    await expect(h.client.submitTicket({ action: 'intent', message: intent() })).resolves.toBeUndefined();
    await expect(h.client.submitTicket({ action: 'intent', message: intent() })).resolves.toBeUndefined();
    expect(h.client.connected).toBe(true);
    expect(socket.sentFrames().filter((f) => f.type === 'ticket.intent')).toEqual([]);
    const posts = h.http.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/intent'));
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toBe(posts[1]!.body);
    const ticket = await h.store.withOrder(ORDER_HASH, (tx) => tx.getTicket(1));
    expect(ticket).toMatchObject({ state: 'intent-acked', intentAck: { sig: ack.sig } });
  });

  test('BUG-1615: submitTicket rejects on a refusal while the session is ready, and nothing is journalled to-gateway', async () => {
    const h = harness();
    void h.client.start();
    await h.login();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`] = () => ({ status: 500, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'INTERNAL', message: 'refused' }) });
    await expect(h.client.submitTicket({ action: 'receipt', message: receipt() })).rejects.toMatchObject({ code: 'INTERNAL', httpStatus: 500 });
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([]);
  });

  test('N-14: an acknowledged receipt is journalled to-gateway under its order as the bytes posted; an intent or a decline is not', async () => {
    const h = harness();
    const outsideAnOrder = jest.spyOn(h.store, 'appendEvidence');
    const upper = `0x${'AB'.repeat(32)}` as Hex;
    for (const action of ['receipt', 'decline'] as const) h.http.routes[`POST /v1/filler/tickets/${upper}/1/${action}`] = () => ({ status: 200, body: {} });
    const ack = h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, orderHash: upper.toLowerCase(), attempt: 1, intentHash: hashTicketIntent({ ...intent(), orderHash: upper }), receivedAt: h.clock.now() });
    h.http.routes[`POST /v1/filler/tickets/${upper}/1/intent`] = () => ({ status: 200, body: ack });
    await h.client.submitTicket({ action: 'intent', message: { ...intent(), orderHash: upper } });
    await h.client.submitTicket({ action: 'decline', message: { type: 'ticket.decline', id: 'd-1', fillerId: FILLER, sentAt: 1790000000000, msgSig: `0x${'00'.repeat(65)}`, orderHash: upper, attempt: 1, reason: 'OTHER' } });
    await h.client.submitTicket({ action: 'receipt', message: receipt({ orderHash: upper }) });
    const [posted] = h.http.requests.filter((r) => r.url.endsWith('/receipt'));
    const raw = new TextEncoder().encode(posted!.body!);
    const lower = upper.toLowerCase() as Hex;
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([{ id: keccakHex(raw), direction: 'to-gateway', type: 'ticket.receipt', raw, atMs: h.clock.now(), orderHash: lower, attempt: 1 }]);
    // Under the order's lock, as every entry that names an order.
    expect(outsideAnOrder).not.toHaveBeenCalled();
  });

  // BUG-1615 review N-3: every ticket action is a POST now, and the desk runs one worker per attempt.
  test('a ticket POST with no answer within TICKET_POST_TIMEOUT_MS rejects as a transport failure, not a refusal', async () => {
    const h = harness();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`] = () => new Promise(() => undefined);
    let failure: unknown;
    void h.client.submitTicket({ action: 'receipt', message: receipt() }).catch((error: unknown) => (failure = error));
    await settle();
    h.clock.advance(TICKET_POST_TIMEOUT_MS - 1);
    await settle();
    expect(failure).toBeUndefined();
    h.clock.advance(1);
    await settle();
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(GatewayError);
    expect(String(failure)).toMatch(`no answer within ${TICKET_POST_TIMEOUT_MS} ms`);
    expect(isFinalTicketRefusal(failure)).toBe(false);
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([]);
  });

  test('a ticket POST answered in time is not cut short by its timeout', async () => {
    const h = harness();
    let answer: (a: { status: number; body: unknown }) => void = () => undefined;
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`] = () => new Promise((resolve) => (answer = resolve));
    let outcome = 'pending';
    const timersBefore = h.clock.pending;
    void h.client.submitTicket({ action: 'receipt', message: receipt() }).then(() => (outcome = 'delivered'), () => (outcome = 'failed'));
    await settle();
    h.clock.advance(TICKET_POST_TIMEOUT_MS - 1);
    answer({ status: 200, body: {} });
    await settle();
    // The timer goes with the answer: none is left behind per POST.
    expect(h.clock.pending).toBe(timersBefore);
    h.clock.advance(60_000);
    await settle();
    expect(outcome).toBe('delivered');
  });

  // BUG-1615 review N-1: the gateway answers a repeated decline TICKET_CLOSED, not idempotently.
  test('a decline answered TICKET_CLOSED, or any action answered REPLAYED_MESSAGE, is held by filler-gateway: delivered', async () => {
    const h = harness();
    const refuse = (code: string) => () => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code, message: 'refused' }) });
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/decline`] = refuse('TICKET_CLOSED');
    const decline = await h.client.seal<TicketDecline>({ type: 'ticket.decline', id: 'd-1', orderHash: ORDER_HASH, attempt: 1, reason: 'NO_INVENTORY' });
    await expect(h.client.submitTicket({ action: 'decline', message: decline })).resolves.toBeUndefined();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`] = refuse('REPLAYED_MESSAGE');
    await expect(h.client.submitTicket({ action: 'receipt', message: receipt() })).resolves.toBeUndefined();
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([expect.objectContaining({ type: 'ticket.receipt' })]);
  });

  // BUG-1615 review of #298: an abandoned receipt POST may land after the desk declined TICKET_TTL_TOO_SHORT; the
  // gateway then holds the ticket RECEIPTED and answers the decline TICKET_CLOSED, and penalises a NO_SHOW.
  test('a decline answered TICKET_CLOSED is not resent but made visible: a warn and stage ticket.decline.closed; REPLAYED_MESSAGE is neither', async () => {
    const h = harness();
    const route = `POST /v1/filler/tickets/${ORDER_HASH}/1/decline`;
    const refuse = (code: string) => () => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code, message: 'refused' }) });
    const decline = await h.client.seal<TicketDecline>({ type: 'ticket.decline', id: 'd-1', orderHash: ORDER_HASH, attempt: 1, reason: 'TICKET_TTL_TOO_SHORT' });
    const closed = () => h.events.events.filter((e) => e.type === 'stage' && e.stage === 'ticket.decline.closed');
    const warned = () => h.logger.entries.filter((e) => e.level === 'warn' && e.message.includes('filler-gateway had already closed the ticket'));
    h.http.routes[route] = refuse('REPLAYED_MESSAGE');
    await expect(h.client.submitTicket({ action: 'decline', message: decline })).resolves.toBeUndefined();
    expect(closed()).toEqual([]);
    expect(warned()).toEqual([]);
    h.http.routes[route] = refuse('TICKET_CLOSED');
    await expect(h.client.submitTicket({ action: 'decline', message: decline })).resolves.toBeUndefined();
    expect(closed()).toEqual([{ type: 'stage', stage: 'ticket.decline.closed', atMs: h.clock.now(), orderHash: ORDER_HASH, attempt: 1, detail: { reason: 'TICKET_TTL_TOO_SHORT' } }]);
    expect(warned()).toEqual([expect.objectContaining({ fields: expect.objectContaining({ orderHash: ORDER_HASH, attempt: 1, reason: 'TICKET_TTL_TOO_SHORT' }) })]);
  });

  test.each(['intent', 'receipt'] as const)('a %s answered TICKET_CLOSED is refused, not delivered', async (action) => {
    const h = harness();
    h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/${action}`] = () => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'TICKET_CLOSED', message: 'closed' }) });
    const request = action === 'intent' ? { action, message: intent() } : { action, message: receipt() };
    await expect(h.client.submitTicket(request as never)).rejects.toMatchObject({ code: 'TICKET_CLOSED' });
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([]);
  });

  // BUG-1615 review N-2: each resend spends a token of the ticket rate class every attempt of this filler shares.
  test.each(['BAD_REQUEST', 'UNSUPPORTED_VERSION', 'UNSUPPORTED_TYPE', 'BAD_SIGNATURE', 'TICKET_REFUSED', 'UNKNOWN_REQUEST', 'UNKNOWN_TICKET', 'TICKET_CLOSED', 'NOT_ELIGIBLE'])('%s is a final refusal of a ticket action', (code) => {
    expect(isFinalTicketRefusal(new GatewayError(code, true, 'refused'))).toBe(true);
  });

  test.each(['RATE_LIMITED', 'INTERNAL', 'STALE_MESSAGE', 'UNAUTHENTICATED', 'REPLAYED_MESSAGE', 'UNVERIFIED_RESPONSE', 'SOMETHING_NEW'])('%s is worth sending again', (code) => {
    expect(isFinalTicketRefusal(new GatewayError(code, false, 'refused'))).toBe(false);
  });

  test('a failure that is not a GatewayError (network, timeout) is worth sending again', () => {
    expect(isFinalTicketRefusal(new TypeError('fetch failed'))).toBe(false);
  });

  test('frames with no REST route are not sent while down', async () => {
    const h = harness();
    void h.client.start();
    const socket = await h.login();
    socket.drop();
    expect(h.client.send(await h.client.seal({ type: 'fill.reported', id: 'f', orderHash: ORDER_HASH, attempt: 1, txRef: '0x01' }))).toBe(false);
  });

  test('GET /v1/filler/attestations/{orderHash}: 404 ATTESTATIONS_NOT_READY is «not yet»; a verified frame goes to the settle.attestations handler as rest', async () => {
    const h = harness();
    const seen = record(h, 'settle.attestations');
    const path = `GET /v1/filler/attestations/${ORDER_HASH}`;
    h.http.routes[path] = () => ({ status: 404, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'ATTESTATIONS_NOT_READY', message: 'fewer than threshold' }) });
    await expect(h.client.pullAttestations(ORDER_HASH)).resolves.toBe(false);
    expect(seen).toEqual([]);

    const frame = h.gateway.frame({ type: 'settle.attestations', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, sourceChainId: 'eip155:56', proof: {}, signatures: [], setId: 1, threshold: 2, refundAfter: '1790003600' });
    h.http.routes[path] = () => ({ status: 200, body: frame });
    await expect(h.client.pullAttestations(ORDER_HASH)).resolves.toBe(true);
    expect(seen).toEqual([expect.objectContaining({ channel: 'rest', firstSeen: true, frame: expect.objectContaining({ type: 'settle.attestations', sig: frame.sig }) })]);
    expect(h.store.journal().filter((e) => e.type === 'settle.attestations')).toHaveLength(1);
  });

  test('TC-SDK-2713-10: peekAttestations returns the verified set without handling or journalling it; a body not signed by filler-gateway is refused', async () => {
    const h = harness();
    const seen = record(h, 'settle.attestations');
    const path = `GET /v1/filler/attestations/${ORDER_HASH}`;
    h.http.routes[path] = () => ({ status: 404, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'ATTESTATIONS_NOT_READY', message: 'fewer than threshold' }) });
    await expect(h.client.peekAttestations(ORDER_HASH)).resolves.toBeUndefined();

    const frame = h.gateway.frame({ type: 'settle.attestations', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1, sourceChainId: 'eip155:56', proof: {}, signatures: [], setId: 1, threshold: 2, refundAfter: '1790003600' });
    h.http.routes[path] = () => ({ status: 200, body: frame });
    await expect(h.client.peekAttestations(ORDER_HASH)).resolves.toMatchObject({ frame: expect.objectContaining({ type: 'settle.attestations', sig: frame.sig }) });
    expect(seen).toEqual([]);
    expect(h.store.journal().filter((e) => e.type === 'settle.attestations')).toHaveLength(0);

    h.http.routes[path] = () => ({ status: 200, body: h.impostor.frame({ type: 'settle.attestations', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1 }) });
    await expect(h.client.peekAttestations(ORDER_HASH)).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE' });
  });

  test('an attestation body not signed by filler-gateway is refused, never handled', async () => {
    const h = harness();
    const seen = record(h, 'settle.attestations');
    h.http.routes[`GET /v1/filler/attestations/${ORDER_HASH}`] = () => ({ status: 200, body: h.impostor.frame({ type: 'settle.attestations', fillerId: FILLER, orderHash: ORDER_HASH, attempt: 1 }) });
    await expect(h.client.pullAttestations(ORDER_HASH)).rejects.toMatchObject({ code: 'UNVERIFIED_RESPONSE' });
    expect(seen).toEqual([]);
  });

  test('restOrigin maps ws to http for the local stand', async () => {
    const h = harness();
    const rest = new GatewayRest({ gatewayUrl: 'ws://localhost:3010/v1', fillerId: FILLER, gatewaySigner: h.gateway.address, quoteSigner: h.quoteSigner, seal: h.client.seal, fetch: h.http.fetch, clock: h.clock, logger: h.logger, nextId: () => 'x' });
    await expect(rest.listTickets('OFFERED')).resolves.toEqual([]);
    expect(h.http.requests[0]!.url).toBe('http://localhost:3010/v1/filler/auth/challenge?fillerId=acme-1');
  });
});

describe('createFiller().start()', () => {
  const fillSigner = (key: Hex): FillSigner => ({ ...createTestTypedDataSigner(key), signTransaction: async () => '0x02' });

  test('logs in over REST, connects over the injected factory with the token and resolves; stop() closes the session', async () => {
    const clock = new FakeClock();
    const gateway = createTestGatewaySigner(GATEWAY_KEY, clock);
    const ws = createFakeWebSocketFactory();
    const gw = createFakeGatewayLogin(gateway, { fillerId: FILLER, clock, heartbeatIntervalMs: HEARTBEAT_MS });
    const http = createFakeFetch(gw.routes);
    const config: FillerConfig = {
      gatewayUrl: URL_,
      fillerId: FILLER,
      gatewaySigner: gateway.address,
      ticketSigners: ['0x2222222222222222222222222222222222222222'],
      quoteSigner: createTestTypedDataSigner(QUOTE_KEY),
      fillSigners: { 'eip155:1': fillSigner(FILL_KEY) },
      rpc: { 'eip155:1': [new FakeEvmRpc()] },
      chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } },
      tickets: { deltaIssueMs: 3_000 },
      store: new InMemoryFillerStore(clock),
      webSocket: ws.factory,
      fetch: http.fetch,
      clock,
      instanceId: 'replica-1',
      transport: { random: () => 0 },
    };
    const filler = createFiller(config);
    filler.onQuoteRequest(async () => null);
    filler.onReconfirm(async () => true);
    filler.onTicketOffer(async () => 'decline');
    const started = filler.start();
    void filler.start();
    await settle();
    expect(ws.sockets).toHaveLength(1);
    const socket = ws.sockets[0]!;
    expect(socket.protocols).toEqual(['cancore-filler.v1', 'bearer.tok-1']);
    const response = JSON.parse(http.requests.find((r) => pathOf(r.url) === '/v1/filler/auth')!.body!) as Record<string, unknown>;
    expect(String(response.id).startsWith('replica-1:')).toBe(true);
    expect(gw.accept(socket)).toBe(true);
    await expect(started).resolves.toBeUndefined();
    await filler.stop();
    expect(socket.closed).toEqual({ code: 1000, reason: 'filler stopping' });
    clock.advance(60_000);
    expect(ws.sockets).toHaveLength(1);
  });
});

describe('createFrameIds', () => {
  test('ids are ≤ 64 characters, distinct, and differ between replicas and restarts', () => {
    const a = createFrameIds('3f1c2b8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', 1_790_000_000_000);
    const b = createFrameIds('3f1c2b8e-1d2a-4c3b-9e8f-7a6b5c4d3e2f', 1_790_000_000_001);
    const ids = [a(), a(), b()];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id.length).toBeLessThanOrEqual(64);
    expect(createFrameIds('x'.repeat(200), 1)().length).toBeLessThanOrEqual(64);
  });
});

describe('BUG-1914 terminal sessions', () => {
  test.each(['stop', 'fail'])('%s clears timers and ignores a late auth.ok', async (ending) => {
    const h = harness({ closeFault: 'throws' });
    h.session.start();
    const socket = await h.connected();
    socket.open();
    expect(h.clock.pending).toBeGreaterThan(0);
    if (ending === 'stop') h.session.stop();
    else socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'UNSUPPORTED_VERSION', message: 'unsupported' }));
    await settle();
    expect(h.clock.pending).toBe(0);
    socket.receive(h.gateway.frame({ type: 'auth.ok', fillerId: FILLER, heartbeatIntervalMs: 60_000 }));
    await settle();
    expect(h.session.state).toBe(ending === 'stop' ? 'stopped' : 'failed');
    expect(h.clock.pending).toBe(0);
  });

  test('stop during backoff cancels the reconnect timer without a socket', async () => {
    const h = harness();
    h.session.start();
    (await h.connected()).drop();
    expect(h.clock.pending).toBeGreaterThan(0);
    h.session.stop();
    expect(h.clock.pending).toBe(0);
  });

  test('synchronous factory error before socket assignment keeps the login timeout live', async () => {
    const ws = createFakeWebSocketFactory();
    const h = harness({
      webSocket: (url, handlers, protocols) => {
        handlers.onError(new Error('early error'));
        return ws.factory(url, handlers, protocols);
      },
    });
    h.session.start();
    await h.connected();
    h.clock.advance(15_000);
    expect(h.session.state).toBe('waiting');
    h.session.stop();
  });
});

describe('BUG-1975 a ticket pull filler-gateway never answers', () => {
  /** `GET /v1/filler/tickets?status=OFFERED` never answers; returns how many were sent. */
  const hangOffered = (h: ReturnType<typeof harness>) => {
    let sent = 0;
    h.http.routes['GET /v1/filler/tickets'] = (request) => {
      if (new URL(request.url).searchParams.get('status') !== 'OFFERED') return { status: 200, body: { items: [], nextCursor: null } };
      sent++;
      return new Promise(() => undefined);
    };
    return () => sent;
  };

  test('BUG-1975-01: is given up after TICKET_PULL_TIMEOUT_MS, and the next sync pulls afresh', async () => {
    const h = harness();
    const sent = hangOffered(h);
    void h.client.syncTickets();
    await settle();
    h.clock.advance(TICKET_PULL_TIMEOUT_MS - 1);
    await settle();
    void h.client.syncTickets();
    await settle();
    expect(sent()).toBe(1);

    h.clock.advance(1);
    await settle();
    void h.client.syncTickets();
    await settle();
    expect(sent()).toBe(2);
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ level: 'warn', message: 'filler-gateway REST: ticket pull failed', fields: { error: `not done within ${TICKET_PULL_TIMEOUT_MS} ms` } }));
  });

  test('BUG-1975-02: the poll while down goes on past it', async () => {
    const h = harness({ heartbeatIntervalMs: 600_000 });
    void h.client.start();
    const socket = await h.login();
    const sent = hangOffered(h);
    socket.drop(4003, 'suspended');
    h.clock.advance(0);
    await settle();
    expect(sent()).toBe(1);

    h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await settle();
    h.clock.advance(2_000);
    await settle();
    expect(sent()).toBe(2);
  });

  test('BUG-1975-03: stop() does not wait on it for longer than TICKET_PULL_TIMEOUT_MS', async () => {
    const h = harness();
    hangOffered(h);
    void h.client.syncTickets();
    await settle();
    let stopped = false;
    void h.client.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);
    h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await settle();
    expect(stopped).toBe(true);
  });

  /** The first `GET /v1/filler/tickets?status=OFFERED` is held until `answer()`, then lists one offer (none if `empty`); returns the GETs sent. */
  const holdFirstOffered = (h: ReturnType<typeof harness>, empty = false) => {
    const gets: string[] = [];
    let answer: () => void = () => undefined;
    h.http.routes['GET /v1/filler/tickets'] = (request) => {
      const status = new URL(request.url).searchParams.get('status')!;
      gets.push(status);
      const listed = { status: 200, body: { items: status === 'OFFERED' && !empty ? [h.offer()] : [], nextCursor: null } };
      return gets.length === 1 ? new Promise((resolve) => (answer = () => resolve(listed))) : listed;
    };
    return { gets, answer: () => answer() };
  };

  test.each([
    ['stop', false],
    ['timeout', false],
    ['stop', true],
    ['timeout', true],
  ])('BUG-1975-04: a pull answering after %s (empty page: %p) is neither handled nor followed by the next GET', async (ending, empty) => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    const pull = holdFirstOffered(h, empty);
    void h.client.syncTickets();
    await settle();
    if (ending === 'stop') void h.client.stop();
    else h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await settle();

    pull.answer();
    await settle();
    expect(pull.gets).toEqual(['OFFERED']);
    expect(offers).toEqual([]);
    expect(h.store.journal().filter((e) => e.type === 'ticket.offer')).toEqual([]);
  });

  test('BUG-1975-05: a late first page with a cursor leads to no next page once stop() has ended', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    const gets: string[] = [];
    let answer: () => void = () => undefined;
    h.http.routes['GET /v1/filler/tickets'] = (request) => {
      gets.push(new URL(request.url).search);
      const first = { status: 200, body: { items: [h.offer()], nextCursor: 'page-2' } };
      return gets.length === 1 ? new Promise((resolve) => (answer = () => resolve(first))) : { status: 200, body: { items: [], nextCursor: null } };
    };
    void h.client.syncTickets();
    await settle();
    const stopped = h.client.stop();
    h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await stopped;

    answer();
    await settle();
    expect(gets).toHaveLength(1);
    expect(offers).toEqual([]);
  });

  test('BUG-1975-06: an item whose journal write ends after stop() is not handed to its handler', async () => {
    const h = harness();
    const offers = record(h, 'ticket.offer');
    h.tickets.OFFERED = [h.offer()];
    const withOrder = h.store.withOrder.bind(h.store);
    let journalled: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (journalled = resolve));
    h.store.withOrder = (async (...args: Parameters<typeof withOrder>) => {
      await gate;
      return withOrder(...args);
    }) as typeof h.store.withOrder;
    void h.client.syncTickets();
    await settle();
    const stopped = h.client.stop();
    h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await stopped;

    journalled();
    await settle();
    expect(h.store.journal().filter((e) => e.type === 'ticket.offer')).toHaveLength(1);
    expect(offers).toEqual([]);
  });

  test('BUG-1975-07: a pull stopped while it waits for its token sends no ticket GET once the login ends', async () => {
    const h = harness();
    const answer = h.gw.routes['POST /v1/filler/auth']!;
    let login: () => void = () => undefined;
    h.http.routes['POST /v1/filler/auth'] = (request) => new Promise((resolve) => (login = () => resolve(answer(request) as never)));
    void h.client.syncTickets();
    await settle();
    const stopped = h.client.stop();
    login();
    await stopped;
    await settle();
    expect(h.requests('/v1/filler/tickets')).toHaveLength(0);
  });

  test('BUG-1975-08: a 429 answering a given-up pull late does not hold back the next pull', async () => {
    const h = harness();
    let answer: () => void = () => undefined;
    let sent = 0;
    h.http.routes['GET /v1/filler/tickets'] = () => {
      sent++;
      const limited = { status: 429, headers: { 'Retry-After': '600' }, body: { type: 'error', code: 'RATE_LIMITED', message: 'read class', retryAfterMs: 600_000 } };
      return sent === 1 ? new Promise((resolve) => (answer = () => resolve(limited))) : { status: 200, body: { items: [], nextCursor: null } };
    };
    void h.client.syncTickets();
    await settle();
    h.clock.advance(TICKET_PULL_TIMEOUT_MS);
    await settle();
    answer();
    await settle();
    expect(h.rest.limits.remainingMs('read')).toBe(0);

    await h.client.syncTickets();
    expect(sent).toBe(3);
  });
});
