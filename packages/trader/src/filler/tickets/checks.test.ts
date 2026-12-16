import {
  FILL_TICKET_DOMAIN, FILL_TICKET_TYPES, fillerIdHash, repayToFromEvm, type Hex, type OrderJson, type TicketIntentMessage, type TicketIssuedEvm, type TicketOffer,
} from '@cancore/contracts';
import { FillerChains, hashOrder, type ChainConfig, type OpenDepth } from '../chain';
import type { FillSigner } from '../signer';
import { createRecordingEventSink, createRecordingLogger, createTestTypedDataSigner, FakeChain, FakeClock } from '../testing';
import { TicketVerifier, type TicketCheckInput } from './checks';

const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TICKET_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const STRANGER_KEY: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const SRC_ROUTER: Hex = '0x5656565656565656565656565656565656565656';
const DST_ROUTER: Hex = '0x1111111111111111111111111111111111111111';
const TOKEN: Hex = '0x00000000000000000000000000000000000000aa';

const fill: FillSigner = { ...createTestTypedDataSigner(FILL_KEY), signTransaction: async () => '0x02' };
const ticketSigner = createTestTypedDataSigner(TICKET_KEY);
const stranger = createTestTypedDataSigner(STRANGER_KEY);
const POLICY = { maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n };

interface Shape {
  order?: Partial<OrderJson>;
  validFrom?: bigint;
  validUntil?: bigint;
  amountOut?: string;
  /** Applied to the ticket after the offer is built (to break V-T2). */
  ticket?: Record<string, unknown>;
  signer?: typeof ticketSigner;
  refundAfter?: bigint;
  /** The source chain's `openConfirmations`; default 3. */
  openConfirmations?: OpenDepth;
  /** Whether the source chain (configured with its router) has a fill key; default true. */
  sourceFillKey?: boolean;
}

async function setup(shape: Shape = {}) {
  const clock = new FakeClock();
  const nowS = BigInt(Math.floor(clock.now() / 1000));
  const src = new FakeChain(56n, 'bsc');
  const dst = new FakeChain(1n, 'eth');
  const order: OrderJson = {
    user: '0x2222222222222222222222222222222222222222',
    originChainId: '56',
    inputToken: '0x0000000000000000000000000000000000000056',
    inputAmount: '105',
    destination: `0x${'00'.repeat(31)}01`,
    outputAsset: `0x${'00'.repeat(12)}${TOKEN.slice(2)}`,
    minReceived: '99',
    recipient: `0x${'00'.repeat(12)}${'0b'.repeat(20)}`,
    createdAt: String(nowS - 60n),
    fillDeadline: String(nowS + 600n),
    feeBps: '500',
    fillerId: fillerIdHash('acme-1'),
    ...shape.order,
  };
  const orderHash = hashOrder({ ...order, ...{} }, { chainId: 56n, router: SRC_ROUTER });
  const validFrom = shape.validFrom ?? nowS;
  const validUntil = shape.validUntil ?? nowS + 300n;

  src.router(SRC_ROUTER).openIntent(orderHash, { refundAfter: shape.refundAfter ?? BigInt(order.fillDeadline) + 3_600n, openedAt: nowS - 50n, atBlock: 90n });
  const dstRouter = dst.router(DST_ROUTER);
  dstRouter.ticketSigners.add(ticketSigner.address);
  dst.token(TOKEN).setBalance(fill.address, 1_000n).approve(fill.address, DST_ROUTER, 1_000n);
  dst.nativeBalances.set(fill.address.toLowerCase(), 10n ** 16n);

  const offer: TicketOffer = {
    type: 'ticket.offer',
    id: 'g-1',
    fillerId: 'acme-1',
    sentAt: clock.now(),
    sig: '0x',
    orderHash,
    attempt: 0,
    order,
    amountOut: shape.amountOut ?? '99',
    validFrom: String(validFrom),
    validUntil: String(validUntil),
    acceptBy: clock.now() + 5_000,
  };
  const ticket = { orderHash, fillerId: fillerIdHash('acme-1'), deliveryKey: fill.address.toLowerCase(), repayTo: repayToFromEvm(fill.address), attempt: 0, validFrom: String(validFrom), validUntil: String(validUntil), ...shape.ticket };
  const ticketSig = await (shape.signer ?? ticketSigner).signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: ticket });
  const issued = { type: 'ticket.issued', form: 'evm', fillerId: 'acme-1', sentAt: clock.now(), sig: '0x', orderHash, attempt: 0, ticket, ticketSig } as unknown as TicketIssuedEvm;

  const config = (chain: Hex, openConfirmations: OpenDepth): ChainConfig => ({ router: chain, openConfirmations, ...POLICY });
  const logger = createRecordingLogger();
  const events = createRecordingEventSink();
  const chains = new FillerChains({ 'eip155:56': [src], 'eip155:1': [dst] }, { 'eip155:56': config(SRC_ROUTER, shape.openConfirmations ?? 3), 'eip155:1': config(DST_ROUTER, 3) }, logger);
  const verifier = new TicketVerifier({ chains, fillSigners: { ...(shape.sourceFillKey === false ? {} : { 'eip155:56': fill }), 'eip155:1': fill }, fillerId: 'acme-1', ticketSigners: [ticketSigner.address], deltaIssueMs: 3_000, clock, events, logger });
  const input: TicketCheckInput = { offer, issued, issuedAtMs: clock.now() };
  return { clock, src, dst, dstRouter, offer, issued, input, verifier, events, orderHash, nowS };
}

