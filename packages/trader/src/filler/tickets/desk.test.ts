import {
  encodeCantonDestination,
  FILL_TICKET_DOMAIN,
  FILL_TICKET_TYPES,
  FILLER_PROTOCOL_DOMAIN,
  fillerIdHash,
  hashFillerMessage,
  repayToFromEvm,
  TICKET_INTENT_TYPES,
  TICKET_RECEIPT_TYPES,
  hashTypedData,
  type Hex,
  type OrderJson,
  type TicketOffer,
} from '@cancore/contracts';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { hashOrder, hashTicket, type FillerChains } from '../chain';
import { FillerStoppedError } from '../errors';
import type { FillerEvent } from '../events';
import type { EvmRpc, EvmRpcRequest } from '../rpc';
import { cantonFingerprint } from '../canton/legs';
import { createFiller, type CantonConfig, type Filler, type FillerConfig, type TicketOfferDecision } from '../filler';
import type { CantonLedger } from '../ledger';
import { recoverAddress, type FillSigner } from '../signer';
import { FillerProtocolClient } from '../protocol/client';
import { createSealer } from '../protocol/envelope';
import type { TicketRecord, TicketState } from '../store';
import type { TicketVerifier } from './checks';
import { TicketDesk } from './desk';
import { isBoundToDeliver } from './terms';
import {
  createFakeFetch,
  createFakeGatewayLogin,
  createFakeWebSocketFactory,
  createRecordingEventSink,
  createRecordingLogger,
  createTestGatewaySigner,
  createTestTypedDataSigner,
  FakeChain,
  FakeClock,
  InMemoryFillerStore,
  type FakeAnswer,
  type FakeSocket,
} from '../testing';
import { keccakHex, utf8 } from '../protocol/frames';
import { TICKET_POST_TIMEOUT_MS } from '../protocol/rest';

const QUOTE_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** The message key (today the quote key): signs the consent, the receipt and every envelope. */
const quote = createTestTypedDataSigner(QUOTE_KEY);
const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TICKET_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const STRANGER_KEY: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const GATEWAY_KEY: Hex = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const IMPOSTOR_KEY: Hex = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
const SRC_ROUTER: Hex = '0x5656565656565656565656565656565656565656';
const DST_ROUTER: Hex = '0x1111111111111111111111111111111111111111';
const TOKEN: Hex = '0x00000000000000000000000000000000000000aa';
const FILLER = 'acme-1';

const fill: FillSigner = { ...createTestTypedDataSigner(FILL_KEY), signTransaction: async () => '0x02' };
const ticketSigner = createTestTypedDataSigner(TICKET_KEY);
const stranger = createTestTypedDataSigner(STRANGER_KEY);
const POLICY = { openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n };

const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** One order on a BSC → Ethereum route, its escrow open on the fake source, the filler stocked on the fake destination. */
function world(clock: FakeClock) {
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
    fillerId: fillerIdHash(FILLER),
  };
  const orderHash = hashOrder(order, { chainId: 56n, router: SRC_ROUTER });
  src.router(SRC_ROUTER).openIntent(orderHash, { refundAfter: nowS + 600n + 3_600n, openedAt: nowS - 50n, atBlock: 90n });
  dst.router(DST_ROUTER).ticketSigners.add(ticketSigner.address);
  dst.token(TOKEN).setBalance(fill.address, 1_000n).approve(fill.address, DST_ROUTER, 1_000n);
  dst.nativeBalances.set(fill.address.toLowerCase(), 10n ** 16n);
  return { src, dst, order, orderHash, nowS };
}

interface Options {
  fillSigner?: FillSigner;
  messageSigner?: typeof quote;
  clock?: FakeClock;
  store?: InMemoryFillerStore;
  hook?: (offer: TicketOffer) => Promise<TicketOfferDecision>;
  chains?: ReturnType<typeof world>;
  config?: Partial<FillerConfig>;
  /** filler-gateway's answers in place from the start: the login's resume already meets them. */
  answer?: Partial<Record<TicketActionName, (message: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>>>;
}

async function harness(options: Options = {}) {
  const clock = options.clock ?? new FakeClock();
  const store = options.store ?? new InMemoryFillerStore(clock);
  const w = options.chains ?? world(clock);
  const gateway = createTestGatewaySigner(GATEWAY_KEY, clock);
  const impostor = createTestGatewaySigner(IMPOSTOR_KEY, clock);
  const ws = createFakeWebSocketFactory();
  const login = createFakeGatewayLogin(gateway, { fillerId: FILLER, clock, heartbeatIntervalMs: 60_000 });
  const events = createRecordingEventSink();
  const logger = createRecordingLogger();
  const hookCalls: TicketOffer[] = [];
  const http = createFakeFetch(login.routes);
  /** filler-gateway's answer to a ticket action; a test replaces one to refuse it. */
  const answer: Record<TicketActionName, (message: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>> = {
    intent: (m) => ({ status: 200, body: gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, re: m.id, orderHash: m.orderHash, attempt: m.attempt, intentHash: `0x${'11'.repeat(32)}`, receivedAt: clock.now() }) }),
    receipt: () => ({ status: 200, body: {} }),
    decline: () => ({ status: 200, body: {} }),
    ...options.answer,
  };
  for (const attempt of [0, 1]) {
    for (const action of TICKET_ACTIONS) http.routes[`POST /v1/filler/tickets/${w.orderHash}/${attempt}/${action}`] = (r) => answer[action](JSON.parse(r.body!));
  }
  const filler: Filler = createFiller({
    gatewayUrl: 'wss://filler-gateway.example/v1',
    fillerId: FILLER,
    gatewaySigner: gateway.address,
    ticketSigners: [ticketSigner.address],
    quoteSigner: options.messageSigner ?? quote,
    fillSigners: { 'eip155:56': options.fillSigner ?? fill, 'eip155:1': options.fillSigner ?? fill },
    rpc: { 'eip155:56': [w.src], 'eip155:1': [w.dst] },
    chains: { 'eip155:56': { router: SRC_ROUTER, ...POLICY }, 'eip155:1': { router: DST_ROUTER, ...POLICY } },
    tickets: { deltaIssueMs: 3_000 },
    store,
    webSocket: ws.factory,
    fetch: http.fetch,
    clock,
    events,
    logger,
    instanceId: 'replica-1',
    ...options.config,
  });
  filler.onQuoteRequest(async () => null);
  filler.onReconfirm(async () => false);
  filler.onTicketOffer(async (offer) => {
    hookCalls.push(offer);
    return options.hook ? options.hook(offer) : 'accept';
  });
  const started = filler.start();
  await settle();
  const socket: FakeSocket = ws.sockets[0]!;
  login.accept(socket);
  await started;
  await settle();

  const offerFrame = (over: Record<string, unknown> = {}) => ({
    type: 'ticket.offer',
    id: 'g-offer',
    fillerId: FILLER,
    orderHash: w.orderHash,
    attempt: 0,
    order: w.order,
    amountOut: '99',
    validFrom: String(w.nowS),
    validUntil: String(w.nowS + 300n),
    acceptBy: clock.now() + 5_000,
    ...over,
  });
  const ticketOf = (offer: { validFrom: string; validUntil: string; attempt: number }, over: Record<string, unknown> = {}) => ({
    orderHash: w.orderHash,
    fillerId: fillerIdHash(FILLER),
    deliveryKey: fill.address.toLowerCase() as Hex,
    repayTo: repayToFromEvm(fill.address),
    attempt: offer.attempt,
    validFrom: offer.validFrom,
    validUntil: offer.validUntil,
    ...over,
  });
  const issuedFrame = async (offer: { validFrom: string; validUntil: string; attempt: number }, over: { ticket?: Record<string, unknown>; signer?: typeof ticketSigner } = {}) => {
    const ticket = ticketOf(offer, over.ticket);
    const ticketSig = await (over.signer ?? ticketSigner).signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: ticket });
    return { type: 'ticket.issued', fillerId: FILLER, form: 'evm', orderHash: w.orderHash, attempt: offer.attempt, ticket, ticketSig };
  };
  /** Every POST of a ticket action of `type`, answered or refused. */
  const posts = (type: string) => http.requests.filter((r) => r.method === 'POST' && r.url.endsWith(`/${type.replace('ticket.', '')}`));
  const sent = (type: string) => posts(type).map((r) => JSON.parse(r.body!) as Record<string, unknown>);
  const record = (attempt = 0) => store.withOrder(w.orderHash, (tx) => tx.getTicket(attempt));
  const stages = () => events.events.filter((e): e is Extract<FillerEvent, { type: 'stage' }> => e.type === 'stage').map((e) => e.stage);
  return { clock, store, w, gateway, impostor, socket, events, logger, filler, hookCalls, answer, offerFrame, issuedFrame, posts, sent, record, stages };
}

