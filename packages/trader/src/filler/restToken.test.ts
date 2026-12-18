import type { Hex } from '@cancore/contracts';
import { DEFAULT_LOGIN_TIMEOUT_MS } from './protocol/session';
import { TOKEN_MARGIN_MS } from './protocol/rest';
import { createFiller, type Filler, type FillSigner } from './index';
import { createFakeFetch, createFakeGatewayLogin, createFakeWebSocketFactory, createTestGatewaySigner, createTestTypedDataSigner, FakeClock, FakeEvmRpc, InMemoryFillerStore } from './testing';

const GATEWAY_KEY: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const QUOTE_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FILLER = 'acme-1';
const TOKEN_TTL_MS = 600_000;

function harness(transport?: { loginTimeoutMs: number }) {
  const clock = new FakeClock();
  const gateway = createTestGatewaySigner(GATEWAY_KEY, clock);
  const login = createFakeGatewayLogin(gateway, { fillerId: FILLER, clock, tokenTtlMs: TOKEN_TTL_MS });
  const http = createFakeFetch(login.routes);
  const fillSigner: FillSigner = { ...createTestTypedDataSigner(FILL_KEY), signTransaction: async () => '0x02' };
  const filler: Filler = createFiller({
    gatewayUrl: 'wss://filler-gateway.example/v1',
    fillerId: FILLER,
    gatewaySigner: gateway.address,
    ticketSigners: ['0x2222222222222222222222222222222222222222'],
    quoteSigner: createTestTypedDataSigner(QUOTE_KEY),
    fillSigners: { 'eip155:1': fillSigner },
    rpc: { 'eip155:1': [new FakeEvmRpc('a')] },
    chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } },
    tickets: { deltaIssueMs: 3_000 },
    store: new InMemoryFillerStore(clock),
    webSocket: createFakeWebSocketFactory().factory,
    fetch: http.fetch,
    clock,
    instanceId: 'replica-1',
    ...(transport && { transport }),
  });
  return { clock, login, http, filler };
}

describe('BUG-1602 restToken(): a REST bearer that never goes stale while nothing else calls REST', () => {
  test('BUG-1602-01: the held token is handed out again while it has more than the margin left', async () => {
    const h = harness();
    expect(await h.filler.restToken()).toBe('tok-1');
    h.clock.advance(TOKEN_TTL_MS - TOKEN_MARGIN_MS - 1);
    expect(await h.filler.restToken()).toBe('tok-1');
    expect(h.login.challenges()).toBe(1);
  });

  test('BUG-1602-02: once the held token is within the margin of its expiry, the next call logs in and returns a fresh one', async () => {
    const h = harness();
    expect(await h.filler.restToken()).toBe('tok-1');
    h.clock.advance(TOKEN_TTL_MS - TOKEN_MARGIN_MS);
    expect(await h.filler.restToken()).toBe('tok-2');
    expect(h.login.issued()).toEqual(['tok-1', 'tok-2']);
  });

  test('BUG-1602-03: concurrent callers share one login', async () => {
    const h = harness();
    const tokens = await Promise.all([h.filler.restToken(), h.filler.restToken(), h.filler.restToken()]);
    expect(tokens).toEqual(['tok-1', 'tok-1', 'tok-1']);
    expect(h.login.challenges()).toBe(1);
  });
});

describe('BUG-1650 restToken(rejected): a bearer filler-gateway answered 401 to is replaced before its expiry', () => {
  test('BUG-1650-01: the rejected held token is forgotten and the call logs in again', async () => {
    const h = harness();
    expect(await h.filler.restToken()).toBe('tok-1');
    expect(await h.filler.restToken('tok-1')).toBe('tok-2');
    expect(await h.filler.restToken()).toBe('tok-2');
    expect(h.login.issued()).toEqual(['tok-1', 'tok-2']);
  });

  test('BUG-1650-02: a rejection of an already replaced token keeps the fresh one', async () => {
    const h = harness();
    await h.filler.restToken();
    await h.filler.restToken('tok-1');
    expect(await h.filler.restToken('tok-1')).toBe('tok-2');
    expect(h.login.challenges()).toBe(2);
  });

  test('BUG-1650-03: concurrent callers rejecting the same token share one new login', async () => {
    const h = harness();
    await h.filler.restToken();
    const tokens = await Promise.all([h.filler.restToken('tok-1'), h.filler.restToken('tok-1')]);
    expect(tokens).toEqual(['tok-2', 'tok-2']);
    expect(h.login.challenges()).toBe(2);
  });
});

describe('BUG-1913 createFiller: transport.loginTimeoutMs bounds the REST login', () => {
  test.each([[1_000], [undefined]])('BUG-1913-06: restToken() over a challenge that never answers fails after loginTimeoutMs %p', async (loginTimeoutMs) => {
    const h = harness(loginTimeoutMs === undefined ? undefined : { loginTimeoutMs });
    const boundMs = loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    h.http.routes['GET /v1/filler/auth/challenge'] = () => new Promise(() => undefined);
    let outcome: unknown = 'pending';
    void h.filler.restToken().catch((error: unknown) => (outcome = error));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    h.clock.advance(boundMs - 1);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(outcome).toBe('pending');
    h.clock.advance(1);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(String(outcome)).toMatch(`filler-gateway login: no answer within ${boundMs} ms`);
  });
});