/** The consent this filler signed for the setup's offer (the signatures are placeholders: the checks compare fields). */
const intentOf = (h: Awaited<ReturnType<typeof setup>>): TicketIntentMessage => ({
  type: 'ticket.intent', id: 'i', fillerId: 'acme-1', sentAt: h.clock.now(), msgSig: '0x', orderHash: h.orderHash, attempt: 0,
  validFrom: h.offer.validFrom, validUntil: h.offer.validUntil, deliveryKey: fill.address.toLowerCase() as Hex, repayTo: repayToFromEvm(fill.address), sig: '0x',
});

const INPUT_TOKEN = '0x0000000000000000000000000000000000000056';

const ORDER_OF_CHECKS = ['form', 'V-T4', 'V-T2', 'V-T3', 'V-E1', 'V-E2', 'V-E3', 'V-T1', 'V-E4', 'V-E5'];

describe('all checks pass: { ok: true }, every check reported to the EventSink', () => {
  test('happy path', async () => {
    const h = await setup();
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: true });
    expect(result.checks.map((c) => c.check)).toEqual(ORDER_OF_CHECKS);
    expect(result.checks.every((c) => c.status === 'passed')).toBe(true);
    const stages = h.events.events.filter((e) => e.type === 'stage' && e.stage === 'ticket.checked');
    expect(stages).toHaveLength(ORDER_OF_CHECKS.length);
    expect(stages[0]).toMatchObject({ orderHash: h.orderHash, attempt: 0, detail: { check: 'form', status: 'passed' } });
    expect(stages.find((e) => e.type === 'stage' && e.detail?.check === 'V-E4')).toMatchObject({ detail: { status: 'passed' } });
  });

  test("only the pinned routers, the output token and the input token's blocklist are read, with the node RPC", async () => {
    const h = await setup();
    await h.verifier.verify(h.input);
    const targets = (chain: FakeChain) => new Set(chain.calls.filter((c) => c.method === 'eth_call').map((c) => (c.params![0] as { to: string }).to));
    expect(targets(h.src)).toEqual(new Set([SRC_ROUTER, INPUT_TOKEN]));
    expect(targets(h.dst)).toEqual(new Set([DST_ROUTER, TOKEN]));
  });

  test('the escrow is read at the deepest block with openConfirmations confirmations', async () => {
    const h = await setup();
    await h.verifier.verify(h.input);
    const escrowReads = h.src.calls.filter((c) => c.method === 'eth_call' && (c.params![0] as { to: string }).to === SRC_ROUTER);
    expect(escrowReads.map((c) => h.src.numberOfHash((c.params![1] as { blockHash: string }).blockHash))).toEqual([98n]);
  });
});