const TICKET_ACTIONS = ['intent', 'receipt', 'decline'] as const;
type TicketActionName = (typeof TICKET_ACTIONS)[number];

type Harness = Awaited<ReturnType<typeof harness>>;

/** A message without its envelope: what a resend must repeat exactly. */
const contentOf = (message: Record<string, unknown>) => {
  const { id: _id, fillerId: _f, sentAt: _s, msgSig: _m, ...content } = message;
  return content;
};

/** offer on the session → intent posted → ack in the answer. */
async function consent(h: Harness, over: Record<string, unknown> = {}) {
  const offer = h.offerFrame(over);
  h.socket.receive(h.gateway.frame(offer));
  await settle();
  return { offer, intent: h.sent('ticket.intent').at(-1) };
}

test('BUG-1902 createFiller declines consent for an EVM source without a fill key, before the hook', async () => {
  const h = await harness();
  try {
    await consent(h, { order: { ...h.w.order, originChainId: '137' } });
    expect(h.hookCalls).toEqual([]);
    expect(h.sent('ticket.intent')).toEqual([]);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ detail: 'no fill key or payee of this filler for the order' })]);
  } finally {
    await h.filler.stop();
  }
});

test('BUG-1625 createFiller declines Canton consent without Canton operations', async () => {
  const h = await harness();
  try {
    const order = { ...h.w.order, originChainId: '1', destination: encodeCantonDestination('devnet') };
    await consent(h, { order });
    expect(h.hookCalls).toEqual([]);
    expect(h.sent('ticket.intent')).toEqual([]);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ detail: 'no fill key or payee of this filler for the order' })]);
  } finally {
    await h.filler.stop();
  }
});

const CANTON_KEY = `0x${'11'.repeat(32)}` as Hex;
const CANTON: CantonConfig = {
  party: `acme-1::${cantonFingerprint(CANTON_KEY)}`,
  partySigner: { publicKey: CANTON_KEY, signHash: async () => `0x${'00'.repeat(64)}` as Hex },
  participantUid: 'PAR::cancore::1220aa',
  destination: { minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 20 },
};
const LEDGER = { party: 'ledger-party::1220aa', activeContracts: async () => [], exercise: async () => Promise.reject(new Error('unused')) } as unknown as CantonLedger;

test.each([
  ['Canton operations', 1, { canton: CANTON }],
  ['a ledger party alone', 0, { ledger: LEDGER }],
] as const)('BUG-1625 createFiller with %s: a Canton consent reaches the hook %s time(s)', async (_name, calls, config) => {
  const h = await harness({ config });
  try {
    const order = { ...h.w.order, originChainId: '1', destination: encodeCantonDestination('devnet') };
    await consent(h, { order });
    expect(h.hookCalls).toHaveLength(calls);
  } finally {
    await h.filler.stop();
  }
});

describe('the full path: offer → intent → ack → issued → checks → receipt', () => {
  test('the intent repeats the offer, names the delivery key and repayTo and is signed by the message key; the receipt signs hashTicket and keccak256(ticketSig)', async () => {
    const h = await harness();
    const { offer, intent } = await consent(h);
    expect(h.hookCalls).toHaveLength(1);
    const deliveryKey = fill.address.toLowerCase();
    const repayTo = repayToFromEvm(fill.address);
    expect(intent).toMatchObject({ orderHash: h.w.orderHash, attempt: 0, validFrom: offer.validFrom, validUntil: offer.validUntil, fillerId: FILLER, deliveryKey, repayTo });
    const intentDigest = hashTypedData({
      domain: FILLER_PROTOCOL_DOMAIN, types: TICKET_INTENT_TYPES, primaryType: 'TicketIntent',
      message: { orderHash: h.w.orderHash, attempt: 0, validFrom: offer.validFrom, validUntil: offer.validUntil, fillerId: FILLER, deliveryKey, repayTo },
    });
    expect(recoverAddress(intentDigest, intent!.sig as Hex)).toBe(quote.address.toLowerCase());
    expect(recoverAddress(hashFillerMessage(intent!), intent!.msgSig as Hex)).toBe(quote.address.toLowerCase());
    expect(await h.record()).toMatchObject({ state: 'intent-acked', intentAck: { intentHash: `0x${'11'.repeat(32)}` } });

    const issued = await h.issuedFrame(offer);
    h.socket.receive(h.gateway.frame(issued));
    await settle();
    const [receipt] = h.sent('ticket.receipt');
    const ticketHash = hashTicket(issued.ticket);
    const ticketSigHash = `0x${bytesToHex(keccak_256(hexToBytes(issued.ticketSig.slice(2))))}`;
    expect(receipt).toMatchObject({ orderHash: h.w.orderHash, attempt: 0, ticketHash, ticketSigHash });
    const receiptDigest = hashTypedData({ domain: FILLER_PROTOCOL_DOMAIN, types: TICKET_RECEIPT_TYPES, primaryType: 'TicketReceipt', message: { ticketHash, ticketSigHash } });
    expect(recoverAddress(receiptDigest, receipt!.sig as Hex)).toBe(quote.address.toLowerCase());
    expect(recoverAddress(hashFillerMessage(receipt!), receipt!.msgSig as Hex)).toBe(quote.address.toLowerCase());
    expect(h.sent('ticket.decline')).toHaveLength(0);

    const stored = await h.record();
    expect(stored).toMatchObject({ state: 'receipted', receipt: { id: receipt!.id } });
    expect(stored!.sentAtMs).toBeDefined();
    expect(h.stages()).toEqual(expect.arrayContaining(['ticket.offered', 'ticket.intent.sent', 'ticket.issued', 'ticket.checked', 'ticket.receipted']));
    await h.filler.stop();
  });

  test('RATE_LIMITED on the ticket class: the receipt is held back for retryAfterMs, then goes out once', async () => {
    const h = await harness();
    const { offer, intent } = await consent(h);
    h.socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, re: intent!.id, code: 'RATE_LIMITED', message: 'ticket rate class over its limit', retryAfterMs: 4_000 }));
    await settle();
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    h.clock.advance(3_999);
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    h.clock.advance(1);
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'receipted', sentAtMs: expect.any(Number) });
    // one refusal, one wait: not a retry every SEND_RETRY_MS into the pause
    expect(h.logger.entries.filter((e) => e.message === 'tickets: not delivered to filler-gateway')).toHaveLength(1);
  });

  test('ticket.issued before the ack is still checked and receipted', async () => {
    const h = await harness();
    const offer = h.offerFrame();
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    await h.filler.stop();
  });

  test('redeliveries change nothing: one intent, one receipt', async () => {
    const h = await harness();
    const offer = h.offerFrame();
    const offerSigned = h.gateway.frame(offer);
    h.socket.receive(offerSigned);
    await settle();
    h.socket.receive(offerSigned);
    await settle();
    const issued = h.gateway.frame(await h.issuedFrame(offer));
    h.socket.receive(issued);
    await settle();
    h.socket.receive(issued);
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(1);
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(h.hookCalls).toHaveLength(1);
    await h.filler.stop();
  });
});

