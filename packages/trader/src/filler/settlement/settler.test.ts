import { CANCORE_ROUTER_ABI, fillerIdHash, repayToFromEvm, type AttestationEvm, type FillProofJson, type Hex, type OrderJson, type TicketJson } from '@cancore/contracts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { FillerChains, hashFillProof, hashOrder, type ChainConfig, type OpenDepth } from '../chain';
import { decodeParams, encodeFunctionCall, entryOf, type AbiEntry } from '../chain/abi';
import { ChainReadError } from '../chain/client';
import { RouterReader } from '../chain/router';
import { DEFAULT_DELIVERY, Executor } from '../delivery/executor';
import { LeaseLostError, TransactionDriver } from '../delivery/transactions';
import type { StageEvent } from '../events';
import type { Delivery, FillerProtocolClient, FrameHandler } from '../protocol/client';
import type { EvmRpcRequest } from '../rpc';
import { type FillRecord, PROOF_AFTER_REFUND_MS, type SettlementRecord, type TicketRecord } from '../store';
import { addressOfPublicKey } from '../signer';
import { createRecordingEventSink, createRecordingLogger, createTestFillSigner, FakeChain, FakeClock, InMemoryFillerStore } from '../testing';
import { fillProofOf } from './attestations';
import { recoverRecordedSettle, recoverSettleCall } from './send-settle';
import { Settler, SettleError } from './settler';
import { signRsv } from '../testing/fakes';

const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ATTESTOR_KEYS: Hex[] = [
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
];
const OUTSIDER: Hex = '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356';
const SRC_ROUTER: Hex = '0x5656565656565656565656565656565656565656';
const INPUT: Hex = '0x0000000000000000000000000000000000000056';
const FILLER = 'acme-1';
const SRC = 'eip155:56' as const;

const fillSigner = createTestFillSigner(FILL_KEY);
const POLICY: ChainConfig = { router: SRC_ROUTER, openConfirmations: 1, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 0n };

const flush = async () => {
  for (let i = 0; i < 80; i++) await new Promise((resolve) => setImmediate(resolve));
};
const addressOf = (key: Hex): Hex => addressOfPublicKey(secp256k1.getPublicKey(hexToBytes(key.slice(2)), false));
const sign = (key: Hex, digest: Hex): AttestationEvm => ({ signer: addressOf(key), signature: signRsv(hexToBytes(digest.slice(2)), hexToBytes(key.slice(2))) });
const ascending = (entries: AttestationEvm[]) => [...entries].sort((a, b) => (a.signer < b.signer ? -1 : 1));

/** A BSC → Ethereum order this filler delivered (fill confirmed), its escrow open on the fake BSC router, attestor set 1 of 2-of-3. */
async function world(options: { refundAfterS?: number; proofWindowS?: bigint; fillConfirmations?: number; openConfirmations?: OpenDepth } = {}) {
  const clock = new FakeClock();
  const nowS = BigInt(Math.floor(clock.now() / 1000));
  const src = new FakeChain(56n, 'bsc');
  src.setTimestamp(src.head, nowS);
  src.blockTime = 1n;
  const store = new InMemoryFillerStore(clock);
  const order: OrderJson = {
    user: '0x2222222222222222222222222222222222222222',
    originChainId: '56',
    inputToken: INPUT,
    inputAmount: '105',
    destination: `0x${'00'.repeat(31)}01`,
    outputAsset: `0x${'00'.repeat(12)}${'aa'.repeat(20)}`,
    minReceived: '99',
    recipient: `0x${'00'.repeat(12)}${'0b'.repeat(20)}`,
    createdAt: String(nowS - 600n),
    fillDeadline: String(nowS + 3_600n),
    feeBps: '500',
    fillerId: fillerIdHash(FILLER),
  };
  const orderHash = hashOrder(order, { chainId: 56n, router: SRC_ROUTER });
  const router = src.router(SRC_ROUTER);
  const refundAfter = nowS + BigInt(options.refundAfterS ?? 2_700);
  router.openIntent(orderHash, { refundAfter, openedAt: nowS - 500n });
  router.attestationSetFor.set(orderHash.toLowerCase(), 1);
  router.attestorSets.set(1, { members: ascending(ATTESTOR_KEYS.map((k) => ({ signer: addressOf(k), signature: '0x' }))).map((a) => a.signer), threshold: 2, activeFrom: 0n, retiredAt: 0n });
  router.proofWindow.set(order.destination.toLowerCase(), options.proofWindowS ?? 2_700n);
  src.token(INPUT).setBalance(SRC_ROUTER, 1_000n);

  const repayTo = repayToFromEvm(fillSigner.address);
  const ticket: TicketJson = { orderHash, fillerId: fillerIdHash(FILLER), deliveryKey: `0x${'dd'.repeat(20)}`, repayTo, attempt: 0, validFrom: String(nowS - 400n), validUntil: String(nowS - 100n) };
  const filledAt = nowS - 200n;
  const fill: FillRecord = {
    orderHash,
    attempt: 0,
    chain: 'eip155:1',
    txRef: `0x${'cc'.repeat(32)}`,
    amount: '100',
    received: '100',
    state: 'confirmed',
    inclusion: { blockNumber: '500', blockHash: `0x${'bb'.repeat(32)}`, header: { timestamp: `0x${filledAt.toString(16)}` }, receipt: {}, seenAtMs: clock.now() },
    updatedAtMs: clock.now(),
  };
  await store.withOrder(orderHash, async (tx) => {
    await tx.putTicket({
      orderHash,
      attempt: 0,
      state: 'filled',
      offer: { type: 'ticket.offer', orderHash, attempt: 0, order, amountOut: '100', validFrom: ticket.validFrom, validUntil: ticket.validUntil } as never,
      issued: { type: 'ticket.issued', form: 'evm', orderHash, attempt: 0, ticket, ticketSig: '0x' } as never,
      updatedAtMs: clock.now(),
    } as TicketRecord);
    await tx.putFill(fill);
  });

  const proof: FillProofJson = {
    kind: 1,
    orderHash,
    destination: order.destination,
    fillRef: fill.txRef as Hex,
    recipient: order.recipient,
    outputAsset: order.outputAsset,
    amountDelivered: '100',
    filledAt: filledAt.toString(),
    fillerId: fillerIdHash(FILLER),
    repayTo,
    attempt: 0,
    setId: 1,
  };
  const digestOf = (p: FillProofJson) => hashFillProof(fillProofOf(p), { chainId: 56n, router: SRC_ROUTER });
  let frameIds = 0;
  /** A `settle.attestations` as filler-gateway would deliver it (its envelope is verified upstream, by the protocol client). */
  const delivery = (overrides: { proof?: FillProofJson; signatures?: AttestationEvm[]; setId?: number } = {}, channel: 'ws' | 'rest' = 'ws'): Delivery => {
    const p = overrides.proof ?? proof;
    const frame = {
      type: 'settle.attestations',
      id: `att-${frameIds++}`,
      fillerId: FILLER,
      sentAt: clock.now(),
      orderHash,
      attempt: 0,
      sourceChainId: SRC,
      proof: { ...p, setId: overrides.setId ?? p.setId },
      signatures: overrides.signatures ?? ascending(ATTESTOR_KEYS.map((k) => sign(k, digestOf(p)))),
      setId: overrides.setId ?? p.setId,
      threshold: 2,
      refundAfter: refundAfter.toString(),
      sig: `0x${'00'.repeat(65)}`,
    };
    const raw = utf8ToBytes(JSON.stringify(frame));
    return { frame: frame as never, raw, id: `0x${bytesToHex(keccak_256(raw))}`, channel, firstSeen: true };
  };

  const events = createRecordingEventSink();
  const logger = createRecordingLogger();
  const chains = new FillerChains({ [SRC]: [src] }, { [SRC]: { ...POLICY, ...(options.fillConfirmations !== undefined ? { fillConfirmations: options.fillConfirmations } : {}), ...(options.openConfirmations !== undefined ? { openConfirmations: options.openConfirmations } : {}) } }, logger);
  const signer = { ...fillSigner, signTransaction: jest.fn(fillSigner.signTransaction.bind(fillSigner)) };
  const executor = new Executor({ store, chains, fillSigners: { [SRC]: signer }, fillerId: FILLER, receipted: async () => undefined, instanceId: 'r1', clock, logger, events, delivery: { pollIntervalMs: 1_000 } });
  const handlers = new Map<string, FrameHandler>();
  const ready: { next?: Delivery } = {};
  const pulls: Hex[] = [];
  const protocol = {
    on: (type: string, handler: FrameHandler) => void handlers.set(type, handler),
    onLogin: () => undefined,
    pullAttestations: async (hash: Hex) => {
      pulls.push(hash);
      const next = ready.next;
      if (!next) return false;
      await handlers.get('settle.attestations')!(next);
      return true;
    },
    peekAttestations: async () => (ready.next ? { frame: ready.next.frame, raw: ready.next.raw, id: ready.next.id } : undefined),
  } as unknown as FillerProtocolClient;
  const settler = new Settler({ store, chains, executor, protocol, fillerId: FILLER, instanceId: 'r1', clock, logger, events, settlement: { pullIntervalMs: 5_000 } });
  settler.register();

  const tick = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) {
      clock.advance(Math.min(1_000, left));
      const target = BigInt(Math.floor(clock.now() / 1000));
      while (src.timestampOf(src.head) < target) src.mine();
      await flush();
    }
  };
  const push = async (d: Delivery) => {
    await handlers.get('settle.attestations')!(d);
    await flush();
  };
  const settles = () => [...src.mempool.values(), ...src.minedTransactions.values()].filter((t) => t.to === SRC_ROUTER);
  const stages = (stage: string) => events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === stage);
  const settlement = () => store.withOrder(orderHash, (tx) => tx.getSettlement());
  const attestation = () => store.withOrder(orderHash, (tx) => tx.getAttestations(0));
  const restart = (instanceId = 'r2') => {
    settler.stop();
    executor.stop();
    const nextExecutor = new Executor({ store, chains, fillSigners: { [SRC]: signer }, fillerId: FILLER, receipted: async () => undefined, instanceId, clock, logger, events, delivery: { pollIntervalMs: 1_000 } });
    const nextSettler = new Settler({ store, chains, executor: nextExecutor, protocol, fillerId: FILLER, instanceId, clock, logger, events });
    nextSettler.register();
    return { executor: nextExecutor, settler: nextSettler };
  };
  return { clock, src, router, store, order, orderHash, proof, digestOf, delivery, events, logger, chains, executor, settler, handlers, ready, pulls, tick, push, settles, stages, settlement, attestation, refundAfter, repayTo, restart, signer };
}

