import type { Hex, QuoteReconfirm, QuoteRequest, TicketIssued, TicketOffer } from '@cancore/contracts';
import {
  CANTON_TRANSFER_FACTORIES,
  CantonOperations,
  cantonFingerprint,
  createFiller,
  FillerConfigError,
  FillerStoppedError,
  NotImplementedError,
  type CantonConfig,
  type EscrowVerification,
  type Filler,
  type FillerConfig,
  type FillerQuoteRequest,
  type FillerReconfirm,
  type FillerStatsSnapshot,
  type FillSigner,
  type SelfSettleResult,
} from './index';
import { createFakeWebSocketFactory, createTestTypedDataSigner, FakeEvmRpc, InMemoryFillerStore } from './testing';

const QUOTE_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const fillSigner = (key: Hex): FillSigner => ({
  ...createTestTypedDataSigner(key),
  signTransaction: async () => '0x02',
});

const baseConfig = (): FillerConfig => ({
  gatewayUrl: 'wss://filler-gateway.example/v1',
  fillerId: 'acme-1',
  gatewaySigner: '0x1111111111111111111111111111111111111111',
  ticketSigners: ['0x2222222222222222222222222222222222222222'],
  quoteSigner: createTestTypedDataSigner(QUOTE_KEY),
  fillSigners: { 'eip155:1': fillSigner(FILL_KEY) },
  rpc: { 'eip155:1': [new FakeEvmRpc('a'), new FakeEvmRpc('b')] },
  chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } },
  tickets: { deltaIssueMs: 3_000 },
  store: new InMemoryFillerStore(),
  webSocket: createFakeWebSocketFactory().factory,
  instanceId: 'replica-1',
});

/** A store whose `part` is an empty object: present, but implementing nothing. */
const storeWithout = (part: 'quotes' | 'nonces') => {
  const store = new InMemoryFillerStore();
  return Object.assign(Object.create(Object.getPrototypeOf(store) as object) as InMemoryFillerStore, store, { [part]: {} });
};

const configErrorField = (make: () => unknown): string => {
  try {
    make();
  } catch (error) {
    expect(error).toBeInstanceOf(FillerConfigError);
    return (error as FillerConfigError).field;
  }
  throw new Error('expected FillerConfigError');
};