// BUG-1615 (BUG-1556 S-08): a WebSocket send only proves the bytes reached the socket, and an `error{re}` was never
// tied back to the action: a refused or lost intent, receipt or decline counted as delivered and was never resent.
describe('BUG-1615: a ticket action counts as delivered only once filler-gateway acknowledged it', () => {
  const refusal = (h: Harness, code: 'RATE_LIMITED' | 'INTERNAL'): FakeAnswer =>
    code === 'RATE_LIMITED'
      ? { status: 429, body: { type: 'error', code, message: 'ticket rate class over its limit', retryAfterMs: 1_000 } }
      : { status: 500, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code, message: 'refused' }) };
  const refuseOnce = (h: Harness, action: TicketActionName, code: 'RATE_LIMITED' | 'INTERNAL') => {
    const accept = h.answer[action];
    let refused = false;
    h.answer[action] = (m) => (refused ? accept(m) : ((refused = true), refusal(h, code)));
  };
  const ticketFramesOnSocket = (h: Harness) => h.socket.sentFrames().filter((f) => String(f.type).startsWith('ticket.'));

  test.each(['RATE_LIMITED', 'INTERNAL'] as const)('the intent refused with %s while the session is up: not marked sent, sent again before acceptBy, then acked', async (code) => {
    const h = await harness();
    refuseOnce(h, 'intent', code);
    const offer = h.offerFrame();
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'intent-sent' });
    expect((await h.record())!.sentAtMs).toBeUndefined();
    h.clock.advance(1_000);
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(2);
    expect(h.clock.now()).toBeLessThan(offer.acceptBy);
    expect(await h.record()).toMatchObject({ state: 'intent-acked', sentAtMs: expect.any(Number) });
    expect(ticketFramesOnSocket(h)).toEqual([]);
    await h.filler.stop();
  });

  test('the receipt refused: not delivered, nothing journalled; once acknowledged, journalled to-gateway as the bytes posted, then delivered', async () => {
    const h = await harness();
    refuseOnce(h, 'receipt', 'INTERNAL');
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    const toGateway = () => h.store.journal().filter((e) => e.direction === 'to-gateway');
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'receipted' });
    expect((await h.record())!.sentAtMs).toBeUndefined();
    expect(toGateway()).toEqual([]);
    expect(h.stages()).not.toContain('ticket.receipted');

    h.clock.advance(1_000);
    await settle();
    const acknowledged = h.posts('ticket.receipt')[1]!.body!;
    expect(h.sent('ticket.receipt')).toHaveLength(2);
    expect(toGateway()).toEqual([{ id: keccakHex(utf8(acknowledged)), direction: 'to-gateway', type: 'ticket.receipt', raw: utf8(acknowledged), atMs: h.clock.now(), orderHash: h.w.orderHash, attempt: 0 }]);
    expect(await h.record()).toMatchObject({ state: 'receipted', receipt: { id: JSON.parse(acknowledged).id }, sentAtMs: expect.any(Number) });
    expect(h.stages()).toContain('ticket.receipted');
    expect(ticketFramesOnSocket(h)).toEqual([]);
    await h.filler.stop();
  });

  test('the decline refused: not marked sent, sent again while its deadline lasts', async () => {
    const h = await harness({ hook: async () => ({ decline: 'NO_INVENTORY' }) });
    refuseOnce(h, 'decline', 'INTERNAL');
    await consent(h);
    expect(await h.record()).toMatchObject({ state: 'declined' });
    expect((await h.record())!.sentAtMs).toBeUndefined();
    h.clock.advance(1_000);
    await settle();
    expect(h.sent('ticket.decline')).toHaveLength(2);
    expect(await h.record()).toMatchObject({ state: 'declined', sentAtMs: expect.any(Number) });
    await h.filler.stop();
  });

  // Review N-3: one worker per attempt, so a POST that never answers must not hold the attempt past its deadline.
  test('an intent POST that never answers frees the worker after TICKET_POST_TIMEOUT_MS: sent again and acked before acceptBy', async () => {
    const h = await harness();
    const accept = h.answer.intent;
    let hung = false;
    h.answer.intent = (m) => (hung ? accept(m) : ((hung = true), new Promise<FakeAnswer>(() => undefined) as never));
    const offer = h.offerFrame();
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    h.clock.advance(TICKET_POST_TIMEOUT_MS);
    await settle();
    expect((await h.record())!.sentAtMs).toBeUndefined();
    h.clock.advance(1_000);
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(2);
    expect(h.clock.now()).toBeLessThan(offer.acceptBy);
    expect(await h.record()).toMatchObject({ state: 'intent-acked', sentAtMs: expect.any(Number) });
    await h.filler.stop();
  });

  // Review N-2: a resend cannot change a final refusal, and each one spends the ticket rate class all attempts share.
  const finally_ = (h: Harness, code: string): FakeAnswer => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code, message: 'refused for good' }) });

  test('an intent refused TICKET_CLOSED is not sent again: marked unsent, as past its deadline', async () => {
    const h = await harness();
    h.answer.intent = () => finally_(h, 'TICKET_CLOSED');
    await consent(h);
    h.clock.advance(4_000);
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'intent-sent', sentAtMs: expect.any(Number), unsent: true });
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ message: 'tickets: refused by filler-gateway, not sent again', fields: expect.objectContaining({ error: expect.stringContaining('TICKET_CLOSED') }) }));
    await h.filler.stop();
  });

  test('a receipt refused BAD_SIGNATURE is not sent again and binds no delivery', async () => {
    const h = await harness();
    h.answer.receipt = () => finally_(h, 'BAD_SIGNATURE');
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    h.clock.advance(60_000);
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'receipted', unsent: true });
    expect(isBoundToDeliver((await h.record())!)).toBe(false);
    expect(h.stages()).not.toContain('ticket.receipted');
    expect(h.store.journal().filter((e) => e.direction === 'to-gateway')).toEqual([]);
    await h.filler.stop();
  });

  // Review N-1: the gateway answers a decline of a ticket it already declined TICKET_CLOSED.
  test('a decline whose 2xx was lost, answered TICKET_CLOSED on the resend, is recorded as sent', async () => {
    const h = await harness({ hook: async () => ({ decline: 'NO_INVENTORY' }) });
    h.answer.decline = () => finally_(h, 'TICKET_CLOSED');
    await consent(h);
    h.clock.advance(4_000);
    await settle();
    expect(h.sent('ticket.decline')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'declined', sentAtMs: expect.any(Number) });
    expect((await h.record())!.unsent).toBeUndefined();
    expect(h.stages()).toContain('ticket.declined');
    // The closed ticket may be one the gateway holds RECEIPTED (an abandoned receipt POST that landed): never silent.
    expect(h.stages()).toContain('ticket.decline.closed');
    expect(h.logger.entries).toContainEqual(expect.objectContaining({ level: 'warn', message: expect.stringContaining('filler-gateway had already closed the ticket') }));
    await h.filler.stop();
  });
});