const payee = (w: Awaited<ReturnType<typeof world>>) => w.src.token(INPUT).balances.get(`0x${w.repayTo.slice(26)}`) ?? 0n;

describe('settle from settle.attestations (T-33, T-34)', () => {
  test('pushed set: the lowest k signers, ascending, after eth_call; settle pays repayTo; attested and confirmed', async () => {
    const w = await world();
    await w.push(w.delivery());
    const [tx] = w.settles();
    expect(tx).toBeDefined();
    expect(tx!.from).toBe(fillSigner.address.toLowerCase());
    const sent = w.stages('settle.sent')[0]!;
    const k = ascending(ATTESTOR_KEYS.map((key) => sign(key, w.digestOf(w.proof)))).slice(0, 2);
    expect(sent.detail!.signers).toBe(k.map((x) => x.signer).join(','));
    expect(w.events.events.find((e) => e.type === 'attested')).toMatchObject({ orderHash: w.orderHash, attempt: 0, setId: 1, threshold: 2, signers: k.map((x) => x.signer) });
    expect(await w.attestation()).toMatchObject({ verified: true, channel: 'ws' });
    expect(await w.settlement()).toMatchObject({ state: 'sent', txHash: tx!.hash, chain: SRC });
    expect(w.src.calls.some((c) => c.method === 'eth_call' && String((c.params![0] as { data: string }).data).startsWith(tx!.data.slice(0, 10)))).toBe(true);

    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: tx!.hash });
    expect(w.stages('settle.confirmed')).toHaveLength(1);
    expect(payee(w)).toBe(100n); // 105 × 10⁴ / (10⁴ + 500)
    expect(w.router.intents.get(w.orderHash.toLowerCase())!.status).toBe(2);
  });

  test('the same set on both channels: kept once, one settle', async () => {
    const w = await world();
    await w.push(w.delivery({}, 'ws'));
    await w.push(w.delivery({}, 'rest'));
    expect(w.settles()).toHaveLength(1);
    expect(w.stages('attestations.received')).toHaveLength(1);
  });

  test('pulled: GET /v1/filler/attestations/{orderHash} for a confirmed fill without a settlement, every pullIntervalMs until ready', async () => {
    const w = await world();
    w.settler.start();
    await flush();
    expect(w.pulls).toEqual([w.orderHash]);
    expect(w.settles()).toHaveLength(0);
    w.ready.next = w.delivery({}, 'rest');
    await w.tick(5_000);
    expect(w.settles()).toHaveLength(1);
    expect(await w.attestation()).toMatchObject({ channel: 'rest', verified: true });
    w.settler.stop();
  });

  test('selfSettle sends once and answers the same hash again', async () => {
    const w = await world();
    w.ready.next = w.delivery({}, 'rest');
    const { txHash } = await w.settler.selfSettle(w.orderHash);
    expect(w.settles().map((t) => t.hash)).toEqual([txHash]);
    await expect(w.settler.selfSettle(w.orderHash)).resolves.toEqual({ txHash });
  });

  test('selfSettle with nothing at filler-gateway yet: not-ready, nothing sent', async () => {
    const w = await world();
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'not-ready' });
    expect(w.settles()).toHaveLength(0);
  });

  test('order.settled: the settled event, the settlement closed', async () => {
    const w = await world();
    const frame = { type: 'order.settled', orderHash: w.orderHash, payout: '100', fee: '5', penaltyWithheld: '0', txRef: `0x${'77'.repeat(32)}` };
    await w.handlers.get('order.settled')!({ frame: frame as never, raw: new Uint8Array(), id: '0x01', channel: 'ws', firstSeen: true });
    expect(w.events.events.filter((e) => e.type === 'settled')).toEqual([{ type: 'settled', orderHash: w.orderHash, payout: '100', penaltyWithheld: '0', txRef: frame.txRef }]);
    expect(await w.settlement()).toMatchObject({ state: 'settled' });
  });

  test('BUG-1681: order.settled lost — the sweep reads the intent settled and closes the confirmed settle; the order leaves the open orders; a late frame still lands', async () => {
    const w = await world();
    await w.push(w.delivery());
    await w.tick(1_000);
    const [tx] = w.settles();
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: tx!.hash });
    expect(await w.store.listOpenOrders()).toEqual([w.orderHash.toLowerCase()]);

    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'settled', txHash: tx!.hash, reason: 'the intent is settled' });
    expect(await w.store.listOpenOrders()).toEqual([]);
    expect(w.settles()).toHaveLength(1);
    expect(w.events.events.filter((e) => e.type === 'settled')).toEqual([]);

    const frame = { type: 'order.settled', orderHash: w.orderHash, payout: '100', fee: '5', penaltyWithheld: '0', txRef: tx!.hash };
    await w.handlers.get('order.settled')!({ frame: frame as never, raw: new Uint8Array(), id: '0x01', channel: 'ws', firstSeen: true });
    expect(await w.settlement()).toMatchObject({ state: 'settled', txHash: tx!.hash, orderSettled: frame });
    expect(w.events.events.filter((e) => e.type === 'settled')).toHaveLength(1);
  });

  test.each([
    ['Opened (our settle reorged away)', 1],
    ['Refunded', 3],
  ])('BUG-1681: a confirmed settle whose intent reads %s fillConfirmations deep is left confirmed, with one settle-contradicted alert', async (_, status) => {
    const w = await world();
    await w.push(w.delivery());
    await w.tick(1_000);
    w.router.intents.get(w.orderHash.toLowerCase())!.status = status;
    await w.settler.sweep();
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'confirmed' });
    expect(await w.store.listOpenOrders()).toEqual([w.orderHash.toLowerCase()]);
    expect(w.stages('settle.alert').map((e) => e.detail)).toEqual([expect.objectContaining({ kind: 'settle-contradicted', intent: `status ${status}` })]);
  });

  test('BUG-1681: a settle reorged and mined again reads Settled at the head alone: not closed, settle-contradicted; fillConfirmations deep it closes and the alert is re-armed', async () => {
    const w = await world({ fillConfirmations: 3 });
    await w.push(w.delivery());
    await w.tick(10_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed' });
    w.router.intents.get(w.orderHash.toLowerCase())!.statusAtBlock = w.src.head;
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'confirmed' });
    expect(w.stages('settle.alert').map((e) => e.detail)).toEqual([expect.objectContaining({ kind: 'settle-contradicted', intent: 'status 1' })]);
    w.src.mine(2n);
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'settled', reason: 'the intent is settled' });
    expect(await w.store.listOpenOrders()).toEqual([]);
    expect((w.settler as unknown as { alerted: Set<string> }).alerted.has(`${w.orderHash.toLowerCase()}:settle-contradicted`)).toBe(false);
  });
});

