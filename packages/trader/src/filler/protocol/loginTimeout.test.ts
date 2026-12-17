import type { Hex } from '@cancore/contracts';
import { createFakeFetch, createFakeGatewayLogin, createRecordingLogger, createTestGatewaySigner, createTestTypedDataSigner, FakeClock, type FakeAnswer } from '../testing';
import { systemClock, type Clock } from '../runtime';
import { createSealer } from './envelope';
import { GatewayRest, TICKET_POST_TIMEOUT_MS, TOKEN_MARGIN_MS } from './rest';
import { DEFAULT_LOGIN_TIMEOUT_MS } from './session';

const GATEWAY_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const QUOTE_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FILLER = 'acme-1';
const ORDER_HASH: Hex = `0x${'11'.repeat(32)}`;
const TOKEN_TTL_MS = 600_000;

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function harness<C extends Clock = FakeClock>(loginTimeoutMs?: number, clock: C = new FakeClock() as Clock as C) {
  const gateway = createTestGatewaySigner(GATEWAY_KEY, clock);
  const login = createFakeGatewayLogin(gateway, { fillerId: FILLER, clock, tokenTtlMs: TOKEN_TTL_MS });
  const http = createFakeFetch({ ...login.routes, [`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`]: () => ({ status: 200, body: {} }) });
  const quoteSigner = createTestTypedDataSigner(QUOTE_KEY);
  const seal = createSealer({ fillerId: FILLER, messageSigner: quoteSigner, clock });
  const rest = new GatewayRest({ gatewayUrl: 'wss://filler-gateway.example/v1', fillerId: FILLER, gatewaySigner: gateway.address, quoteSigner, seal, fetch: http.fetch, clock, logger: createRecordingLogger(), nextId: () => 'x', ...(loginTimeoutMs !== undefined && { loginTimeoutMs }) });
  const holdAuth = () => {
    const answer = login.routes['POST /v1/filler/auth']!;
    const held: Array<() => void> = [];
    http.routes['POST /v1/filler/auth'] = (request) => new Promise<FakeAnswer>((resolve) => held.push(() => resolve(answer(request) as FakeAnswer)));
    return {
      release: (i: number) => held[i]!(),
      count: () => held.length,
      restore: () => (http.routes['POST /v1/filler/auth'] = answer),
    };
  };
  const receipt = { orderHash: ORDER_HASH, attempt: 1 } as never;
  return { clock, login, http, rest, holdAuth, receipt };
}

/** Token held and near expiry, as on a filler whose WebSocket stays `ready` for longer than the token lives. */
async function expiringToken(h: ReturnType<typeof harness<FakeClock>>): Promise<void> {
  expect((await h.rest.validToken()).token).toBe('tok-1');
  h.clock.advance(TOKEN_TTL_MS - TOKEN_MARGIN_MS);
}