// BUG-1912: a passing refusal closer to the deadline than the retry delay scheduled nothing and marked nothing: the receipt's
// TICKET_TTL_TOO_SHORT decline (T-29) was lost, and an unsent intent or decline kept the order open until the next login.
describe('BUG-1912: a passing refusal too close to the deadline for one more try', () => {
  const INTERNAL = (h: Harness): FakeAnswer => ({ status: 500, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'INTERNAL', message: 'refused' }) });
  const rateLimitedFor = (retryAfterMs: number): FakeAnswer => ({ status: 429, body: { type: 'error', code: 'RATE_LIMITED', message: 'ticket rate class over its limit', retryAfterMs } });

  test.each([-1, 0, 1])('BUG-1912: second receipt refusal retries at validUntil offset %d ms', async (offset) => {
    const h = await harness();
    const until = Number(h.w.nowS + 300n) * 1000;
    let calls = 0;
    h.answer.receipt = () => ++calls === 1 ? INTERNAL(h) : rateLimitedFor(until + offset - h.clock.now());
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    h.clock.advance(1_000);
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(2);
    expect(Boolean((await h.record())!.unsent)).toBe(offset > 0);
    h.clock.advance(until + offset - h.clock.now());
    await settle();
    expect(h.sent('ticket.decline')).toEqual(offset > 0 ? [] : [expect.objectContaining({ reason: 'TICKET_TTL_TOO_SHORT' })]);
    await h.filler.stop();
  });

  test('BUG-1912 a receipt refused with less than the retry delay left before validUntil − sendGuard: declined TICKET_TTL_TOO_SHORT before validUntil', async () => {
    const h = await harness();
    const receiptDeadlineMs = Number(h.w.nowS + 300n - BigInt(POLICY.sendGuardSec)) * 1000;
    const retryAfterMs = receiptDeadlineMs - h.clock.now() + 5_000;
    h.answer.receipt = () => rateLimitedFor(retryAfterMs);
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'receipted' });
    expect((await h.record())!.sentAtMs).toBeUndefined();

    h.clock.advance(retryAfterMs);
    await settle();
    expect(h.clock.now()).toBeGreaterThan(receiptDeadlineMs);
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'TICKET_TTL_TOO_SHORT' })]);
    expect(await h.record()).toMatchObject({ state: 'declined', sentAtMs: expect.any(Number) });
    expect((await h.record())!.unsent).toBeUndefined();
    expect(isBoundToDeliver((await h.record())!)).toBe(false);
    expect(await h.store.listOpenOrders()).toEqual([]);
    await h.filler.stop();
  });

  test('BUG-1912 a receipt refused with no retry possible before validUntil: marked unsent, binds no delivery, keeps nothing open', async () => {
    const h = await harness();
    const receiptDeadlineMs = Number(h.w.nowS + 300n - BigInt(POLICY.sendGuardSec)) * 1000;
    h.answer.receipt = () => rateLimitedFor(receiptDeadlineMs - h.clock.now() + 60_000);
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(h.sent('ticket.decline')).toEqual([]);
    expect(await h.record()).toMatchObject({ state: 'receipted', sentAtMs: expect.any(Number), unsent: true });
    expect(isBoundToDeliver((await h.record())!)).toBe(false);
    expect(await h.store.listOpenOrders()).toEqual([]);
    await h.filler.stop();
  });

  test.each(['intent', 'decline'] as const)('BUG-1912 an offer-stage %s refused with less than SEND_RETRY_MS left before acceptBy: marked unsent, keeps nothing open', async (action) => {
    const h = await harness(action === 'decline' ? { hook: async () => ({ decline: 'NO_INVENTORY' }) } : {});
    h.answer[action] = () => INTERNAL(h);
    await consent(h, { acceptBy: h.clock.now() + 600 });
    expect(h.sent(`ticket.${action}`)).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: action === 'intent' ? 'intent-sent' : 'declined', sentAtMs: expect.any(Number), unsent: true });
    expect(await h.store.listOpenOrders()).toEqual([]);
    const work = jest.spyOn(h.store, 'withOrder');
    h.clock.advance(5_000);
    await settle();
    expect(work).not.toHaveBeenCalled();
    expect(h.sent(`ticket.${action}`)).toHaveLength(1);
    await h.filler.stop();
  });
});

// BUG-1901: move() keeps the messages of the states it leaves, so a late answer of another replica for one of them
// must not mark the current state sent (a delivery without an accepted receipt, T-22) or unsent (NO_SHOW).
describe('BUG-1901: a late answer for a message of a state the attempt left touches nothing', () => {
  const OK: FakeAnswer = { status: 200, body: {} };
  const rateLimited: FakeAnswer = { status: 429, body: { type: 'error', code: 'RATE_LIMITED', message: 'ticket rate class over its limit', retryAfterMs: 1_000 } };
  const refusedOnceThen = (accept: (message: Record<string, unknown>) => FakeAnswer) => {
    let refused = false;
    return (message: Record<string, unknown>) => (refused ? accept(message) : ((refused = true), rateLimited));
  };
  /** A POST that answers only when the test lets it: a replica whose answer is still on the way. */
  const heldAnswer = () => {
    let release: (answer: FakeAnswer) => void = () => undefined;
    const answer = () => new Promise<FakeAnswer>((resolve) => (release = resolve));
    return { answer, release: (a: FakeAnswer) => release(a) };
  };

  test.each([
    ['acknowledged', (h: Harness, intent: Record<string, unknown>): FakeAnswer => ({ status: 200, body: h.gateway.frame({ type: 'ticket.intent.ack', fillerId: FILLER, re: intent.id, orderHash: intent.orderHash, attempt: intent.attempt, intentHash: `0x${'11'.repeat(32)}`, receivedAt: h.clock.now() }) })],
    ['refused TICKET_CLOSED', (h: Harness): FakeAnswer => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'TICKET_CLOSED', message: 'refused for good' }) })],
  ] as const)('BUG-1901 scenario A: replica A\'s intent %s after replica B receipted: the receipt is neither bound nor blocked, B sends it again', async (_name, intentAnswer) => {
    const clock = new FakeClock();
    const store = new InMemoryFillerStore(clock);
    const chains = world(clock);
    const intentPost = heldAnswer();
    const a = await harness({ clock, store, chains, answer: { intent: intentPost.answer } });
    const b = await harness({ clock, store, chains, config: { instanceId: 'replica-2' }, answer: { receipt: refusedOnceThen(() => OK) } });
    try {
      const offer = a.offerFrame();
      a.socket.receive(a.gateway.frame(offer));
      await settle();
      const [intent] = a.sent('ticket.intent');
      b.socket.receive(b.gateway.frame(await b.issuedFrame(offer)));
      await settle();
      expect(b.sent('ticket.receipt')).toHaveLength(1);
      expect(await a.record()).toMatchObject({ state: 'receipted' });

      intentPost.release(intentAnswer(a, intent!));
      await settle();
      const afterLateIntent = (await a.record())!;
      expect(afterLateIntent.sentAtMs).toBeUndefined();
      expect(afterLateIntent.unsent).toBeUndefined();
      expect(isBoundToDeliver(afterLateIntent)).toBe(false);
      expect(a.stages()).not.toContain('ticket.intent.sent');

      clock.advance(1_000);
      await settle();
      expect(b.sent('ticket.receipt')).toHaveLength(2);
      expect(isBoundToDeliver((await a.record())!)).toBe(true);
      expect(b.stages()).toContain('ticket.receipted');
    } finally {
      await a.filler.stop();
      await b.filler.stop();
    }
  });

  /** A message key whose next envelope signature first lets another replica write: between step()'s read and reseal()'s write. */
  const interleaved = () => {
    let otherReplica: (() => Promise<unknown>) | undefined;
    const messageSigner: typeof quote = {
      ...quote,
      signTypedData: async (input) => {
        const write = input.primaryType === 'FillerMessage' ? otherReplica : undefined;
        otherReplica = undefined;
        await write?.();
        return quote.signTypedData(input);
      },
    };
    return { messageSigner, then: (write: () => Promise<unknown>) => void (otherReplica = write), wrote: () => otherReplica === undefined };
  };
  const rewrite = (h: Harness, change: (record: TicketRecord) => TicketRecord) => () => h.store.withOrder(h.w.orderHash, async (tx) => tx.putTicket(change((await tx.getTicket(0))!)));

  test('BUG-1901 reseal: replica B receipts while replica A re-envelopes its refused intent — A neither overwrites the stored intent nor sends it', async () => {
    const replicaB = interleaved();
    const h = await harness({ messageSigner: replicaB.messageSigner });
    try {
      const accept = h.answer.intent;
      h.answer.intent = refusedOnceThen((m) => accept(m) as FakeAnswer);
      await consent(h);
      const [intent] = h.sent('ticket.intent');
      replicaB.then(rewrite(h, (r) => ({ ...r, state: 'receipted', receipt: { type: 'ticket.receipt', id: 'replica-b-receipt', orderHash: h.w.orderHash, attempt: 0 } as never })));

      h.clock.advance(1_000);
      await settle();
      expect(replicaB.wrote()).toBe(true);
      expect(h.sent('ticket.intent')).toHaveLength(1);
      const record = (await h.record())!;
      expect(record).toMatchObject({ state: 'receipted', intent: { id: intent!.id } });
      expect(record.sentAtMs).toBeUndefined();
      expect(isBoundToDeliver(record)).toBe(false);
    } finally {
      await h.filler.stop();
    }
  });

  test('BUG-1901 reseal: replica B records the receipt sent while replica A re-envelopes it — A sends no second receipt and calls no second delivery', async () => {
    const replicaB = interleaved();
    const h = await harness({ messageSigner: replicaB.messageSigner });
    try {
      h.answer.receipt = refusedOnceThen(() => OK);
      const { offer } = await consent(h);
      h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
      await settle();
      expect(h.sent('ticket.receipt')).toHaveLength(1);
      const stored = (await h.record())!;
      replicaB.then(rewrite(h, (r) => ({ ...r, sentAtMs: h.clock.now() })));

      h.clock.advance(1_000);
      await settle();
      expect(replicaB.wrote()).toBe(true);
      expect(h.sent('ticket.receipt')).toHaveLength(1);
      expect((await h.record())!).toMatchObject({ state: 'receipted', receipt: { id: stored.receipt!.id } });
      expect(h.stages()).not.toContain('ticket.receipted');
    } finally {
      await h.filler.stop();
    }
  });

  test('BUG-1901 reseal: replica B stored its own envelope of the intent while replica A re-envelopes its own — A neither replaces B\'s nor sends', async () => {
    const replicaB = interleaved();
    const h = await harness({ messageSigner: replicaB.messageSigner });
    try {
      const accept = h.answer.intent;
      h.answer.intent = refusedOnceThen((m) => accept(m) as FakeAnswer);
      await consent(h);
      replicaB.then(rewrite(h, (r) => ({ ...r, intent: { ...r.intent!, id: 'replica-b-intent' } })));

      h.clock.advance(1_000);
      await settle();
      expect(replicaB.wrote()).toBe(true);
      expect(h.sent('ticket.intent')).toHaveLength(1);
      expect((await h.record())!).toMatchObject({ state: 'intent-sent', intent: { id: 'replica-b-intent' } });
      expect((await h.record())!.sentAtMs).toBeUndefined();
    } finally {
      await h.filler.stop();
    }
  });

  test('BUG-1901 scenario B: replica A\'s receipt acknowledged after replica B declined TICKET_TTL_TOO_SHORT: the decline still goes, A reports no receipt', async () => {
    const clock = new FakeClock();
    const store = new InMemoryFillerStore(clock);
    const chains = world(clock);
    const receiptPost = heldAnswer();
    const a = await harness({ clock, store, chains, answer: { receipt: receiptPost.answer } });
    try {
      // validUntil − sendGuard (30 s) is about a second away: the receipt leaves in time, a resume a second later is too late.
      const offer = a.offerFrame({ validFrom: String(chains.nowS - 29n), validUntil: String(chains.nowS + 31n) });
      a.socket.receive(a.gateway.frame(offer));
      await settle();
      a.socket.receive(a.gateway.frame(await a.issuedFrame(offer)));
      await settle();
      expect(a.sent('ticket.receipt')).toHaveLength(1);

      clock.advance(1_001);
      const b = await harness({ clock, store, chains, config: { instanceId: 'replica-2' }, answer: { decline: refusedOnceThen(() => OK) } });
      try {
        expect(b.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'TICKET_TTL_TOO_SHORT' })]);
        expect(await a.record()).toMatchObject({ state: 'declined' });

        receiptPost.release(OK);
        await settle();
        expect((await a.record())!.sentAtMs).toBeUndefined();
        expect(a.stages()).not.toContain('ticket.receipted');

        clock.advance(1_000);
        await settle();
        expect(b.sent('ticket.decline')).toHaveLength(2);
        const closed = (await a.record())!;
        expect(closed).toMatchObject({ state: 'declined', sentAtMs: expect.any(Number) });
        expect(closed.unsent).toBeUndefined();
        expect(isBoundToDeliver(closed)).toBe(false);
      } finally {
        await b.filler.stop();
      }
    } finally {
      await a.filler.stop();
    }
  });
});