describe('signatures: only what settle accepts goes out', () => {
  test('an extra invalid signature (outsider), a revoked member and a duplicate are dropped; k valid remain and settle', async () => {
    const w = await world();
    const digest = w.digestOf(w.proof);
    const [a, b, c] = ATTESTOR_KEYS.map((k) => sign(k, digest));
    w.router.revokedAttestors.add(c!.signer);
    await w.push(w.delivery({ signatures: ascending([a!, b!, c!, sign(OUTSIDER, digest)]) }));
    expect(w.stages('settle.sent')[0]!.detail!.signers).toBe(ascending([a!, b!]).map((x) => x.signer).join(','));
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed' });
  });

  test('fewer than k valid: nothing sent, alert', async () => {
    const w = await world();
    const digest = w.digestOf(w.proof);
    await w.push(w.delivery({ signatures: ascending([sign(ATTESTOR_KEYS[0]!, digest), sign(OUTSIDER, digest)]) }));
    expect(w.settles()).toHaveLength(0);
    expect(w.stages('settle.alert')[0]!.detail).toMatchObject({ kind: 'insufficient-signatures' });
    expect(await w.attestation()).toMatchObject({ verified: false, reason: expect.stringContaining('insufficient-signatures') });
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'insufficient-signatures' });
  });

  test('a proof that is not this filler\'s own fill (another fillRef, another repayTo): divergent, alert, nothing sent', async () => {
    for (const proof of [{ fillRef: `0x${'ee'.repeat(32)}` as Hex }, { repayTo: repayToFromEvm('0x00000000000000000000000000000000000000ee') }]) {
      const w = await world();
      await w.push(w.delivery({ proof: { ...w.proof, ...proof } }));
      expect(w.settles()).toHaveLength(0);
      expect(w.stages('settle.alert')[0]!.detail).toMatchObject({ kind: 'divergent' });
    }
  });

  test('a later set replaces one that failed verification', async () => {
    const w = await world();
    await w.push(w.delivery({ signatures: [sign(ATTESTOR_KEYS[0]!, w.digestOf(w.proof))] }));
    expect(w.settles()).toHaveLength(0);
    await w.push(w.delivery({}, 'rest'));
    expect(w.settles()).toHaveLength(1);
  });

  test.each([
    ['proof.orderHash missing', (f: Record<string, unknown>, p: FillProofJson) => ({ ...f, proof: { ...p, orderHash: undefined } })],
    ['a signature without signer', (f: Record<string, unknown>) => ({ ...f, signatures: [{ signature: '0x00' }] })],
    ['amountDelivered not decimal', (f: Record<string, unknown>, p: FillProofJson) => ({ ...f, proof: { ...p, amountDelivered: 'abc' } })],
    ['refundAfter not decimal', (f: Record<string, unknown>) => ({ ...f, refundAfter: '0x10' })],
    ['proof.destination shorter than bytes32', (f: Record<string, unknown>, p: FillProofJson) => ({ ...f, proof: { ...p, destination: '0x12' } })],
    ['proof.filledAt beyond uint64', (f: Record<string, unknown>, p: FillProofJson) => ({ ...f, proof: { ...p, filledAt: '18446744073709551616' } })],
  ])('BUG-1916: a frame with %s is refused as mismatch with a reason, and the next valid frame settles', async (_, poison) => {
    const w = await world();
    const bad = w.delivery();
    const frame = poison(bad.frame as unknown as Record<string, unknown>, w.proof);
    await w.push({ ...bad, frame: frame as never, raw: utf8ToBytes(JSON.stringify(frame)) });
    expect(w.settles()).toHaveLength(0);
    expect(await w.attestation()).toMatchObject({ verified: false, reason: expect.stringContaining('mismatch') });
    await w.push(w.delivery({}, 'rest'));
    expect(w.settles()).toHaveLength(1);
  });
});

describe('the attestor set of the order (L3)', () => {
  test('setId comes from attestationSetFor(orderHash), not currentSetId: an intent opened before a rotation settles on its old set', async () => {
    const w = await world();
    w.router.currentSetId = 2;
    w.router.attestorSets.set(2, { members: [addressOf(OUTSIDER)], threshold: 1, activeFrom: 0n, retiredAt: 0n });
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(1);
  });

  test('a set other than attestationSetFor(orderHash): mismatch, nothing sent', async () => {
    const w = await world();
    w.router.attestorSets.set(2, { members: w.router.attestorSets.get(1)!.members, threshold: 2, activeFrom: 0n, retiredAt: 0n });
    const proof = { ...w.proof, setId: 2 };
    await w.push(w.delivery({ proof, setId: 2 }));
    expect(w.settles()).toHaveLength(0);
    expect(w.stages('settle.refused')[0]!.detail).toMatchObject({ reason: 'mismatch' });
  });

  test('the set no longer verifies (the intent outlived GRACE): set-not-active, alert, nothing sent', async () => {
    const w = await world();
    w.router.attestorSets.get(1)!.retiredAt = BigInt(Math.floor(w.clock.now() / 1000)) - 10n;
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(w.stages('settle.alert')[0]!.detail).toMatchObject({ kind: 'set-not-active' });
  });
});

describe('eth_call before sending', () => {
  test('a revert is named and nothing is sent', async () => {
    const w = await world();
    // The router's own record says the escrow opened after the delivery: only the router knows it.
    w.router.intents.get(w.orderHash.toLowerCase())!.openedAt = BigInt(Math.floor(w.clock.now() / 1000));
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(w.stages('settle.refused')[0]!.detail).toMatchObject({ reason: 'reverted', error: 'FilledBeforeOpen()' });
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'reverted', detail: 'FilledBeforeOpen()' });
  });

  test('settled by someone else first (IntentNotOpen, status Settled): a success, no error, no alert', async () => {
    const w = await world();
    w.router.intents.get(w.orderHash.toLowerCase())!.status = 2;
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'not-ready' });
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(await w.settlement()).toMatchObject({ state: 'settled' });
    expect(w.stages('settle.alert')).toHaveLength(0);
  });

  test('refunded first (R-5): refunded, alert, nothing sent', async () => {
    const w = await world();
    w.router.intents.get(w.orderHash.toLowerCase())!.status = 3;
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('refunded') });
    expect(w.stages('settle.alert')[0]!.detail).toMatchObject({ kind: 'refunded' });
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toBeInstanceOf(SettleError);
  });
});