describe('BUG-1913 GatewayRest: a hung login neither blocks REST for ever nor overwrites a newer token', () => {
  test('BUG-1913-01: a login that never answers fails after loginTimeoutMs, and the next call logs in afresh', async () => {
    const h = harness();
    await expiringToken(h);
    const auth = h.holdAuth();
    let outcome: unknown = 'pending';
    void h.rest.validToken().then((t) => (outcome = t), (error: unknown) => (outcome = error));
    await settle();
    h.clock.advance(DEFAULT_LOGIN_TIMEOUT_MS - 1);
    await settle();
    expect(outcome).toBe('pending');
    h.clock.advance(1);
    await settle();
    expect(String(outcome)).toMatch(`filler-gateway login: no answer within ${DEFAULT_LOGIN_TIMEOUT_MS} ms`);

    auth.restore();
    expect((await h.rest.validToken()).token).toBe('tok-2');
    expect(h.login.challenges()).toBe(3);
  });

  test('BUG-1913-02: a ticket POST waiting on a hung login fails within TICKET_POST_TIMEOUT_MS and is never sent once the login ends', async () => {
    const h = harness();
    await expiringToken(h);
    const auth = h.holdAuth();
    let failure: unknown;
    void h.rest.postTicket({ action: 'receipt', message: h.receipt }).catch((error: unknown) => (failure = error));
    await settle();
    h.clock.advance(TICKET_POST_TIMEOUT_MS);
    await settle();
    expect(String(failure)).toMatch(`waiting for a token: no answer within ${TICKET_POST_TIMEOUT_MS} ms`);
    auth.release(0);
    await settle();
    expect(h.http.requests.filter((r) => r.url.includes('/tickets/'))).toHaveLength(0);
    expect((await h.rest.validToken()).token).toBe('tok-2');
  });

  test('BUG-1913-03: loginTimeoutMs is configurable per client', async () => {
    const h = harness(1_000);
    h.holdAuth();
    let outcome: unknown = 'pending';
    void h.rest.validToken().catch((error: unknown) => (outcome = error));
    await settle();
    h.clock.advance(1_000);
    await settle();
    expect(String(outcome)).toMatch('no answer within 1000 ms');
  });

  test('BUG-1913-04: an abandoned login that answers late does not replace the token of the login after it', async () => {
    const h = harness();
    await expiringToken(h);
    const auth = h.holdAuth();
    const abandoned = h.rest.validToken();
    await settle();
    h.rest.abandonLogin();
    const fresh = h.rest.validToken();
    await settle();
    expect(auth.count()).toBe(2);

    auth.release(1);
    expect((await fresh).token).toBe('tok-2');
    auth.release(0);
    expect((await abandoned).token).toBe('tok-3');

    expect((await h.rest.validToken()).token).toBe('tok-2');
    expect(h.login.challenges()).toBe(3);
  });

  test('BUG-1913-05: an abandoned login ending first neither stores its token nor ends the sharing of the login after it', async () => {
    const h = harness();
    await expiringToken(h);
    const auth = h.holdAuth();
    const abandoned = h.rest.validToken();
    await settle();
    h.rest.abandonLogin();
    const fresh = h.rest.validToken();
    await settle();

    auth.release(0);
    expect((await abandoned).token).toBe('tok-2');
    const joined = h.rest.validToken();
    await settle();
    expect(auth.count()).toBe(2);
    auth.release(1);
    expect([(await fresh).token, (await joined).token]).toEqual(['tok-3', 'tok-3']);
    expect(h.login.challenges()).toBe(3);
  });
});

test('BUG-1913: an unbounded read can wait longer than a ticket for login', async () => {
  const h = harness();
  h.http.routes['GET /v1/filler/tickets'] = () => ({ status: 200, body: { items: [] } });
  const auth = h.holdAuth();
  const read = expect(h.rest.listTickets()).resolves.toEqual([]);
  await settle();
  h.clock.advance(TICKET_POST_TIMEOUT_MS + 1);
  await settle();
  auth.release(0);
  await read;
});

test('BUG-1913: the second login after a 401 is also bounded for ticket POST', async () => {
  const h = harness();
  await h.rest.validToken();
  const auth = h.holdAuth();
  h.http.routes[`POST /v1/filler/tickets/${ORDER_HASH}/1/receipt`] = () => ({ status: 401, body: {} });
  let failure: unknown;
  void h.rest.postTicket({ action: 'receipt', message: h.receipt }).catch((error: unknown) => (failure = error));
  await settle();
  expect(auth.count()).toBe(1);
  h.clock.advance(TICKET_POST_TIMEOUT_MS);
  await settle();
  expect(String(failure)).toContain('waiting for a token');
  auth.release(0);
  await settle();
  expect(h.http.requests.filter((r) => r.url.includes('/tickets/'))).toHaveLength(1);
});

test('BUG-1913: an unbounded read on the system clock waits for a slow login instead of failing at once', async () => {
  const h = harness(undefined, systemClock);
  h.http.routes['GET /v1/filler/tickets'] = () => ({ status: 200, body: { items: [] } });
  const answer = h.login.routes['POST /v1/filler/auth']!;
  h.http.routes['POST /v1/filler/auth'] = (request) => new Promise<FakeAnswer>((resolve) => setTimeout(() => resolve(answer(request) as FakeAnswer), 100));
  await expect(h.rest.listTickets()).resolves.toEqual([]);
});