describe('each check refuses with its own code, and nothing after it runs', () => {
  type Case = [name: string, shape: Shape, mutate: ((h: Awaited<ReturnType<typeof setup>>) => void) | undefined, check: string, reason: string];
  const cases: Case[] = [
    ['V-T4: ticket.issued after acceptBy + δ_issue', {}, (h) => void (h.input.issuedAtMs = h.offer.acceptBy + 3_001), 'V-T4', 'TICKET_ISSUED_LATE'],
    ['V-T2: the ticket names another filler', { ticket: { fillerId: fillerIdHash('stranger') } }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2 (T-15): the ticket names another delivery key', { ticket: { deliveryKey: stranger.address.toLowerCase() } }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2 (T-15): the ticket pays another repayTo', { ticket: { repayTo: repayToFromEvm(stranger.address) } }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2: another attempt in the ticket', { ticket: { attempt: 1 } }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2: another validUntil than the offer', { ticket: { validUntil: '1790000301' } }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2: another validFrom than the signed intent', {}, (h) => void (h.input.intent = { ...intentOf(h), validFrom: '1' }), 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2 (T-15): the ticket repeats the offer but not the repayTo of the signed intent', {}, (h) => void (h.input.intent = { ...intentOf(h), repayTo: repayToFromEvm(stranger.address) }), 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2: the frame names another order than the offer', {}, (h) => void ((h.issued as { orderHash: Hex }).orderHash = `0x${'cd'.repeat(32)}`), 'V-T2', 'TICKET_MISMATCH'],
    ['V-T2: offer.amountOut below order.minReceived (fill would revert BelowMinReceived)', { amountOut: '98' }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['V-T3: validUntil equals fillDeadline', {}, undefined, 'V-T3', 'TICKET_BEYOND_DEADLINE'],
    ['V-T3: validUntil − validFrom below MIN_TICKET_TTL', {}, undefined, 'V-T3', 'TICKET_TTL_TOO_SHORT'],
    ['V-T3: less than sendGuard left', {}, (h) => h.clock.advance(271_000), 'V-T3', 'TICKET_TTL_TOO_SHORT'],
    ['V-E1: the offered order is not the one hashed', {}, (h) => void (h.offer.order = { ...h.offer.order, minReceived: '98' }), 'V-E1', 'ESCROW_MISMATCH'],
    ['V-E2: no escrow on the source router', {}, (h) => h.src.router(SRC_ROUTER).intents.clear(), 'V-E2', 'ESCROW_NOT_OPEN'],
    ['V-E2: the escrow is already settled', {}, (h) => void (h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.status = 2), 'V-E2', 'ESCROW_NOT_OPEN'],
    ['V-E2: opened with openConfirmations − 1 confirmations', {}, (h) => void (h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.atBlock = 99n), 'V-E2', 'ESCROW_NOT_OPEN'],
    ['V-E2: the source RPC is down (N-12)', {}, (h) => void (h.src.down = true), 'V-E2', 'ESCROW_NOT_OPEN'],
    ['V-E2 (BUG-1609): validFrom one second before the escrow openedAt (settle reverts FilledBeforeOpen)', {}, (h) => void (h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.openedAt = BigInt(h.offer.validFrom) + 1n), 'V-E2', 'ESCROW_MISMATCH'],
    ['V-E3: refundAfter − fillDeadline one second short', { refundAfter: undefined }, (h) => void (h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.refundAfter = BigInt(h.offer.order.fillDeadline) + 2_699n), 'V-E3', 'PROOF_WINDOW_TOO_SHORT'],
    ['V-T1: signed by a key that is not a ticket signer', { signer: stranger }, undefined, 'V-T1', 'TICKET_SIGNER_UNKNOWN'],
    ['V-T1: pinned, but not registered on the destination router', {}, (h) => h.dstRouter.ticketSigners.clear(), 'V-T1', 'TICKET_SIGNER_UNKNOWN'],
    ['V-T1: a malformed ticketSig', {}, (h) => void ((h.issued as { ticketSig: Hex }).ticketSig = `0x${'00'.repeat(65)}`), 'V-T1', 'TICKET_SIGNER_UNKNOWN'],
    ['V-T1: the destination RPC is down (N-12)', {}, (h) => void (h.dst.down = true), 'V-T1', 'TICKET_SIGNER_UNKNOWN'],
    ['V-E5: the order is already filled on the destination', {}, (h) => void h.dstRouter.filled.set(h.orderHash, 50n), 'V-E5', 'OTHER'],
    ['V-E5: balance below amountOut', { amountOut: '1001' }, (h) => h.dst.token(TOKEN).approve(fill.address, DST_ROUTER, 10_000n), 'V-E5', 'NO_INVENTORY'],
    ['V-E5: allowance below amountOut', {}, (h) => h.dst.token(TOKEN).approve(fill.address, DST_ROUTER, 98n), 'V-E5', 'NO_INVENTORY'],
    ['V-E5: no gas at the delivery address', {}, (h) => void h.dst.nativeBalances.set(fill.address.toLowerCase(), 10n ** 15n - 1n), 'V-E5', 'NO_INVENTORY'],
    ['form: a Canton-form ticket without canton configured (CAN-1867)', {}, (h) => void ((h.input as { issued: unknown }).issued = { ...h.issued, form: 'canton' }), 'form', 'OTHER'],
    ['form: a Canton source on a node without a Canton party (CAN-1863)', {}, (h) => void (h.offer.order = { ...h.offer.order, originChainId: '9223372036854775809' }), 'form', 'OTHER'],
    ['V-T2 (BUG-1902): the EVM source has its router but no fill key, so settle could never be sent there', { sourceFillKey: false }, undefined, 'V-T2', 'TICKET_MISMATCH'],
    ['form: a destination with no router configured', {}, (h) => void (h.offer.order = { ...h.offer.order, destination: `0x${'00'.repeat(31)}89` }), 'form', 'OTHER'],
  ];

  test.each(cases)('%s', async (name, shape, mutate, check, reason) => {
    const h = await setup(shape);
    const nowS = h.nowS;
    if (name.startsWith('V-T3: validUntil equals fillDeadline')) {
      const g = await setup({ validUntil: nowS + 600n });
      return expectRefusal(g, check, reason);
    }
    if (name.startsWith('V-T3: validUntil − validFrom below')) {
      const g = await setup({ validFrom: nowS, validUntil: nowS + 59n });
      return expectRefusal(g, check, reason);
    }
    mutate?.(h);
    return expectRefusal(h, check, reason);
  });

  async function expectRefusal(h: Awaited<ReturnType<typeof setup>>, check: string, reason: string) {
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason });
    const last = result.checks.at(-1)!;
    expect(last).toMatchObject({ check, status: 'failed', reason });
    expect(result.checks.map((c) => c.check)).toEqual(ORDER_OF_CHECKS.slice(0, ORDER_OF_CHECKS.indexOf(check) + 1));
    expect(h.events.events.filter((e) => e.type === 'stage' && e.stage === 'ticket.checked')).toHaveLength(result.checks.length);
  }
});