describe('the offer stage: the hook decides, before acceptBy', () => {
  test.each(['NO_INVENTORY', 'RISK_LIMIT', 'PRICE_MOVED', 'PAUSED', 'OTHER'] as const)('decline %s: ticket.decline with that reason, no intent, declined event', async (reason) => {
    const h = await harness({ hook: async () => ({ decline: reason, detail: 'busy' }) });
    await consent(h);
    expect(h.sent('ticket.intent')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ orderHash: h.w.orderHash, attempt: 0, reason, detail: 'busy' })]);
    expect(await h.record()).toMatchObject({ state: 'declined', decline: { reason } });
    expect(h.events.events).toContainEqual({ type: 'declined', orderHash: h.w.orderHash, attempt: 0, reason });
    await h.filler.stop();
  });

  test('CAN-3797 TC-SDK-3797-U-09: PRICE_MOVED with its claim — ticket.decline carries midE18 and shiftBps; a malformed claim is dropped, the decline still goes', async () => {
    const h = await harness({ hook: async () => ({ decline: 'PRICE_MOVED', midE18: 998_500_000_000_000_000n, shiftBps: 40 }) });
    await consent(h);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'PRICE_MOVED', midE18: '998500000000000000', shiftBps: 40 })]);
    await h.filler.stop();
    const bad = await harness({ hook: async () => ({ decline: 'PRICE_MOVED', midE18: 0n, shiftBps: 40 }) });
    await consent(bad);
    const [decline] = bad.sent('ticket.decline');
    expect(decline).toMatchObject({ reason: 'PRICE_MOVED' });
    expect(decline).not.toHaveProperty('midE18');
    expect(decline).not.toHaveProperty('shiftBps');
    await bad.filler.stop();
  });

  test('a plain "decline" is OTHER', async () => {
    const h = await harness({ hook: async () => 'decline' });
    await consent(h);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'OTHER' })]);
    await h.filler.stop();
  });

  test('a hook that does not answer: decline OTHER before acceptBy (T-21)', async () => {
    const h = await harness({ hook: () => new Promise(() => undefined) });
    const offer = h.offerFrame();
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    expect(h.sent('ticket.decline')).toHaveLength(0);
    h.clock.advance(5_000 - 250);
    await settle();
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'OTHER', detail: 'the hook did not answer before acceptBy' })]);
    expect(h.clock.now()).toBeLessThan(offer.acceptBy);
    await h.filler.stop();
  });

  test('a hook that throws: decline OTHER', async () => {
    const h = await harness({ hook: async () => Promise.reject(new Error('boom')) });
    await consent(h);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'OTHER', detail: 'the hook failed' })]);
    await h.filler.stop();
  });

  test('the kill-switch declines PAUSED without asking the hook', async () => {
    const h = await harness();
    h.store.setOverrides({ paused: true });
    await consent(h);
    expect(h.hookCalls).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'PAUSED' })]);
    await h.filler.stop();
  });

  test('the hook answers after acceptBy: nothing is sent, the attempt ends', async () => {
    let release: (d: TicketOfferDecision) => void = () => undefined;
    const h = await harness({ hook: () => new Promise((resolve) => (release = resolve)) });
    const offer = h.offerFrame({ acceptBy: h.clock.now() + 100 });
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    h.clock.advance(101);
    release('accept');
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(0);
    expect(h.sent('ticket.decline').filter((d) => d.detail !== 'the hook did not answer before acceptBy')).toHaveLength(0);
    expect((await h.record())!.state).toBe('declined');
    await h.filler.stop();
  });

  test('an offer signed by another key than the pinned filler-gateway is dropped: no hook, no intent', async () => {
    const h = await harness();
    h.socket.receive(h.impostor.frame(h.offerFrame()));
    await settle();
    expect(h.hookCalls).toHaveLength(0);
    expect(h.sent('ticket.intent')).toHaveLength(0);
    expect(await h.record()).toBeUndefined();
    await h.filler.stop();
  });

  test('a message key that cannot sign the consent: decline OTHER, not silence', async () => {
    // Fails on the consent only, so the login and the envelopes still go out.
    const broken: typeof quote = {
      address: quote.address,
      signTypedData: async (input) => (input.primaryType === 'TicketIntent' ? Promise.reject(new Error('KMS unavailable')) : quote.signTypedData(input)),
    };
    const h = await harness({ messageSigner: broken });
    await consent(h);
    expect(h.sent('ticket.intent')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'OTHER', detail: 'the consent could not be signed' })]);
    await h.filler.stop();
  });

  test('a frame for an attempt whose worker is busy is not dropped: the worker takes the next step after', async () => {
    let release: (d: TicketOfferDecision) => void = () => undefined;
    const h = await harness({ hook: () => new Promise((resolve) => (release = resolve)) });
    const offer = h.offerFrame();
    h.socket.receive(h.gateway.frame(offer));
    await settle();
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    expect((await h.record())!.state).toBe('checking');
    release('accept');
    await settle();
    // The issued ticket had no consent behind it: refused once the worker came back to it, never left in `checking`.
    expect(await h.record()).toMatchObject({ state: 'declined', decline: { reason: 'OTHER' } });
    expect(h.sent('ticket.decline')).toHaveLength(1);
    expect(h.sent('ticket.intent')).toHaveLength(0);
    await h.filler.stop();
  });

  test('TICKET_CLOSED for a late intent leaves the state as written', async () => {
    const h = await harness();
    const { intent } = await consent(h);
    h.socket.receive(h.gateway.frame({ type: 'error', fillerId: FILLER, re: intent!.id, code: 'TICKET_CLOSED', message: 'intent after acceptBy' }));
    await settle();
    expect((await h.record())!.state).toBe('intent-acked');
    await h.filler.stop();
  });
});