describe('BUG-1837: a Canton delivery of unknown outcome refunded before its set was checked', () => {
  /** The world's delivery made Canton-form and left `sent` with no update id: the outcome the executor could not learn. */
  async function cantonUnknown(w: Awaited<ReturnType<typeof world>>, validUntil = BigInt(w.proof.filledAt) + 100n) {
    await w.store.withOrder(w.orderHash, async (tx) => {
      const ticket = (await tx.getTicket(0))!;
      const fill = (await tx.getFill(0))!;
      await tx.putTicket({ ...ticket, issued: { type: 'ticket.issued', form: 'canton', orderHash: w.orderHash, attempt: 0, validUntil: String(validUntil), repayTo: w.repayTo } as never });
      const { received: _received, inclusion: _inclusion, ...rest } = fill;
      await tx.putFill({ ...rest, chain: 'canton:devnet', txRef: '', state: 'sent' });
    });
    w.router.intents.get(w.orderHash.toLowerCase())!.status = 3;
  }
  const attested = (w: Awaited<ReturnType<typeof world>>) => w.events.events.filter((e) => e.type === 'attested');

  test('BUG-1837-SDK-01: a set pushed after the refund closed the settlement is still checked: verified and attested, nothing sent', async () => {
    const w = await world();
    await cantonUnknown(w);
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('refunded') });
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(await w.attestation()).toMatchObject({ verified: true });
    expect(attested(w)).toHaveLength(1);
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'refunded' });
  });

  test('BUG-1837-SDK-02: after the refund every sweep pulls and checks the set until the check ends: a pull with no set and a failed chain read are retried', async () => {
    const w = await world();
    await cantonUnknown(w);
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('refunded') });
    await w.settler.sweep();
    expect(w.pulls).toEqual([w.orderHash]);
    w.ready.next = w.delivery({}, 'rest');
    const read = jest.spyOn(RouterReader.prototype, 'attestationSetFor').mockRejectedValueOnce(new Error('connection lost'));
    await w.settler.sweep();
    await flush();
    read.mockRestore();
    expect(w.pulls).toHaveLength(2);
    expect(await w.attestation()).toMatchObject({ verified: false });
    expect((await w.attestation())?.reason).toBeUndefined();
    await w.settler.sweep();
    await flush();
    expect(w.pulls).toHaveLength(2);
    expect(await w.attestation()).toMatchObject({ verified: true });
    expect(attested(w)).toHaveLength(1);
    expect(await w.store.listOpenOrders()).toEqual([]);
    expect(w.settles()).toHaveLength(0);
  });

  test('BUG-1837-SDK-04: past PROOF_AFTER_REFUND_MS a refunded delivery whose set never came is swept no more, even when the store still lists it', async () => {
    const w = await world();
    await cantonUnknown(w);
    await w.settler.sweep();
    w.clock.advance(PROOF_AFTER_REFUND_MS - 1);
    expect(await w.store.listOpenOrders()).toEqual([w.orderHash]);
    await w.settler.sweep();
    expect(w.pulls).toEqual([w.orderHash]);
    w.clock.advance(1);
    expect(await w.store.listOpenOrders()).toEqual([]);
    jest.spyOn(w.store, 'listOpenOrders').mockResolvedValue([w.orderHash]);
    await w.settler.sweep();
    expect(w.pulls).toEqual([w.orderHash]);
  });

  test('BUG-1837-SDK-05: a set active at the delivery and retired before its proof came after the refund proves it: verified and attested, nothing sent; one retired by then does not', async () => {
    const w = await world();
    await cantonUnknown(w);
    await w.settler.sweep();
    w.router.attestorSets.get(1)!.retiredAt = BigInt(w.proof.filledAt) + 1n;
    await w.push(w.delivery());
    expect(await w.attestation()).toMatchObject({ verified: true });
    expect(attested(w)).toHaveLength(1);
    expect(w.settles()).toHaveLength(0);

    const late = await world();
    await cantonUnknown(late);
    await late.settler.sweep();
    late.router.attestorSets.get(1)!.retiredAt = BigInt(late.proof.filledAt);
    await late.push(late.delivery());
    expect(await late.attestation()).toMatchObject({ verified: false, reason: expect.stringContaining('set-not-active') });
    expect(attested(late)).toHaveLength(0);
  });

  test('BUG-1837-SDK-06: after the refund the delivery must fall in the set\'s activity and the ticket\'s window: activeFrom = filledAt and validUntil = filledAt prove it; one second outside does not', async () => {
    const proveWith = async (activeFrom: bigint, validUntil: bigint) => {
      const w = await world();
      const filledAt = BigInt(w.proof.filledAt);
      await cantonUnknown(w, filledAt + validUntil);
      await w.settler.sweep();
      w.router.attestorSets.get(1)!.activeFrom = filledAt + activeFrom;
      await w.push(w.delivery());
      expect(w.settles()).toHaveLength(0);
      return { attestation: await w.attestation(), attested: attested(w).length };
    };
    expect(await proveWith(0n, 0n)).toEqual({ attestation: expect.objectContaining({ verified: true }), attested: 1 });
    expect(await proveWith(1n, 0n)).toEqual({ attestation: expect.objectContaining({ verified: false, reason: expect.stringContaining('set-not-active') }), attested: 0 });
    expect(await proveWith(0n, -1n)).toEqual({ attestation: expect.objectContaining({ verified: false, reason: expect.stringContaining('divergent') }), attested: 0 });
  });

  test('BUG-1837-SDK-03: a set that is not this filler\'s own fill stays unverified after the refund and is pulled again; a confirmed EVM delivery is not checked again', async () => {
    const divergent = await world();
    await cantonUnknown(divergent);
    await divergent.settler.sweep();
    await divergent.push(divergent.delivery({ proof: { ...divergent.proof, amountDelivered: '101' } }));
    expect(await divergent.attestation()).toMatchObject({ verified: false, reason: expect.stringContaining('divergent') });
    expect(attested(divergent)).toHaveLength(0);
    await divergent.settler.sweep();
    expect(divergent.pulls).toEqual([divergent.orderHash]);

    const evm = await world();
    evm.router.intents.get(evm.orderHash.toLowerCase())!.status = 3;
    await evm.settler.sweep();
    expect(evm.pulls).toEqual([]);
    jest.spyOn(evm.store, 'listOpenOrders').mockResolvedValue([evm.orderHash]);
    await evm.settler.sweep();
    expect(evm.pulls).toEqual([]);
    await evm.push(evm.delivery());
    expect(await evm.attestation()).toMatchObject({ verified: false });
  });
});

describe('alerts (R-4)', () => {
  test('unsettled at half the proof window, and alertBeforeRefundMs before refundAfter: one alert each', async () => {
    // filledAt = now − 200 s; a 300 s window is half gone at now − 50 s.
    const w = await world({ proofWindowS: 300n, refundAfterS: 10_000 });
    await w.settler.sweep();
    await w.settler.sweep();
    expect(w.stages('settle.alert').map((s) => s.detail!.kind)).toEqual(['half-window']);
    const v = await world({ proofWindowS: 10_000n, refundAfterS: 1_800 });
    await v.settler.sweep();
    expect(v.stages('settle.alert').map((s) => s.detail!.kind)).toEqual(['refund-near']);
  });

  test('a fill well inside its window raises nothing', async () => {
    const w = await world({ proofWindowS: 10_000n, refundAfterS: 20_000 });
    await w.settler.sweep();
    expect(w.stages('settle.alert')).toHaveLength(0);
  });
});