describe('createFiller: injected dependencies are validated up front', () => {
  test('a complete config builds a filler and opens no connection', () => {
    const ws = createFakeWebSocketFactory();
    const filler = createFiller({ ...baseConfig(), webSocket: ws.factory });
    expect(filler.fillerId).toBe('acme-1');
    expect(filler.instanceId).toBe('replica-1');
    expect(ws.sockets).toHaveLength(0);
  });

  test('without a WebSocket factory: a FillerConfigError naming it, not a ReferenceError', () => {
    const { webSocket: _omitted, ...rest } = baseConfig();
    expect(configErrorField(() => createFiller(rest as FillerConfig))).toBe('webSocket');
  });

  test.each([
    ['store', { store: undefined }],
    ['store.nonces', { store: storeWithout('nonces') }],
    ['store.quotes', { store: storeWithout('quotes') }],
    ['quoteSigner', { quoteSigner: undefined }],
    ['fillSigners', { fillSigners: {} }],
    ['gatewayUrl', { gatewayUrl: 'https://filler-gateway.example/v1' }],
    ['fillerId', { fillerId: 'Acme' }],
    ['gatewaySigner', { gatewaySigner: '0x1234' }],
    ['ticketSigners', { ticketSigners: [] }],
    ['rpc.eip155:1', { rpc: {} }],
    ['chains', { chains: {} }],
    ['tickets', { tickets: undefined }],
    ['tickets.deltaIssueMs', { tickets: { deltaIssueMs: -1 } }],
    ['chains.eip155:1.minGasWei', { chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 1 } } }],
    ['chains.eip155:1.sendGuardSec', { chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, minGasWei: 1n } } }],
    ['chains.eip155:1.router', { chains: { 'eip155:1': { router: '0x12', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } } }],
    ['chains.eip155:1.openConfirmations', { chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } } }],
    ['chains.eip155:1.maxHeadLagBlocks', { chains: { 'eip155:1': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: -1 } } }],
    ['chains.eip155:1', { chains: { 'eip155:56': { router: '0x3333333333333333333333333333333333333333', openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n } }, rpc: { 'eip155:56': [new FakeEvmRpc()] } }],
    ['instanceId', { instanceId: '' }],
  ])('%s is checked', (field, patch) => {
    expect(configErrorField(() => createFiller({ ...baseConfig(), ...patch } as FillerConfig))).toBe(field);
  });

  const withOpenConfirmations = (openConfirmations: unknown): FillerConfig =>
    ({ ...baseConfig(), chains: { 'eip155:1': { ...baseConfig().chains['eip155:1']!, openConfirmations } } }) as FillerConfig;

  test.each(['safe', 'finalized', 0, 12] as const)('CAN-2808: openConfirmations %p is accepted', (openConfirmations) => {
    expect(() => createFiller(withOpenConfirmations(openConfirmations))).not.toThrow();
  });

  test.each(['latest', 'pending', 'Safe', -1, 1.5, '3'])('CAN-2808: openConfirmations %p is refused', (openConfirmations) => {
    expect(configErrorField(() => createFiller(withOpenConfirmations(openConfirmations)))).toBe('chains.eip155:1.openConfirmations');
  });

  test('a fill-signer key that is not an eip155 chain id is refused', () => {
    const config = { ...baseConfig(), fillSigners: { 'canton:mainnet': fillSigner(FILL_KEY) } } as unknown as FillerConfig;
    expect(configErrorField(() => createFiller(config))).toBe('fillSigners.canton:mainnet');
  });

  test('a fill signer without signTransaction is refused', () => {
    const config = { ...baseConfig(), fillSigners: { 'eip155:1': createTestTypedDataSigner(FILL_KEY) } } as unknown as FillerConfig;
    expect(configErrorField(() => createFiller(config))).toBe('fillSigners.eip155:1');
  });

  test('the quote key and a fill key must be different keys (N-6)', () => {
    const config = { ...baseConfig(), fillSigners: { 'eip155:1': fillSigner(QUOTE_KEY) } };
    expect(configErrorField(() => createFiller(config))).toBe('fillSigners.eip155:1');
  });

  test('instanceId defaults to a fresh UUID per filler', () => {
    const { instanceId: _omitted, ...rest } = baseConfig();
    const a = createFiller(rest);
    const b = createFiller(rest);
    expect(a.instanceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.instanceId).not.toBe(b.instanceId);
  });
});