describe('the issued stage: a failed check declines with its code, never a receipt (T-23)', () => {
  type Case = [name: string, reason: string, setup: (h: Harness, offer: ReturnType<Harness['offerFrame']>) => Promise<{ type: string } & Record<string, unknown>>];
  const cases: Case[] = [
    ['ticketSig by a key outside ticketSigners', 'TICKET_SIGNER_UNKNOWN', async (h, offer) => h.issuedFrame(offer, { signer: stranger })],
    ['validUntil differs from the intent', 'TICKET_MISMATCH', async (h, offer) => h.issuedFrame(offer, { ticket: { validUntil: String(BigInt(offer.validUntil) + 1n) } })],
    ['ticket.issued after acceptBy + δ_issue', 'TICKET_ISSUED_LATE', async (h, offer) => {
      h.clock.advance(5_000 + 3_001);
      return h.issuedFrame(offer);
    }],
    ['the escrow is not open', 'ESCROW_NOT_OPEN', async (h, offer) => {
      h.w.src.router(SRC_ROUTER).intents.clear();
      return h.issuedFrame(offer);
    }],
    ['refundAfter − fillDeadline below the filler window', 'PROOF_WINDOW_TOO_SHORT', async (h, offer) => {
      h.w.src.router(SRC_ROUTER).intents.get(h.w.orderHash)!.refundAfter = BigInt(h.w.order.fillDeadline) + 100n;
      return h.issuedFrame(offer);
    }],
    ['every source RPC down (N-12)', 'ESCROW_NOT_OPEN', async (h, offer) => {
      h.w.src.down = true;
      return h.issuedFrame(offer);
    }],
    ['a Canton-form ticket without canton configured (CAN-1867)', 'OTHER', async (h, offer) => ({ type: 'ticket.issued', fillerId: FILLER, form: 'canton', orderHash: h.w.orderHash, attempt: 0, deliveryOrderCid: '00ab', validUntil: offer.validUntil })],
  ];

  test.each(cases)('%s → %s', async (_name, reason, make) => {
    const h = await harness();
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await make(h, offer)));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ orderHash: h.w.orderHash, attempt: 0, reason })]);
    expect(await h.record()).toMatchObject({ state: 'declined', decline: { reason } });
    expect(h.events.events).toContainEqual({ type: 'declined', orderHash: h.w.orderHash, attempt: 0, reason });
    await h.filler.stop();
  });

  test('a ticket.issued with no offer in the store is declined, not receipted', async () => {
    const h = await harness();
    h.socket.receive(h.gateway.frame(await h.issuedFrame(h.offerFrame())));
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'OTHER' })]);
    await h.filler.stop();
  });
});

describe('ticket.expired, order.settled, penalty.applied', () => {
  test.each([
    ['FILLED', 'FILLED'],
    ['NO_SHOW', 'NO_SHOW'],
    ['NO_SHOW_UNCONFIRMED', 'NO_SHOW_UNCONFIRMED'],
    ['EXEMPT', 'EXEMPT'],
    ['SOMETHING_NEW', 'OTHER'],
  ])('result %s is stored and reported as %s; no penalty event from it', async (result, reported) => {
    const h = await harness();
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    h.socket.receive(h.gateway.frame({ type: 'ticket.expired', fillerId: FILLER, orderHash: h.w.orderHash, attempt: 0, result, ...(result === 'EXEMPT' ? { exemptReason: 'GATEWAY_FAULT' } : {}) }));
    await settle();
    expect(await h.record()).toMatchObject({ state: 'expired', expired: { result } });
    expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'ticket.expired', detail: expect.objectContaining({ result: reported }) }));
    expect(h.events.events.some((e) => e.type === 'penalty')).toBe(false);
    await h.filler.stop();
  });

  test('one attempt per order: after ticket.expired a later attempt of the same order is declined as stale, without the hook', async () => {
    const h = await harness();
    await consent(h);
    h.socket.receive(h.gateway.frame({ type: 'ticket.expired', fillerId: FILLER, orderHash: h.w.orderHash, attempt: 0, result: 'NO_SHOW' }));
    await settle();
    const calls = h.hookCalls.length;
    h.socket.receive(h.gateway.frame(h.offerFrame({ id: 'g-offer-2', attempt: 1, acceptBy: h.clock.now() + 5_000 })));
    await settle();
    expect(h.hookCalls).toHaveLength(calls);
    expect(h.sent('ticket.intent').filter((i) => i.attempt === 1)).toHaveLength(0);
    expect(h.sent('ticket.decline')).toContainEqual(expect.objectContaining({ attempt: 1, reason: 'OTHER', detail: expect.stringContaining('stale') }));
    expect(await h.record(1)).toMatchObject({ state: 'declined' });
    await h.filler.stop();
  });

  test('penalty.applied and order.settled become the penalty and settled events', async () => {
    const h = await harness();
    h.socket.receive(h.gateway.frame({ type: 'penalty.applied', fillerId: FILLER, violationId: 'v-1', code: 'NO_SHOW', step: 'RECORDED', details: {} }));
    h.socket.receive(h.gateway.frame({ type: 'order.settled', fillerId: FILLER, orderHash: h.w.orderHash, payout: '100', fee: '5', penaltyWithheld: '0', txRef: `0x${'77'.repeat(32)}` }));
    await settle();
    expect(h.events.events).toContainEqual({ type: 'penalty', violationId: 'v-1', code: 'NO_SHOW', step: 'RECORDED' });
    expect(h.events.events).toContainEqual({ type: 'settled', orderHash: h.w.orderHash, payout: '100', penaltyWithheld: '0', txRef: `0x${'77'.repeat(32)}` });
    await h.filler.stop();
  });
});