describe('CAN-2810: reorgs on the source after the delivery', () => {
  const alertKinds = (w: Awaited<ReturnType<typeof world>>) => w.stages('settle.alert').map((s) => s.detail!.kind);

  test('CAN-2810: an escrow gone after the delivery alerts escrow-gone, never refund-near; it is read every sweep and settles once a reorg brings it back', async () => {
    const w = await world({ refundAfterS: 10_000 });
    const key = w.orderHash.toLowerCase();
    const escrow = w.router.intents.get(key)!;
    w.router.intents.delete(key);
    await w.settler.sweep();
    await w.settler.sweep();
    expect(alertKinds(w)).toEqual(['escrow-gone']);
    expect(w.stages('settle.alert')[0]!.detail).toMatchObject({ chain: SRC, fillTx: `0x${'cc'.repeat(32)}` });
    expect(await w.settlement()).toBeUndefined();
    expect(w.pulls).toHaveLength(0);

    w.router.intents.set(key, escrow);
    await w.settler.sweep();
    expect(w.pulls).toHaveLength(1);
    w.router.intents.delete(key);
    await w.settler.sweep();
    expect(alertKinds(w)).toEqual(['escrow-gone', 'escrow-gone']);

    w.router.intents.set(key, escrow);
    w.ready.next = w.delivery();
    await w.settler.sweep();
    await flush();
    expect(w.settles()).toHaveLength(1);
    expect(await w.settlement()).toMatchObject({ state: 'sent' });
    expect(alertKinds(w)).not.toContain('refund-near');
  });

  test('CAN-2810: a refund read at the head alone leaves the settlement pending; fillConfirmations deep it closes with one refunded alert', async () => {
    const w = await world({ fillConfirmations: 3, refundAfterS: 10_000 });
    const escrow = w.router.intents.get(w.orderHash.toLowerCase())!;
    escrow.status = 3;
    escrow.statusAtBlock = w.src.head;
    await w.settler.sweep();
    expect(await w.settlement()).toBeUndefined();
    expect(w.stages('settle.alert')).toHaveLength(0);
    w.src.mine(2n);
    await w.settler.sweep();
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('refunded') });
    expect(alertKinds(w)).toEqual(['refunded']);
  });

  test('CAN-2808: openConfirmations "finalized" and no fillConfirmations: a refund closes the settlement only once the finalized block reaches it', async () => {
    const w = await world({ openConfirmations: 'finalized', refundAfterS: 10_000 });
    const escrow = w.router.intents.get(w.orderHash.toLowerCase())!;
    w.src.mine(5n);
    escrow.status = 3;
    escrow.statusAtBlock = w.src.head;
    w.src.finalized = w.src.head - 1n;
    await w.settler.sweep();
    expect(await w.settlement()).toBeUndefined();
    expect(w.stages('settle.alert')).toHaveLength(0);
    w.src.finalized = w.src.head;
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('refunded') });
    expect(alertKinds(w)).toEqual(['refunded']);
  });

  test('CAN-2810: a settlement read at the head alone is not closed; reorged away, the sweep settles the order itself', async () => {
    const w = await world({ fillConfirmations: 3, refundAfterS: 10_000 });
    const escrow = w.router.intents.get(w.orderHash.toLowerCase())!;
    escrow.status = 2;
    escrow.statusAtBlock = w.src.head;
    w.ready.next = w.delivery();
    await w.settler.sweep();
    expect(await w.settlement()).toBeUndefined();
    expect(w.settles()).toHaveLength(0);
    w.src.mine(2n);
    await w.settler.sweep();
    expect(await w.settlement()).toMatchObject({ state: 'settled' });

    const v = await world({ fillConfirmations: 3, refundAfterS: 10_000 });
    const reorged = v.router.intents.get(v.orderHash.toLowerCase())!;
    reorged.status = 2;
    reorged.statusAtBlock = v.src.head;
    v.ready.next = v.delivery();
    await v.settler.sweep();
    reorged.status = 1;
    delete reorged.statusAtBlock;
    await v.settler.sweep();
    await flush();
    expect(v.settles()).toHaveLength(1);
    expect(await v.settlement()).toMatchObject({ state: 'sent' });
  });

  test('CAN-2810: IntentNotOpen on eth_call while the settlement reads at the head alone: refused as reverted, the record left open', async () => {
    const w = await world({ fillConfirmations: 3 });
    const escrow = w.router.intents.get(w.orderHash.toLowerCase())!;
    escrow.status = 2;
    escrow.statusAtBlock = w.src.head;
    await w.push(w.delivery());
    expect(w.settles()).toHaveLength(0);
    expect(w.stages('settle.refused')[0]!.detail).toMatchObject({ reason: 'reverted', error: expect.stringContaining('IntentNotOpen') });
    expect(await w.settlement()).toBeUndefined();
  });
});

describe('review sdk#66', () => {
  test('F-2: a settle mined with status 0 while the intent stays Opened — alert, not terminal: selfSettle sends anew, never the reverted hash', async () => {
    const w = await world();
    await w.push(w.delivery());
    const first = w.stages('settle.sent')[0]!;
    const [revokedNow] = String(first.detail!.signers).split(',');
    w.router.revokedAttestors.add(revokedNow!); // revoked after eth_call, before mining: the settle reverts AttestorRevoked
    await w.tick(1_000);
    expect(w.src.minedTransactions.get(String(first.detail!.txHash))).toMatchObject({ status: 0, error: 'AttestorRevoked' });
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: expect.stringContaining('reverted') });
    expect(w.stages('settle.alert').map((s) => s.detail!.kind)).toEqual(['settle-reverted']);
    expect(w.router.intents.get(w.orderHash.toLowerCase())!.status).toBe(1);

    const again = await w.settler.selfSettle(w.orderHash);
    expect(again.txHash).not.toBe(first.detail!.txHash);
    expect(w.stages('settle.sent')[1]!.detail!.signers).not.toContain(revokedNow);
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: again.txHash });
  });

  test('F-1: the sweep retries a reverted settle while the intent is open and before refundAfter, and runs the window alerts for it', async () => {
    const w = await world({ proofWindowS: 300n, refundAfterS: 10_000 });
    await w.push(w.delivery());
    w.router.revokedAttestors.add(String(w.stages('settle.sent')[0]!.detail!.signers).split(',')[0]!);
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'failed' });
    await w.settler.sweep();
    expect(w.stages('settle.sent')).toHaveLength(2);
    expect(w.stages('settle.alert').map((s) => s.detail!.kind)).toContain('half-window');
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed' });
  });

  test('F-1: no retry once refundAfter has come', async () => {
    const w = await world();
    await w.push(w.delivery());
    w.router.revokedAttestors.add(String(w.stages('settle.sent')[0]!.detail!.signers).split(',')[0]!);
    await w.tick(1_000);
    w.clock.advance(3_000_000); // past refundAfter; the intent is still open (nobody refunded yet)
    await w.settler.sweep();
    expect(w.stages('settle.sent')).toHaveLength(1);
  });

  test('F-1: a settle whose nonce another transaction spent is not left `sent`: the executor reports it lost and the sweep settles again', async () => {
    const w = await world();
    await w.push(w.delivery());
    const lost = [...w.src.mempool.values()][0]!;
    // Another transaction of the same key takes the nonce (out of band: not recorded by this replica).
    const raw = await fillSigner.signTransaction({ chainId: 56n, nonce: lost.nonce, to: fillSigner.address, data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: lost.maxFeePerGas * 2n, maxPriorityFeePerGas: lost.maxPriorityFeePerGas * 2n });
    await w.src.request({ method: 'eth_sendRawTransaction', params: [raw] });
    await w.tick(5_000);
    expect(await w.settlement()).toMatchObject({ state: 'failed', reason: 'its nonce was spent by another transaction' });
    await w.settler.sweep();
    const [, retry] = w.stages('settle.sent');
    expect(retry!.detail!.txHash).not.toBe(lost.hash);
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: retry!.detail!.txHash });
  });

  test.each(['{"proof":{},"signatures":[]}', '{"proof":{},"signatures":[{}],"refundAfter":"soon"}'])('BUG-1916: load() refuses a stored frame (%s) whose fields are malformed before any rule or BigInt reads them, so the next frame replaces it', async (raw) => {
    const w = await world();
    await w.store.withOrder(w.orderHash, (tx) => tx.putAttestations({ orderHash: w.orderHash, attempt: 0, channel: 'ws', raw: new TextEncoder().encode(raw), verified: false, receivedAtMs: w.clock.now() }));
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'mismatch' });
    expect(await w.attestation()).toMatchObject({ reason: expect.stringContaining('does not parse (orderHash is malformed') });
    await w.push(w.delivery({}, 'rest'));
    expect(w.settles()).toHaveLength(1);
  });

  test.each(['{not json', '{"type":"settle.attestations"}', '{"proof":null,"signatures":[]}', '[]'])('load(): a stored frame that does not parse (%s) gets a reason, so the next frame replaces it', async (raw) => {
    const w = await world();
    await w.store.withOrder(w.orderHash, (tx) => tx.putAttestations({ orderHash: w.orderHash, attempt: 0, channel: 'ws', raw: new TextEncoder().encode(raw), verified: false, receivedAtMs: w.clock.now() }));
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'mismatch' });
    expect(await w.attestation()).toMatchObject({ reason: expect.stringContaining('does not parse') });
    await w.push(w.delivery({}, 'rest'));
    expect(w.settles()).toHaveLength(1);
  });
});