describe('boundaries pass', () => {
  test('ticket.issued exactly at acceptBy + δ_issue', async () => {
    const h = await setup();
    h.input.issuedAtMs = h.offer.acceptBy + 3_000;
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
  });

  test('validUntil − validFrom exactly MIN_TICKET_TTL; validUntil one second before fillDeadline', async () => {
    const a = await setup({ validUntil: BigInt(Math.floor(1_790_000_000)) + 60n });
    await expect(a.verifier.verify(a.input)).resolves.toMatchObject({ ok: true });
    const b = await setup({ validUntil: BigInt(1_790_000_000) + 599n });
    await expect(b.verifier.verify(b.input)).resolves.toMatchObject({ ok: true });
  });

  test('exactly sendGuard left', async () => {
    const h = await setup();
    h.clock.advance(270_000);
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
  });

  test('refundAfter − fillDeadline exactly the required window; the escrow exactly openConfirmations deep', async () => {
    const h = await setup();
    const intent = h.src.router(SRC_ROUTER).intents.get(h.orderHash)!;
    intent.refundAfter = BigInt(h.offer.order.fillDeadline) + 2_700n;
    // Head 100: block 98 has exactly 3 confirmations (98, 99, 100).
    intent.atBlock = 98n;
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
  });

  test('BUG-1609: validFrom exactly the escrow openedAt, as the backend floors it', async () => {
    const h = await setup();
    h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.openedAt = BigInt(h.offer.validFrom);
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
  });

  test('balance, allowance and gas exactly enough', async () => {
    const h = await setup({ amountOut: '1000' });
    h.dst.nativeBalances.set(fill.address.toLowerCase(), 10n ** 15n);
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
  });
});