describe('a restart loses no ticket and sends nothing twice', () => {
  /** Writes `record` as a crashed replica left it, then starts a fresh filler on the same store. */
  async function restartWith(make: (h: Harness) => Promise<Partial<TicketRecord>>) {
    const clock = new FakeClock();
    const store = new InMemoryFillerStore(clock);
    const chains = world(clock);
    const first = await harness({ clock, store, chains });
    const partial = await make(first);
    await first.filler.stop();
    await store.withOrder(chains.orderHash, async (tx) => tx.putTicket({ orderHash: chains.orderHash, attempt: 0, updatedAtMs: clock.now(), state: 'offered', ...partial } as TicketRecord));
    const second = await harness({ clock, store, chains });
    await settle();
    return second;
  }

  test('OFFERED (the hook never answered): the offer is decided again', async () => {
    const h = await restartWith(async (h1) => ({ state: 'offered', offer: h1.gateway.frame(h1.offerFrame()) as unknown as TicketOffer }));
    expect(h.sent('ticket.intent')).toHaveLength(1);
    await h.filler.stop();
  });

  test('INTENT_SENT, never handed over: the same signed consent goes out, under a fresh envelope', async () => {
    let intent: Record<string, unknown> | undefined;
    const h = await restartWith(async (h1) => {
      const { offer, intent: sent } = await consent(h1);
      intent = sent;
      return { state: 'intent-sent', offer: offer as unknown as TicketOffer, intent: sent as never };
    });
    const [again] = h.sent('ticket.intent');
    expect(h.sent('ticket.intent')).toHaveLength(1);
    expect(contentOf(again!)).toEqual(contentOf(intent!));
    expect(recoverAddress(hashFillerMessage(again!), again!.msgSig as Hex)).toBe(quote.address.toLowerCase());
    await h.filler.stop();
  });

  test('CHECKING (the checks were interrupted): checked again, receipted once', async () => {
    const h = await restartWith(async (h1) => {
      const offer = h1.offerFrame();
      const issued = await h1.issuedFrame(offer);
      return { state: 'checking', offer: offer as unknown as TicketOffer, issued: issued as never, issuedAtMs: h1.clock.now(), intent: { type: 'ticket.intent', id: 'x', fillerId: FILLER, sentAt: h1.clock.now(), msgSig: '0x', orderHash: h1.w.orderHash, attempt: 0, validFrom: offer.validFrom, validUntil: offer.validUntil, deliveryKey: fill.address.toLowerCase() as Hex, repayTo: repayToFromEvm(fill.address), sig: '0x' } };
    });
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect((await h.record())!.state).toBe('receipted');
    await h.filler.stop();
  });

  test('CHECKING without a recorded arrival of ticket.issued: refused as unverifiable, never receipted', async () => {
    const h = await restartWith(async (h1) => {
      const offer = h1.offerFrame();
      const issued = await h1.issuedFrame(offer);
      return { state: 'checking', offer: offer as unknown as TicketOffer, issued: issued as never, intent: { type: 'ticket.intent', id: 'x', fillerId: FILLER, sentAt: h1.clock.now(), msgSig: '0x', orderHash: h1.w.orderHash, attempt: 0, validFrom: offer.validFrom, validUntil: offer.validUntil, deliveryKey: fill.address.toLowerCase() as Hex, repayTo: repayToFromEvm(fill.address), sig: '0x' } };
    });
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'TICKET_ISSUED_LATE', detail: expect.stringMatching(/unverifiable/) })]);
    await h.filler.stop();
  });

  test('RECEIPTED but not handed over: the stored receipt is sent, not a new one', async () => {
    const receipt = { type: 'ticket.receipt', id: 'stored-receipt', orderHash: '', attempt: 0, ticketHash: `0x${'01'.repeat(32)}`, ticketSigHash: `0x${'02'.repeat(32)}`, sig: `0x${'03'.repeat(65)}` };
    const h = await restartWith(async (h1) => {
      const offer = h1.offerFrame();
      return { state: 'receipted', offer: offer as unknown as TicketOffer, issued: (await h1.issuedFrame(offer)) as never, receipt: { ...receipt, orderHash: h1.w.orderHash } as never };
    });
    // The stored receipt's content and inner sig, under a fresh envelope (§3.4: no reused id, no stale sentAt).
    const [again] = h.sent('ticket.receipt');
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(contentOf(again!)).toEqual({ type: 'ticket.receipt', orderHash: h.w.orderHash, attempt: 0, ticketHash: receipt.ticketHash, ticketSigHash: receipt.ticketSigHash, sig: receipt.sig });
    expect(again!.id).not.toBe('stored-receipt');
    expect(recoverAddress(hashFillerMessage(again!), again!.msgSig as Hex)).toBe(quote.address.toLowerCase());
    expect(await h.record()).toMatchObject({ receipt: { id: again!.id }, sentAtMs: expect.any(Number) });
    await h.filler.stop();
  });

  test('RECEIPTED, not handed over, less than sendGuard left: no receipt, a TICKET_TTL_TOO_SHORT decline instead', async () => {
    const h = await restartWith(async (h1) => {
      const offer = h1.offerFrame({ validUntil: String(h1.w.nowS + 20n) });
      return { state: 'receipted', offer: offer as unknown as TicketOffer, issued: (await h1.issuedFrame(offer)) as never, receipt: { type: 'ticket.receipt', id: 'late', orderHash: h1.w.orderHash, attempt: 0 } as never };
    });
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'TICKET_TTL_TOO_SHORT' })]);
    expect(await h.record()).toMatchObject({ state: 'declined' });
    await h.filler.stop();
  });

  test('RECEIPTED and handed over: nothing is sent again', async () => {
    const h = await restartWith(async (h1) => {
      const offer = h1.offerFrame();
      return { state: 'receipted', sentAtMs: h1.clock.now(), offer: offer as unknown as TicketOffer, issued: (await h1.issuedFrame(offer)) as never, receipt: { type: 'ticket.receipt', id: 'r', orderHash: h1.w.orderHash, attempt: 0 } as never };
    });
    expect(h.sent('ticket.receipt')).toHaveLength(0);
    expect(h.sent('ticket.decline')).toHaveLength(0);
    await h.filler.stop();
  });

  test('DECLINED but not handed over: the stored decline is sent while acceptBy lasts', async () => {
    const h = await restartWith(async (h1) => ({
      state: 'declined',
      offer: h1.offerFrame() as unknown as TicketOffer,
      decline: { type: 'ticket.decline', id: 'stored-decline', orderHash: h1.w.orderHash, attempt: 0, reason: 'RISK_LIMIT' } as never,
    }));
    expect(h.sent('ticket.decline')).toEqual([expect.objectContaining({ reason: 'RISK_LIMIT', fillerId: FILLER, msgSig: expect.any(String) })]);
    expect(h.sent('ticket.decline')[0]!.id).not.toBe('stored-decline');
    expect(await h.store.listOpenOrders()).toEqual([]);
    await h.filler.stop();
  });

  test('DECLINED, not handed over, deadline passed: nothing is sent and the order is closed', async () => {
    const h = await restartWith(async (h1) => ({
      state: 'declined',
      offer: h1.offerFrame({ acceptBy: h1.clock.now() - 1 }) as unknown as TicketOffer,
      decline: { type: 'ticket.decline', id: 'too-late', orderHash: h1.w.orderHash, attempt: 0, reason: 'OTHER' } as never,
    }));
    expect(h.sent('ticket.decline')).toHaveLength(0);
    expect(await h.record()).toMatchObject({ unsent: true });
    expect(await h.store.listOpenOrders()).toEqual([]);
    await h.filler.stop();
  });
});

// Review F-1 (sdk#58): a stored message cannot go out again as the same bytes — the gateway refuses
// a reused id (REPLAYED_MESSAGE) and a stale sentAt (STALE_MESSAGE), protocol §3.4.
describe('a receipt whose answer was lost is sent again under a fresh envelope (§3.4, §6)', () => {
  async function receiptedDesk(submit: (request: { action: string; message: Record<string, unknown> }) => Promise<unknown>) {
    const clock = new FakeClock();
    const store = new InMemoryFillerStore(clock);
    const w = world(clock);
    const seal = createSealer({ fillerId: FILLER, messageSigner: quote, clock });
    const calls: Record<string, unknown>[] = [];
    let n = 0;
    const protocol = {
      seal,
      submitTicket: async (request: { action: string; message: Record<string, unknown> }) => {
        calls.push(request.message);
        return submit(request);
      },
    } as unknown as FillerProtocolClient;
    const desk = new TicketDesk({
      store, protocol, verifier: {} as TicketVerifier,
      chains: { get: () => ({ config: { sendGuardSec: 30 } }) } as unknown as FillerChains,
      fillSigners: { 'eip155:56': fill, 'eip155:1': fill }, fillerId: FILLER, messageSigner: quote, clock, logger: createRecordingLogger(), events: createRecordingEventSink(),
      nextId: () => `id-${++n}`, onTicketOffer: () => undefined, offerReplyMarginMs: 250,
    });
    const validUntil = String(w.nowS + 300n);
    const offer = { type: 'ticket.offer', id: 'g-offer', fillerId: FILLER, sentAt: clock.now(), sig: '0x', orderHash: w.orderHash, attempt: 0, order: w.order, amountOut: '99', validFrom: String(w.nowS), validUntil, acceptBy: clock.now() + 5_000 };
    const issued = { type: 'ticket.issued', form: 'evm', orderHash: w.orderHash, attempt: 0, ticket: { validUntil } };
    const receipt = await seal({ type: 'ticket.receipt', id: 'stored-receipt', orderHash: w.orderHash, attempt: 0, ticketHash: `0x${'01'.repeat(32)}`, ticketSigHash: `0x${'02'.repeat(32)}`, sig: `0x${'03'.repeat(65)}` } as never);
    await store.withOrder(w.orderHash, (tx) => tx.putTicket({ orderHash: w.orderHash, attempt: 0, state: 'receipted', offer, issued, receipt, updatedAtMs: clock.now() } as never));
    const record = () => store.withOrder(w.orderHash, (tx) => tx.getTicket(0));
    return { clock, desk, w, calls, record, receipt: receipt as unknown as Record<string, unknown> };
  }

  test('the answer is lost: the resend carries a new id and sentAt, the same receipt and inner sig, and is delivered', async () => {
    let first = true;
    const h = await receiptedDesk(async () => {
      if (first) {
        first = false;
        throw new Error('socket hang up'); // the gateway may well hold it: the answer never came
      }
      return 'rest';
    });
    await h.desk.work(h.w.orderHash, 0);
    expect(h.calls).toHaveLength(1);
    expect((await h.record())!.sentAtMs).toBeUndefined();
    h.clock.advance(1_000);
    await settle();
    expect(h.calls).toHaveLength(2);
    const [a, b] = h.calls;
    expect(contentOf(a!)).toEqual(contentOf(h.receipt));
    expect(contentOf(b!)).toEqual(contentOf(h.receipt));
    expect(new Set([h.receipt.id, a!.id, b!.id]).size).toBe(3);
    expect(b!.sentAt).toBeGreaterThan(a!.sentAt as number);
    for (const m of [a!, b!]) expect(recoverAddress(hashFillerMessage(m), m.msgSig as Hex)).toBe(quote.address.toLowerCase());
    expect(await h.record()).toMatchObject({ state: 'receipted', receipt: { id: b!.id }, sentAtMs: expect.any(Number) });
  });

  test('REPLAYED_MESSAGE on its own id: the gateway holds the receipt — delivered, never declined', async () => {
    const h = await harness();
    h.answer.receipt = () => ({ status: 409, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'REPLAYED_MESSAGE', message: 'id already accepted' }) });
    const { offer } = await consent(h);
    h.socket.receive(h.gateway.frame(await h.issuedFrame(offer)));
    await settle();
    h.clock.advance(60_000);
    await settle();
    expect(h.sent('ticket.receipt')).toHaveLength(1);
    expect(await h.record()).toMatchObject({ state: 'receipted', sentAtMs: expect.any(Number) });
    expect((await h.record())!.unsent).toBeUndefined();
    expect(h.stages()).toContain('ticket.receipted');
    await h.filler.stop();
  });
});

