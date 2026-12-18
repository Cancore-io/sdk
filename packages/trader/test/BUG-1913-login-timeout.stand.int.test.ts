/**
 * BUG-1913 against the real filler-gateway of the intent stand: a REST login that hangs fails after `loginTimeoutMs`
 * and the next call logs in afresh, a ticket POST waiting on it is freed within `TICKET_POST_TIMEOUT_MS`, and an
 * abandoned login answering late never replaces the token of the login after it. The hang is made on the filler's
 * side, by holding the real gateway's answer; every token is issued by the gateway and used on a real route.
 *
 *   INTENT_STAND_ENV=<stand env> npx jest --selectProjects int --runInBand -- packages/trader/test/BUG-1913-login-timeout.stand.int.test.ts
 */
import type { Hex } from '@cancore/contracts';
import { createSealer } from '../src/filler/protocol/envelope';
import { GatewayRest, TICKET_POST_TIMEOUT_MS } from '../src/filler/protocol/rest';
import { systemClock, type HttpFetch } from '../src/filler/runtime';
import { createRecordingLogger, createTestTypedDataSigner } from '../src/filler/testing';
import { env } from './stand/canton-ledger';
import { GATEWAY_KEYS, standSuite } from './stand/filler-gateway';

/** Well apart from TICKET_POST_TIMEOUT_MS, so a ticket POST freed by its own bound is told from one freed by the login's. */
const LOGIN_TIMEOUT_MS = 10_000;

/** The real fetch, except that answers of `path` are held while `hold` says so, until `release()`. */
function holdingFetch(path: string) {
  const held: Array<() => void> = [];
  const state = { hold: true, requests: [] as string[] };
  const fetchThrough: HttpFetch = async (url, request) => {
    state.requests.push(`${request.method} ${new URL(url).pathname}`);
    const answer = await fetch(url, request as RequestInit);
    if (!state.hold || new URL(url).pathname !== path) return answer;
    await new Promise<void>((resolve) => held.push(resolve));
    return answer;
  };
  return { fetch: fetchThrough, state, held, release: (i: number) => held[i]!() };
}

function restWith(fetchThrough: HttpFetch): GatewayRest {
  const messageSigner = createTestTypedDataSigner(env('STAND_FILLER_MESSAGE_KEY') as Hex);
  let id = 0;
  return new GatewayRest({
    gatewayUrl: env('FILLER_GATEWAY_WS_URL'),
    fillerId: env('STAND_FILLER_ID'),
    gatewaySigner: env('FILLER_GATEWAY_SIGNER') as Hex,
    quoteSigner: messageSigner,
    seal: createSealer({ fillerId: env('STAND_FILLER_ID'), messageSigner, clock: systemClock }),
    fetch: fetchThrough,
    clock: systemClock,
    logger: createRecordingLogger(),
    nextId: () => `bug-1913-${Date.now()}-${id++}`,
    loginTimeoutMs: LOGIN_TIMEOUT_MS,
  });
}

const until = async (what: string, done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

standSuite('BUG-1913: a hung REST login against the real filler-gateway', GATEWAY_KEYS, () => {
  test('TC-SDK-1913-STAND-01 (BUG-1913): a challenge that never answers fails the login after loginTimeoutMs; the next call logs in and reads routes.state', async () => {
    const http = holdingFetch('/v1/filler/auth/challenge');
    const rest = restWith(http.fetch);
    const started = Date.now();
    await expect(rest.validToken()).rejects.toThrow(`filler-gateway login: no answer within ${LOGIN_TIMEOUT_MS} ms`);
    expect(Date.now() - started).toBeLessThan(LOGIN_TIMEOUT_MS + 1_000);

    http.state.hold = false;
    const routes = await rest.getRoutes();
    expect(routes.frame.type).toBe('routes.state');
    expect(http.state.requests.filter((r) => r === 'GET /v1/filler/auth/challenge')).toHaveLength(2);
  }, 60_000);

  test('TC-SDK-1913-STAND-02 (BUG-1913): a ticket POST waiting on a hung login fails within TICKET_POST_TIMEOUT_MS and is not sent once the login ends', async () => {
    const http = holdingFetch('/v1/filler/auth');
    const rest = restWith(http.fetch);
    const orderHash = `0x${'19'.repeat(32)}` as Hex;
    const started = Date.now();
    const failure = await rest.postTicket({ action: 'receipt', message: { orderHash, attempt: 1 } as never }).catch((e: unknown) => e);
    expect(String(failure)).toMatch(`waiting for a token: no answer within ${TICKET_POST_TIMEOUT_MS} ms`);
    expect(Date.now() - started).toBeLessThan(TICKET_POST_TIMEOUT_MS + 1_000);
    expect(http.state.requests.some((r) => r.includes('/v1/filler/tickets/'))).toBe(false);
    http.release(0);
    expect((await rest.validToken()).token.length).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(http.state.requests.some((r) => r.includes('/v1/filler/tickets/'))).toBe(false);
  }, 60_000);

  test('TC-SDK-1913-STAND-03 (BUG-1913): an abandoned login whose token arrives late does not replace the token of the login after it', async () => {
    const http = holdingFetch('/v1/filler/auth');
    const rest = restWith(http.fetch);
    const abandoned = rest.validToken();
    await until('the first POST /v1/filler/auth', () => http.held.length === 1);
    rest.abandonLogin();
    const fresh = rest.validToken();
    await until('the second POST /v1/filler/auth', () => http.held.length === 2);

    http.release(1);
    const second = await fresh;
    http.release(0);
    const first = await abandoned;
    // Tokens are compared, never printed: a failure message would carry a live bearer.
    expect(first.token === second.token).toBe(false);

    expect((await rest.validToken()).token === second.token).toBe(true);
    http.state.hold = false;
    expect((await rest.getRoutes()).frame.type).toBe('routes.state');
  }, 60_000);
});