describe('CAN-2808: openConfirmations as a finality tag reads V-E2 at that tag', () => {
  const escrowReadBlocks = (h: Awaited<ReturnType<typeof setup>>) =>
    h.src.calls
      .filter((c) => c.method === 'eth_call' && (c.params![0] as { to: string }).to === SRC_ROUTER)
      .map((c) => h.src.numberOfHash((c.params![1] as { blockHash: string }).blockHash));

  test.each(['safe', 'finalized'] as const)('CAN-2808: an escrow opened at or below the %s block is open; the read is pinned to that block', async (tag) => {
    const h = await setup({ openConfirmations: tag });
    h.src[tag] = 95n;
    h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.atBlock = 95n;
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
    expect(escrowReadBlocks(h)).toEqual([95n]);
  });

  test.each(['safe', 'finalized'] as const)('CAN-2808: an escrow opened above the %s block is refused ESCROW_NOT_OPEN, although it is 5 blocks deep', async (tag) => {
    const h = await setup({ openConfirmations: tag });
    h.src[tag] = 95n;
    h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.atBlock = 96n;
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason: 'ESCROW_NOT_OPEN', detail: `V-E2: status 0 at the ${tag} block` });
    expect(result.checks.at(-1)).toMatchObject({ check: 'V-E2', status: 'failed' });
  });

  test('CAN-2808: finalized and safe are distinct blocks: finalized behind safe refuses an escrow safe already holds', async () => {
    const h = await setup({ openConfirmations: 'finalized' });
    h.src.safe = 98n;
    h.src.finalized = 90n;
    h.src.router(SRC_ROUTER).intents.get(h.orderHash)!.atBlock = 95n;
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: false, reason: 'ESCROW_NOT_OPEN' });
    expect(escrowReadBlocks(h)).toEqual([90n]);
  });

  test('CAN-2808: a numeric openConfirmations still reads head − N + 1', async () => {
    const h = await setup({ openConfirmations: 5 });
    h.src.safe = 50n;
    await h.verifier.verify(h.input);
    expect(escrowReadBlocks(h)).toEqual([96n]);
  });
});

describe('V-E4: the input token does not blocklist repayTo (CAN-2151)', () => {
  test.each(['isBlacklisted', 'isBlackListed'] as const)('a payee blocklisted through %s: declined OTHER, nothing after it runs', async (view) => {
    expect(FILL_TICKET_TYPES.FillTicket.map((f) => f.name)).toContain('repayTo');
    const h = await setup();
    h.src.token(INPUT_TOKEN).block(fill.address, view);
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason: 'OTHER', detail: expect.stringMatching(/^V-E4: repayTo-blocklisted/) });
    expect(result.checks.find((c) => c.check === 'V-E4')).toMatchObject({ status: 'failed' });
    expect(result.checks.some((c) => c.check === 'V-E5')).toBe(false);
  });

  test('a blocklist that holds others, or a token without one: passed', async () => {
    const h = await setup();
    h.src.token(INPUT_TOKEN).block(`0x${'77'.repeat(20)}`, 'isBlackListed');
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: true });
    const bare = await setup();
    bare.src.token(INPUT_TOKEN);
    await expect(bare.verifier.verify(bare.input)).resolves.toMatchObject({ ok: true });
  });

  test('a blocklist that cannot be read is unverifiable: declined, never passed (N-12)', async () => {
    const h = await setup();
    const honest = h.src.request.bind(h.src);
    h.src.request = (async (request) => {
      const to = (request.params?.[0] as { to?: string } | undefined)?.to;
      if (request.method === 'eth_call' && to === INPUT_TOKEN) throw new Error('connection reset');
      return honest(request);
    }) as typeof h.src.request;
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason: 'OTHER', detail: expect.stringMatching(/^V-E4: unverifiable/) });
    expect(result.checks.find((c) => c.check === 'V-E4')).toMatchObject({ status: 'failed' });
  });
});