describe('write-ahead settlement recovery (CAN-1856 R2)', () => {
  test.each([false, true])('broadcast throws after recording (accepted=%s): one signature/nonce, linked hash and tracker', async (accepted) => {
    const w = await world();
    const request = w.src.request.bind(w.src);
    const raws: unknown[] = [];
    let refused = false;
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      if (r.method === 'eth_sendRawTransaction') {
        raws.push(r.params?.[0]);
        if (!refused) {
          refused = true;
          if (accepted) await request<T>(r);
          throw new Error('RPC timeout');
        }
      }
      return request<T>(r);
    };
    await w.push(w.delivery());
    const open = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(open).toHaveLength(1);
    const recorded = open[0]!.transactions[0]!;
    expect(w.signer.signTransaction).toHaveBeenCalledTimes(1);
    expect(await w.settlement()).toMatchObject({ state: 'sent', txHash: recorded.hash });
    await expect(w.settler.selfSettle(w.orderHash)).resolves.toEqual({ txHash: recorded.hash });
    expect(await w.store.nonces.listOpen(SRC, fillSigner.address)).toHaveLength(1);
    await w.tick(1_000);
    expect(raws.every((raw) => raw === recorded.raw)).toBe(true);
    if (!accepted) expect(raws).toHaveLength(2);
    w.src.mine();
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: recorded.hash });
    expect(payee(w)).toBe(100n);
  });

  test.each([false, true])('BUG-1616 restart with a recorded settlement and changed signers=%s reuses its nonce', async (rotate) => {
    const w = await world();
    const request = w.src.request.bind(w.src);
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      const result = await request<T>(r);
      if (r.method === 'eth_sendRawTransaction') throw new Error('accepted then timed out');
      return result;
    };
    const withOrder = w.store.withOrder.bind(w.store);
    w.store.withOrder = (hash, work) => withOrder(hash, (tx) => work({ ...tx, putSettlement: async (record) => {
      if (record.state === 'sent') throw new Error('process crashed before link');
      return tx.putSettlement(record);
    } }));
    await w.push(w.delivery());
    const [old] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(old!.transactions).toHaveLength(1);
    const recorded = old!.transactions[0]!;
    w.store.withOrder = withOrder;
    w.src.request = request;
    const next = w.restart();
    w.clock.advance(61_000);
    if (rotate) w.router.revokedAttestors.add(w.router.attestorSets.get(1)!.members[0]!);
    let release!: () => void;
    let reached!: () => void;
    const simulate = new Promise<void>((resolve) => { release = resolve; });
    const atRecordedBid = new Promise<void>((resolve) => { reached = resolve; });
    if (rotate) {
      w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
        if (r.method === 'eth_call' && (r.params?.[0] as { data?: Hex } | undefined)?.data === recorded.data) {
          reached();
          await simulate;
        }
        return request<T>(r);
      };
    }
    const settling = next.settler.selfSettle(w.orderHash);
    if (rotate) {
      try {
        await atRecordedBid;
        // A stale-nonce tracker becomes due while recovery is simulating the old bid.
        w.clock.advance(1_000);
        await flush();
        expect(w.signer.signTransaction).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    }
    const { txHash } = await settling;
    if (rotate) expect(txHash).not.toBe(recorded.hash);
    else expect(txHash).toBe(recorded.hash);
    const open = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(open).toHaveLength(1);
    expect(w.signer.signTransaction).toHaveBeenCalledTimes(rotate ? 2 : 1);
    expect(open[0]).toMatchObject({ nonce: old!.nonce, owner: 'r2' });
    expect(open[0]!.transactions.at(-1)!.hash).toBe(txHash);
    await flush(); // Let the waiting tracker finish its tick and schedule the next one.
    w.src.mine();
    await w.tick(1_000);
    expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash });
    next.executor.stop();
  });

  test('BUG-1616 verifies the recorded payload and keeps a valid bid if only signatures change', async () => {
    const w = await world();
    await w.push(w.delivery());
    const [lease] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    const tx = lease!.transactions[0]!;
    const driver = w.executor.driver(SRC)!;
    const context = { instanceId: 'r1', clock: w.clock, logger: w.logger };
    const settle = entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'settle');
    type Tuple = Record<string, unknown>;
    const [order, proof] = decodeParams(settle.inputs!, `0x${tx.data.slice(10)}`) as [Tuple, Tuple, unknown[]];
    const call = (nextOrder: Tuple, nextProof: Tuple) =>
      ({ to: tx.to, value: tx.value, data: encodeFunctionCall(settle, [nextOrder, nextProof, []]) });
    const changedOrder = { ...order, user: `0x${'33'.repeat(20)}` };
    const changedProof = { ...proof, amountDelivered: 99n };
    const simulated = jest.spyOn(driver.client, 'call');
    try {
      await expect(recoverSettleCall(context, driver, lease!, tx, call(changedOrder, proof))).rejects.toThrow('recorded order or proof differs');
      await expect(recoverSettleCall(context, driver, lease!, tx, call(order, changedProof))).rejects.toThrow('recorded order or proof differs');
      expect(simulated).not.toHaveBeenCalled();

      await expect(recoverSettleCall(context, driver, lease!, tx, call(order, proof))).resolves.toBe(tx);
      const unavailable = new ChainReadError(SRC, 'unavailable', 'connection lost');
      simulated.mockRejectedValueOnce(unavailable);
      await expect(recoverSettleCall(context, driver, lease!, tx, call(order, proof))).rejects.toBe(unavailable);
      expect(w.signer.signTransaction).toHaveBeenCalledTimes(1);
    } finally {
      simulated.mockRestore();
      w.executor.stop();
    }
  });

  /** A world whose settle is recorded, its tracker stopped; the recorded bid reverts on simulation and `call` carries new signatures. */
  async function recordedBid() {
    const w = await world();
    await w.push(w.delivery());
    w.executor.stop();
    const [record] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    const tx = record!.transactions[0]!;
    // The executor is stopped (its tracker stays out of the way) and refuses to send: the recovery runs on a driver of its own.
    const { feeBumpPercent, gasLimitMarginPercent, nonceLeaseTtlMs } = DEFAULT_DELIVERY;
    const driver = new TransactionDriver({ chain: SRC, client: w.chains.get(SRC)!.client, signer: w.signer, store: w.store, owner: 'r1', leaseTtlMs: nonceLeaseTtlMs, fees: { feeBumpPercent, gasLimitMarginPercent }, logger: w.logger });
    const settle = entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'settle');
    const [order, proof] = decodeParams(settle.inputs!, `0x${tx.data.slice(10)}`);
    const call = { to: tx.to, value: tx.value, data: encodeFunctionCall(settle, [order, proof, []]) };
    jest.spyOn(driver.client, 'call').mockRejectedValue(new ChainReadError(SRC, 'reverted', 'signer revoked'));
    jest.spyOn(driver, 'estimateGas').mockResolvedValue(tx.gasLimit);
    return { w, record: record!, tx, driver, call, context: { instanceId: 'r1', clock: w.clock, logger: w.logger } };
  }

  test('BUG-1616 recovery queued behind a tracker turn re-reads the journal and replaces above the tracker’s bump', async () => {
    const { w, record, tx, driver, call, context } = await recordedBid();
    const bump = { maxFeePerGas: tx.maxFeePerGas * 3n, maxPriorityFeePerGas: tx.maxPriorityFeePerGas * 3n };
    let releaseTracker!: () => void;
    const trackerHeld = new Promise<void>((resolve) => { releaseTracker = resolve; });
    const trackerTurn = driver.withNonceWork(record, async () => {
      await trackerHeld;
      const raw = await fillSigner.signTransaction({ chainId: 56n, nonce: record.nonce, to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit, ...bump });
      await w.store.nonces.recordTransaction(record, { ...tx, ...bump, raw, hash: `0x${bytesToHex(keccak_256(hexToBytes(raw.slice(2))))}` });
    });
    const recovering = driver.withNonceWork(record, () => recoverRecordedSettle(context, driver, record, w.orderHash, 0, call));
    releaseTracker();
    await trackerTurn;
    const { tx: replacement } = await recovering;
    expect(replacement.data).toBe(call.data);
    expect(replacement.maxFeePerGas).toBeGreaterThan(bump.maxFeePerGas);
    const [open] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(open!.transactions.map((t) => t.hash)).toEqual([tx.hash, expect.any(String), replacement.hash]);
  });

  test('BUG-1616 recovery queued behind a tracker that completed the nonce is LeaseLost', async () => {
    const { w, record, driver, call, context } = await recordedBid();
    const trackerTurn = driver.withNonceWork(record, () => w.store.nonces.complete(record, record.transactions[0]!.hash));
    const recovering = driver.withNonceWork(record, () => recoverRecordedSettle(context, driver, record, w.orderHash, 0, call));
    await trackerTurn;
    await expect(recovering).rejects.toBeInstanceOf(LeaseLostError);
  });

  test('BUG-1616 a replacement that fails before its journal write is an error, never the reverting bid', async () => {
    const { w, record, tx, driver, call, context } = await recordedBid();
    const signerDown = new Error('signer unavailable');
    w.signer.signTransaction.mockRejectedValueOnce(signerDown);
    await expect(recoverSettleCall(context, driver, record, tx, call)).rejects.toBe(signerDown);
    const [open] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(open!.transactions).toEqual([tx]);
  });

  test('BUG-1616 the replacement carries the gas estimated for the new call, not the recorded limit (RX-1)', async () => {
    const { record, tx, driver, call, context } = await recordedBid();
    jest.mocked(driver.estimateGas).mockResolvedValue(tx.gasLimit + 50_000n);
    const replacement = await recoverSettleCall(context, driver, record, tx, call);
    expect(replacement.gasLimit).toBe(tx.gasLimit + 50_000n);
  });

  test('BUG-1616 an unchanged bid is kept without an eth_call (RX-2)', async () => {
    const { record, tx, driver, context } = await recordedBid();
    await expect(recoverSettleCall(context, driver, record, tx, { to: tx.to, value: tx.value, data: tx.data })).resolves.toBe(tx);
    expect(driver.client.call).not.toHaveBeenCalled();
  });

  test('BUG-1616 a tracker tick queued behind recovery does not run once the executor stops (RX-4)', async () => {
    const w = await world();
    await w.push(w.delivery());
    const [record] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    const driver = w.executor.driver(SRC)!;
    let releaseRecovery!: () => void;
    const recoveryTurn = driver.withNonceWork(record!, () => new Promise<void>((resolve) => { releaseRecovery = resolve; }));
    await flush();
    const renew = jest.spyOn(driver, 'renew');
    w.clock.advance(1_000);
    await flush();
    expect(renew).not.toHaveBeenCalled();
    w.executor.stop();
    releaseRecovery();
    await recoveryTurn;
    await flush();
    expect(renew).not.toHaveBeenCalled();
    expect(w.signer.signTransaction).toHaveBeenCalledTimes(1);
  });

  test('an active foreign journal lease cannot be adopted or bypassed with a new nonce', async () => {
    const w = await world();
    const request = w.src.request.bind(w.src);
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      if (r.method === 'eth_sendRawTransaction') throw new Error('refused');
      return request<T>(r);
    };
    await w.push(w.delivery());
    const [record] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    w.executor.stop();
    w.clock.advance(61_000);
    await w.store.nonces.claimExpired({ chain: SRC, address: fillSigner.address, owner: 'foreign', ttlMs: 120_000 });
    await w.store.withOrder(w.orderHash, (tx) => tx.putSettlement({ orderHash: w.orderHash, attempt: 0, state: 'pending', owner: 'r1', leaseUntilMs: 0, updatedAtMs: w.clock.now() }));
    await expect(w.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'unavailable' });
    expect(await w.store.nonces.listOpen(SRC, fillSigner.address)).toEqual([{ ...record, owner: 'foreign', expiresAtMs: w.clock.now() + 120_000 }]);
    expect((await w.settlement())!.txHash).toBeUndefined();
  });

  test('LeaseLost and a foreign operation on the nonce are never treated as the settle hash', async () => {
    for (const foreign of [false, true]) {
      const w = await world();
      const record = w.store.nonces.recordTransaction;
      w.store.nonces.recordTransaction = async (lease, tx) => foreign ? record(lease, { ...tx, kind: 'fill', orderHash: `0x${'ab'.repeat(32)}` }) : false;
      const request = w.src.request.bind(w.src);
      w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
        if (r.method === 'eth_sendRawTransaction') throw new Error('refused');
        return request<T>(r);
      };
      await w.push(w.delivery());
      expect(await w.settlement()).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
      expect((await w.settlement())!.txHash).toBeUndefined();
      expect(w.stages('settle.sent')).toHaveLength(0);
      if (!foreign) expect((await w.store.nonces.listOpen(SRC, fillSigner.address))[0]!.transactions).toHaveLength(0);
    }
  });

  test('a nonce lease taken over while RPC throws is not adopted', async () => {
    const w = await world();
    const request = w.src.request.bind(w.src);
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      if (r.method === 'eth_sendRawTransaction') {
        w.clock.advance(61_000);
        await w.store.nonces.claimExpired({ chain: SRC, address: fillSigner.address, owner: 'foreign', ttlMs: 120_000 });
        throw new Error('RPC timed out after lease takeover');
      }
      return request<T>(r);
    };
    await w.push(w.delivery());
    expect((await w.settlement())!.txHash).toBeUndefined();
    expect(w.stages('settle.sent')).toHaveLength(0);
    expect((await w.store.nonces.listOpen(SRC, fillSigner.address))[0]).toMatchObject({ owner: 'foreign' });
  });

  test.each(['kind', 'attempt', 'to', 'data'] as const)('restart does not adopt a journal replacement with different %s', async (field) => {
    const w = await world();
    await w.push(w.delivery());
    const [record] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    const tx = record!.transactions[0]!;
    const change = { kind: { kind: 'fill' as const }, attempt: { attempt: 1 }, to: { to: INPUT }, data: { data: '0x' as Hex } }[field];
    const maxFeePerGas = tx.maxFeePerGas + 1n;
    const raw = await fillSigner.signTransaction({ chainId: 56n, nonce: record!.nonce, to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit, maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, ...change });
    const hash: Hex = `0x${bytesToHex(keccak_256(hexToBytes(raw.slice(2))))}`;
    await w.store.nonces.recordTransaction(record!, { ...tx, maxFeePerGas, raw, hash, ...change });
    await w.store.withOrder(w.orderHash, (otx) => otx.putSettlement({ orderHash: w.orderHash, attempt: 0, state: 'pending', owner: 'r1', leaseUntilMs: 0, updatedAtMs: w.clock.now() }));
    const next = w.restart('r1');
    await expect(next.settler.selfSettle(w.orderHash)).rejects.toMatchObject({ reason: 'unavailable' });
    expect((await w.settlement())!.txHash).toBeUndefined();
    expect(await w.store.nonces.listOpen(SRC, fillSigner.address)).toHaveLength(1);
    expect(w.settles()).toHaveLength(1);
    next.executor.stop();
  });

  test.each(['confirmed', 'foreign'] as const)('a %s settlement written during broadcast is not overwritten', async (state) => {
    const w = await world();
    const request = w.src.request.bind(w.src);
    const newerHash: Hex = `0x${'ef'.repeat(32)}`;
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      const result = await request<T>(r);
      if (r.method === 'eth_sendRawTransaction') await w.store.withOrder(w.orderHash, (tx) => tx.putSettlement({
        orderHash: w.orderHash, attempt: 0, updatedAtMs: w.clock.now(),
        ...(state === 'confirmed' ? { state: 'confirmed', txHash: newerHash } as const : { state: 'pending', owner: 'foreign', leaseUntilMs: w.clock.now() + 60_000 } as const),
      }));
      return result;
    };
    await w.push(w.delivery());
    if (state === 'confirmed') expect(await w.settlement()).toMatchObject({ state: 'confirmed', txHash: newerHash });
    else expect(await w.settlement()).toMatchObject({ state: 'pending', owner: 'foreign' });
    expect(await w.store.nonces.listOpen(SRC, fillSigner.address)).toHaveLength(1);
  });

  test('failure before the journal write releases the claim and retries the same empty nonce', async () => {
    const w = await world();
    const record = w.store.nonces.recordTransaction;
    w.store.nonces.recordTransaction = async () => { throw new Error('store unavailable before write'); };
    await w.push(w.delivery());
    expect(await w.settlement()).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    expect((await w.settlement())!.txHash).toBeUndefined();
    const [empty] = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(empty!.transactions).toHaveLength(0);
    w.store.nonces.recordTransaction = record;
    await w.settler.selfSettle(w.orderHash);
    const open = await w.store.nonces.listOpen(SRC, fillSigner.address);
    expect(open).toHaveLength(1);
    expect(open[0]!.nonce).toBe(empty!.nonce);
    expect(open[0]!.transactions).toHaveLength(1);
  });
});