describe('the skeleton of sdk.md §3.6', () => {
  const withHooks = (): Filler => {
    const filler = createFiller(baseConfig());
    filler.onQuoteRequest(async () => null);
    filler.onReconfirm(async () => true);
    filler.onTicketOffer(async () => 'decline');
    return filler;
  };

  test('start() requires every hook first', async () => {
    const filler = createFiller(baseConfig());
    await expect(filler.start()).rejects.toMatchObject({ name: 'FillerConfigError', field: 'onQuoteRequest' });
    filler.onQuoteRequest(async () => null);
    await expect(filler.start()).rejects.toMatchObject({ field: 'onReconfirm' });
    filler.onReconfirm(async () => true);
    await expect(filler.start()).rejects.toMatchObject({ field: 'onTicketOffer' });
  });

  test('a hook that is not a function is refused at registration', () => {
    expect(configErrorField(() => createFiller(baseConfig()).onTicketOffer('accept' as never))).toBe('onTicketOffer');
  });

  test('selfSettle() of an order with no confirmed fill sends nothing: SettleError no-fill', async () => {
    await expect(withHooks().selfSettle(`0x${'ab'.repeat(32)}`)).rejects.toMatchObject({ name: 'SettleError', reason: 'no-fill' });
  });

  test.each([
    ['stats', 'CAN-1940', (f: Filler) => f.stats()],
  ])('%s() names the task that implements it (%s)', async (method, task, call) => {
    const error = await call(withHooks()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(NotImplementedError);
    expect(error).toMatchObject({ method, task });
  });

  test('verifyEscrow() refuses a ticket whose offer the store does not hold, and a malformed one', async () => {
    const filler = withHooks();
    const issued = { type: 'ticket.issued', form: 'evm', orderHash: `0x${'ab'.repeat(32)}`, attempt: 0 } as unknown as TicketIssued;
    await expect(filler.verifyEscrow(issued)).resolves.toEqual({ ok: false, reason: 'OTHER', detail: 'no ticket.offer stored for this attempt', checks: [] });
    await expect(filler.verifyEscrow({} as TicketIssued)).resolves.toMatchObject({ ok: false, reason: 'OTHER', detail: 'malformed ticket.issued' });
  });

  test('start() without any fetch is a config error, not a ReferenceError', async () => {
    const original = (globalThis as { fetch?: unknown }).fetch;
    (globalThis as { fetch?: unknown }).fetch = undefined;
    try {
      await expect(withHooks().start()).rejects.toMatchObject({ name: 'FillerConfigError', field: 'fetch' });
    } finally {
      (globalThis as { fetch?: unknown }).fetch = original;
    }
  });

  test("CAN-2808: start() refuses a finality tag the chain's RPC does not serve", async () => {
    const rpc = new FakeEvmRpc('a').on('eth_chainId', '0x1').fail('eth_getBlockByNumber', new Error('invalid block tag: finalized'));
    const config: FillerConfig = { ...baseConfig(), rpc: { 'eip155:1': [rpc] }, chains: { 'eip155:1': { ...baseConfig().chains['eip155:1']!, openConfirmations: 'finalized' } } };
    const filler = createFiller(config);
    filler.onQuoteRequest(async () => null);
    filler.onReconfirm(async () => true);
    filler.onTicketOffer(async () => 'decline');
    await expect(filler.start()).rejects.toMatchObject({ name: 'FillerConfigError', field: 'chains.eip155:1.openConfirmations' });
    expect(rpc.calls.filter((c) => c.method === 'eth_getBlockByNumber').map((c) => c.params?.[0])).toContain('finalized');
  });

  test('a malformed transport option is refused up front', () => {
    expect(configErrorField(() => createFiller({ ...baseConfig(), transport: { heartbeatMisses: 0 } }))).toBe('transport.heartbeatMisses');
    expect(configErrorField(() => createFiller({ ...baseConfig(), transport: { reconnect: { maxDelayMs: -1 } } }))).toBe('transport.reconnect.maxDelayMs');
  });

  describe('canton: the party, its key and the Canton destination policy (CAN-1867)', () => {
    const KEY = `0x${'11'.repeat(32)}` as Hex;
    const PARTY = `acme-1::${cantonFingerprint(KEY)}`;
    const canton = (over: Partial<CantonConfig> = {}): CantonConfig => ({
      party: PARTY,
      partySigner: { publicKey: KEY, signHash: async () => `0x${'00'.repeat(64)}` as Hex },
      participantUid: 'PAR::cancore::1220aa',
      destination: { minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 20 },
      ...over,
    });

    test('a party of the key builds a filler with one Canton operations client', () => {
      const filler = createFiller({ ...baseConfig(), canton: canton() });
      expect(filler.canton).toBeInstanceOf(CantonOperations);
      expect(filler.canton?.publicKey).toBe(KEY);
      expect(createFiller(baseConfig()).canton).toBeUndefined();
    });

    test('BUG-1915 direct Canton operations stop with the filler even without delivery hooks', async () => {
      const fetch = jest.fn();
      const filler = createFiller({ ...baseConfig(), canton: canton(), fetch });
      await filler.stop();
      await expect(filler.canton!.allocateParty()).rejects.toBeInstanceOf(FillerStoppedError);
      expect(fetch).not.toHaveBeenCalled();
    });

    test('canton.registries replaces the published pins for a network with its own registrar (CAN-1863)', () => {
      const stand = { [`stand-registrar::1220${'5'.repeat(64)}`]: Object.values(CANTON_TRANSFER_FACTORIES)[0]! };
      expect(createFiller({ ...baseConfig(), canton: canton({ registries: stand }) }).canton?.registries).toBe(stand);
      expect(createFiller({ ...baseConfig(), canton: canton() }).canton?.registries).toBe(CANTON_TRANSFER_FACTORIES);
    });

    test.each([
      ['a party of another key', { party: `acme-1::${cantonFingerprint(`0x${'22'.repeat(32)}`)}` }, 'canton.party'],
      ['a key that is not 32 bytes', { partySigner: { publicKey: '0x11' as Hex, signHash: async () => '0x' as Hex } }, 'canton.partySigner.publicKey'],
      ['a signer without signHash', { partySigner: { publicKey: KEY } as never }, 'canton.partySigner'],
      ['no participant uid', { participantUid: 'cancore' }, 'canton.participantUid'],
      ['no destination policy', { destination: undefined as never }, 'canton.destination'],
      ['a negative sendGuard', { destination: { minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: -1 } }, 'canton.destination.sendGuardSec'],
      ['registries that are a list (CAN-1863)', { registries: [] as never }, 'canton.registries'],
      ['a registry under a non-party (CAN-1863)', { registries: { registrar: [] } as never }, 'canton.registries[registrar]'],
    ])('%s is refused', (_name, over, field) => {
      expect(configErrorField(() => createFiller({ ...baseConfig(), canton: canton(over as Partial<CantonConfig>) }))).toBe(field);
    });
  });

  test('stop() is safe before start()', async () => {
    await expect(withHooks().stop()).resolves.toBeUndefined();
  });

  // Compile-time: the public signatures are the ones sdk.md §3.6 documents.
  // `npm run typecheck` fails if any of them drifts.
  test('types', () => {
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
    const assert = <T extends true>(): T => true as T;
    assert<Equal<Parameters<Filler['onQuoteRequest']>[0], (request: FillerQuoteRequest) => Promise<{ amountOut: bigint | string; validUntil: bigint | string } | null>>>();
    assert<Equal<Parameters<Filler['onReconfirm']>[0], (reconfirm: FillerReconfirm) => Promise<boolean | { decline: 'PRICE_MOVED'; midE18: bigint; shiftBps: number }>>>();
    assert<Equal<Omit<FillerQuoteRequest, 'payout' | 'fee' | 'shownToUser'>, QuoteRequest>>();
    assert<Equal<FillerQuoteRequest['shownToUser'], true>>();
    assert<Equal<Omit<FillerReconfirm, 'payout' | 'fee'>, QuoteReconfirm>>();
    assert<Equal<Parameters<Filler['onTicketOffer']>[0], (offer: TicketOffer) => Promise<'accept' | 'decline' | { decline: 'NO_INVENTORY' | 'RISK_LIMIT' | 'PAUSED' | 'OTHER'; detail?: string } | ({ decline: 'PRICE_MOVED'; detail?: string } & { midE18?: bigint; shiftBps?: number })>>>();
    assert<Equal<ReturnType<Filler['start']>, Promise<void>>>();
    assert<Equal<ReturnType<Filler['selfSettle']>, Promise<SelfSettleResult>>>();
    assert<Equal<SelfSettleResult, { txHash: Hex }>>();
    assert<Equal<ReturnType<Filler['verifyEscrow']>, Promise<EscrowVerification>>>();
    assert<Equal<keyof FillerStatsSnapshot, 'won' | 'delivered' | 'noShow' | 'reliability' | 'capacityUsd' | 'inFlightUsd'>>();
    expect(true).toBe(true);
  });
});