describe('no fill without a receipt (T-22): receipted() is the only gate', () => {
  test.each<[TicketState, boolean | 'unsent', boolean]>([
    ['offered', false, false],
    ['intent-sent', false, false],
    ['intent-acked', false, false],
    ['checking', false, false],
    ['declined', true, false],
    ['expired', false, false],
    ['receipted', false, false],
    ['receipted', 'unsent', false],
    ['receipted', true, true],
  ])('%s, handed over: %s → may fill: %s', async (state, handedOver, mayFill) => {
    const clock = new FakeClock();
    const store = new InMemoryFillerStore(clock);
    const logger = createRecordingLogger();
    const events = createRecordingEventSink();
    const desk = new TicketDesk({
      store,
      protocol: new FillerProtocolClient({ store, clock, logger, events, restPollIntervalMs: 2_000, seal: createSealer({ fillerId: FILLER, messageSigner: quote, clock }) }),
      verifier: {} as TicketVerifier,
      chains: {} as FillerChains,
      fillSigners: { 'eip155:56': fill, 'eip155:1': fill },
      fillerId: FILLER,
      messageSigner: quote,
      clock,
      logger,
      events,
      nextId: () => 'id',
      onTicketOffer: () => undefined,
      offerReplyMarginMs: 250,
    });
    const orderHash: Hex = `0x${'ab'.repeat(32)}`;
    await store.withOrder(orderHash, (tx) =>
      tx.putTicket({ orderHash, attempt: 0, state, updatedAtMs: 0, ...(handedOver ? { sentAtMs: 1 } : {}), ...(handedOver === 'unsent' ? { unsent: true as const } : {}), receipt: { type: 'ticket.receipt', id: 'r' } as never }),
    );
    expect((await desk.receipted(orderHash, 0)) !== undefined).toBe(mayFill);
  });
});

// BUG-1915: after stop() no sweep, retry, approve, fill or ticket POST of the filler runs, and start() never resurrects it.
describe('BUG-1915: the lifecycle of createFiller()', () => {
  test('BUG-1915 stop() during the finality probe: start() rejects FillerStoppedError and starts no sweep or session', async () => {
    const clock = new FakeClock();
    const w = world(clock);
    let releaseProbe!: () => void;
    const probe = new Promise<void>((resolve) => (releaseProbe = resolve));
    const dst: EvmRpc = {
      label: 'held-probe',
      request: async <T,>(request: EvmRpcRequest): Promise<T> => {
        if (request.method === 'eth_getBlockByNumber' && request.params?.[0] === 'finalized') await probe;
        return w.dst.request<T>(request);
      },
    };
    const ws = createFakeWebSocketFactory();
    const store = new InMemoryFillerStore(clock);
    const sweeps = jest.spyOn(store, 'listOpenOrders');
    const filler = createFiller({
      gatewayUrl: 'wss://filler-gateway.example/v1',
      fillerId: FILLER,
      gatewaySigner: createTestGatewaySigner(GATEWAY_KEY, clock).address,
      ticketSigners: [ticketSigner.address],
      quoteSigner: quote,
      fillSigners: { 'eip155:56': fill, 'eip155:1': fill },
      rpc: { 'eip155:56': [w.src], 'eip155:1': [dst] },
      chains: { 'eip155:56': { router: SRC_ROUTER, ...POLICY }, 'eip155:1': { router: DST_ROUTER, ...POLICY, openConfirmations: 'finalized' } },
      tickets: { deltaIssueMs: 3_000 },
      store,
      webSocket: ws.factory,
      fetch: createFakeFetch().fetch,
      clock,
      instanceId: 'replica-1',
    });
    filler.onQuoteRequest(async () => null);
    filler.onReconfirm(async () => false);
    filler.onTicketOffer(async () => 'accept');

    const started = filler.start();
    await settle();
    await filler.stop();
    releaseProbe();

    await expect(started).rejects.toBeInstanceOf(FillerStoppedError);
    await expect(filler.start()).rejects.toBeInstanceOf(FillerStoppedError);
    await settle();
    expect(ws.sockets).toHaveLength(0);
    expect(clock.pending).toBe(0);
    expect(sweeps).not.toHaveBeenCalled();
  });

  test('BUG-1915 start() called again adds no second sweep loop; after stop() it rejects FillerStoppedError and restarts nothing', async () => {
    const h = await harness();
    const timers = h.clock.pending;
    await h.filler.start();
    await h.filler.start();
    expect(h.clock.pending).toBe(timers);
    await h.filler.stop();
    await expect(h.filler.start()).rejects.toBeInstanceOf(FillerStoppedError);
    await settle();
    expect(h.clock.pending).toBe(0);
  });

  test('BUG-1915 an offer the hook accepts only after stop() posts no intent', async () => {
    let answer!: (decision: 'accept') => void;
    const h = await harness({ hook: () => new Promise((resolve) => (answer = resolve)) });
    h.socket.receive(h.gateway.frame(h.offerFrame()));
    await settle();
    expect(h.hookCalls).toHaveLength(1);
    await h.filler.stop();
    answer('accept');
    await settle();
    h.clock.advance(5_000);
    await settle();
    expect(h.sent('ticket.intent')).toEqual([]);
    expect(h.clock.pending).toBe(0);
  });

  test('BUG-1915 stop() while the Settler and delivery sweeps run leaves no timer behind', async () => {
    const h = await harness();
    h.clock.advance(60_000);
    const stopped = h.filler.stop();
    await stopped;
    await settle();
    expect(h.clock.pending).toBe(0);
  });

  test('BUG-1915 a refused ticket POST is not sent again after stop()', async () => {
    const h = await harness();
    h.answer.intent = () => ({ status: 500, body: h.gateway.frame({ type: 'error', fillerId: FILLER, code: 'INTERNAL', message: 'refused' }) });
    h.socket.receive(h.gateway.frame(h.offerFrame()));
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(1);
    await h.filler.stop();
    expect(h.clock.pending).toBe(0);
    h.clock.advance(5_000);
    await settle();
    expect(h.sent('ticket.intent')).toHaveLength(1);
    expect(h.clock.pending).toBe(0);
  });
});