describe('CAN-2713: checkSettle — settle checked without sending', () => {
  const untouched = async (w: Awaited<ReturnType<typeof world>>) => {
    expect(w.settles()).toHaveLength(0);
    expect(w.signer.signTransaction).not.toHaveBeenCalled();
    expect(await w.settlement()).toBeUndefined();
    expect(await w.attestation()).toBeUndefined();
    expect(w.pulls).toEqual([]);
    expect(w.stages('settle.refused')).toHaveLength(0);
    expect(w.stages('settle.alert')).toHaveLength(0);
  };

  test('TC-SDK-2713-01: the set filler-gateway holds passes eth_call — gas, repayTo and payout answered; nothing signed, sent or stored', async () => {
    const w = await world();
    w.ready.next = w.delivery({}, 'rest');
    const check = await w.settler.checkSettle(w.orderHash);
    expect(check.gas).toBeGreaterThan(0n);
    expect(check).toMatchObject({ repayTo: w.repayTo.toLowerCase(), payout: 100n }); // 105 × 10⁴ / (10⁴ + 500)
    expect(w.src.calls.some((c) => c.method === 'eth_call')).toBe(true);
    await untouched(w);
  });

  test('TC-SDK-2713-02: settle reverts on eth_call — the same reverted SettleError as selfSettle, naming the error; nothing sent or stored', async () => {
    const w = await world();
    w.router.intents.get(w.orderHash.toLowerCase())!.openedAt = BigInt(Math.floor(w.clock.now() / 1000));
    w.ready.next = w.delivery({}, 'rest');
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ name: 'SettleError', reason: 'reverted', detail: 'FilledBeforeOpen()' });
    await untouched(w);
  });

  test('TC-SDK-2713-03: an invalid attestation set (fewer than k valid) — insufficient-signatures, no alert, no verdict recorded, nothing sent', async () => {
    const w = await world();
    const digest = w.digestOf(w.proof);
    w.ready.next = w.delivery({ signatures: ascending([sign(ATTESTOR_KEYS[0]!, digest), sign(OUTSIDER, digest)]) }, 'rest');
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason: 'insufficient-signatures' });
    await untouched(w);
  });

  test.each([
    [2, 'already-settled'],
    [3, 'refunded'],
  ] as const)('TC-SDK-2713-05: IntentNotOpen with the intent at status %i — %s, as selfSettle, but no record closed and no alert', async (status, reason) => {
    const w = await world();
    w.router.intents.get(w.orderHash.toLowerCase())!.status = status;
    w.ready.next = w.delivery({}, 'rest');
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason });
    await untouched(w);
  });

  test.each([
    ['settled', { state: 'settled' }, 'already-settled'],
    ['refunded', { state: 'failed', reason: 'refunded: the maker refunded before settle (R-5)' }, 'refunded'],
    ['sent', { state: 'sent', txHash: `0x${'5e'.repeat(32)}` }, 'unavailable'],
    ['confirmed', { state: 'confirmed', txHash: `0x${'5e'.repeat(32)}` }, 'unavailable'],
  ] as const)('TC-SDK-2713-06: a settlement already %s — %s, and the record is left as it was', async (_label, record, reason) => {
    const w = await world();
    const stored = { orderHash: w.orderHash, attempt: 0, chain: SRC, updatedAtMs: w.clock.now(), ...record } as SettlementRecord;
    await w.store.withOrder(w.orderHash, (tx) => tx.putSettlement(stored));
    w.ready.next = w.delivery({}, 'rest');
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason });
    expect(await w.settlement()).toEqual(stored);
    expect(w.settles()).toHaveLength(0);
  });

  test('TC-SDK-2713-07: a Canton source — canton-source, nothing read from filler-gateway beyond the set', async () => {
    const w = await world();
    await w.store.withOrder(w.orderHash, async (tx) => {
      const ticket = (await tx.getTicket(0))!;
      const offer = ticket.offer as unknown as { order: OrderJson };
      await tx.putTicket({ ...ticket, offer: { ...offer, order: { ...offer.order, originChainId: (1n << 63n).toString() } } } as unknown as TicketRecord);
    });
    w.ready.next = w.delivery({}, 'rest');
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason: 'canton-source' });
    await untouched(w);
  });

  test('TC-SDK-2713-08: filler-gateway holds the set of another attempt — not-ready, as selfSettle would not use it either', async () => {
    const w = await world();
    const d = w.delivery({}, 'rest');
    w.ready.next = { ...d, frame: { ...(d.frame as object), attempt: 1 } as never };
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason: 'not-ready' });
    await untouched(w);
  });

  test('TC-SDK-2713-09: a stored set that does not parse is refused as mismatch and not rewritten', async () => {
    const w = await world();
    const raw = new TextEncoder().encode('{"type":"settle.attestations"}');
    await w.store.withOrder(w.orderHash, (tx) => tx.putAttestations({ orderHash: w.orderHash, attempt: 0, channel: 'ws', raw, verified: false, receivedAtMs: w.clock.now() }));
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason: 'mismatch' });
    expect(await w.attestation()).toEqual({ orderHash: w.orderHash, attempt: 0, channel: 'ws', raw, verified: false, receivedAtMs: w.clock.now() });
  });

  test('TC-SDK-2713-04: nothing at filler-gateway yet — not-ready, as selfSettle', async () => {
    const w = await world();
    await expect(w.settler.checkSettle(w.orderHash)).rejects.toMatchObject({ reason: 'not-ready' });
    await untouched(w);
  });
});

// BUG-1915: a second start() never adds a second sweep loop, and a stop() during a sweep leaves no timer behind.
describe('BUG-1915: Settler start/stop', () => {
  test('BUG-1915 start() twice keeps one sweep loop; stop() during a sweep schedules no further one', async () => {
    const w = await world();
    const before = w.clock.pending;
    w.settler.start();
    const running = w.clock.pending;
    w.settler.start();
    expect(w.clock.pending).toBe(running);
    w.clock.advance(5_000);
    w.settler.stop();
    await flush();
    expect(w.clock.pending).toBe(before);
  });
  test('BUG-1915 stop() + start() during a sweep: the old sweep does not loop again, one loop runs', async () => {
    const w = await world();
    let releaseSweep!: () => void;
    const sweeping = new Promise<void>((resolve) => (releaseSweep = resolve));
    const list = jest.spyOn(w.store, 'listOpenOrders').mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      await sweeping;
      return [];
    });
    w.settler.start();
    w.clock.advance(5_000);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    w.settler.stop();
    w.settler.start();
    const running = w.clock.pending;
    releaseSweep();
    await flush();
    expect(w.clock.pending).toBe(running);
    w.settler.stop();
  });

  test('BUG-1915 stop() while the first open order is swept: the next order is not read', async () => {
    const w = await world();
    const other = `0x${'ef'.repeat(32)}` as Hex;
    jest.spyOn(w.store, 'listOpenOrders').mockResolvedValue([w.orderHash, other]);
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    const withOrder = w.store.withOrder.bind(w.store);
    const read: Hex[] = [];
    jest.spyOn(w.store, 'withOrder').mockImplementation(async (hash, work) => {
      read.push(hash);
      if (hash === w.orderHash && read.length === 1) await first;
      return withOrder(hash, work);
    });
    const sweeping = w.settler.sweep();
    await flush();
    expect(read).toEqual([w.orderHash]);
    w.settler.stop();
    releaseFirst();
    await sweeping;
    expect(read).not.toContain(other);
  });
  test('BUG-1915 stop() while the settle takes its nonce: nothing is signed, the settlement claim is released, nothing is refused', async () => {
    const w = await world();
    let releaseNonce!: () => void;
    const nonce = new Promise<void>((resolve) => (releaseNonce = resolve));
    const request = w.src.request.bind(w.src);
    let held = false;
    w.src.request = async <T>(r: EvmRpcRequest): Promise<T> => {
      if (r.method === 'eth_getTransactionCount' && !held) {
        held = true;
        await nonce;
      }
      return request<T>(r);
    };
    const settling = w.handlers.get('settle.attestations')!(w.delivery());
    await flush();
    expect(held).toBe(true);
    w.settler.stop();
    w.executor.stop();
    releaseNonce();
    await settling;
    await flush();
    expect(w.signer.signTransaction).not.toHaveBeenCalled();
    expect(w.settles()).toHaveLength(0);
    expect(await w.settlement()).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    expect(w.stages('settle.sent')).toHaveLength(0);
    expect(w.stages('settle.refused')).toHaveLength(0);
  });
});
