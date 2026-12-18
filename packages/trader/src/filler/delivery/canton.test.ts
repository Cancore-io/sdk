/**
 * The delivery state machine of a Canton-form ticket (CAN-1867, sdk#138
 * review F-1, F-2): once the legs are signed a fill may have committed, so no
 * later failure closes it `failed` — it ends `sent`, outcome unknown, and the
 * settlement adopts the attested proof (TC-SDK-1867-COMP-04 settles such a
 * fill on the real router). A repeat never prepares a second Fill after a
 * commit: the ledger answers `TICKET_CLOSED`, the fill ends `sent`.
 *
 * `operations.fill` is scripted: each call either commits, or fails before or
 * after its `onSigned` hook — the exact boundary `CantonOperations.run` draws.
 */
import {
  encodeCantonAmount,
  encodeCantonDestination,
  encodeCantonOutputAsset,
  encodeCantonRecipient,
  fillerIdHash,
  repayToFromEvm,
  type Hex,
  type OrderJson,
  type TicketIssuedCanton,
  type TicketOffer,
} from '@cancore/contracts';
import { CantonRefusal, RegistryTransferRefusal } from '../canton/legs';
import { CantonSubmitUnknown, type RunHooks } from '../canton/operations';
import { GatewayError } from '../errors';
import { CANTON_LATE_COMMIT_MS, type FillRecord, type OrderTransaction, type TicketRecord } from '../store';
import { createRecordingEventSink, createRecordingLogger, createTestFillSigner, FakeClock, InMemoryFillerStore } from '../testing';
import { FillerChains } from '../chain';
import type { FillerProtocolClient } from '../protocol/client';
import { Settler } from '../settlement/settler';
import { TicketDesk, type TicketDeskOptions } from '../tickets/desk';
import { CantonDelivery, cantonFillRef } from './canton';
import { LEDGER_CLOCK_SLACK_MS } from './validFrom';
import { Executor, type DeliveryResult } from './executor';

const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SOURCE = 'eip155:11155111' as const;
const PARTY = `filler::1220${'6c'.repeat(32)}`;
const ORDER_HASH = `0x${'5a'.repeat(32)}` as Hex;
const START = 1_790_000_000_000;
const ASSET = { admin: `cancore::1220${'4f'.repeat(32)}`, id: 'CNRX' };

type Step = 'commit' | 'refused-before-sign' | 'closed-at-prepare' | 'not-ready' | 'transport-after-sign' | 'closed-after-sign' | 'factory-untrusted' | 'registry-transfer-refused';

function harness(opts: { validUntilSec?: number; validFromSec?: number; script: Step[] }) {
  const clock = new FakeClock(START);
  const store = new InMemoryFillerStore(clock);
  const events = createRecordingEventSink();
  const signer = createTestFillSigner(FILL_KEY);
  const repayTo = repayToFromEvm(signer.address);
  const validUntil = String(opts.validUntilSec ?? START / 1000 + 300);
  const order: OrderJson = {
    user: `0x${'11'.repeat(20)}`, originChainId: '11155111', inputToken: `0x${'22'.repeat(20)}`, inputAmount: '1003000000000000000',
    destination: encodeCantonDestination('devnet'), outputAsset: encodeCantonOutputAsset(ASSET), minReceived: encodeCantonAmount('25').toString(),
    recipient: encodeCantonRecipient(`alice::1220${'cd'.repeat(32)}`), createdAt: String(START / 1000 - 5), fillDeadline: String(START / 1000 + 1_800), feeBps: '30', fillerId: fillerIdHash('cancore-dev-1'),
  } as OrderJson;
  const ticket: TicketRecord = {
    orderHash: ORDER_HASH, attempt: 0, state: 'receipted', sentAtMs: START, updatedAtMs: START,
    offer: { type: 'ticket.offer', orderHash: ORDER_HASH, attempt: 0, order, amountOut: order.minReceived, validFrom: String(START / 1000 - 5), validUntil, acceptBy: START } as unknown as TicketOffer,
    issued: {
      type: 'ticket.issued', form: 'canton', orderHash: ORDER_HASH, attempt: 0, deliveryOrderCid: `00${'0d'.repeat(33)}`, validUntil, repayTo,
      ...(opts.validFromSec !== undefined ? { validFrom: String(opts.validFromSec) } : {}),
    } as unknown as TicketIssuedCanton,
  } as TicketRecord;

  const script = [...opts.script];
  const calls: number[] = [];
  const asked: unknown[] = [];
  const operations = {
    fill: async (expectation: unknown, hooks: RunHooks = {}) => {
      calls.push(clock.now());
      asked.push(expectation);
      const step = script.shift() ?? 'closed-at-prepare';
      if (step === 'refused-before-sign') throw new CantonRefusal('-', 'delivery.fill: the root is not DeliveryOrder_Fill');
      if (step === 'closed-at-prepare') throw new GatewayError('TICKET_CLOSED', true, 'the ticket is filled');
      if (step === 'not-ready') throw new GatewayError('CANTON_NOT_READY', true, 'the ticket opens later; fill from then');
      if (step === 'factory-untrusted') throw new GatewayError('REGISTRY_FACTORY_UNTRUSTED', true, 'delivery.fill: registry factory of DSO/Amulet is not in INTENT_FACTORY_PIN_ALLOWLIST; not pinned');
      if (step === 'registry-transfer-refused') throw new RegistryTransferRefusal('-', 'the transfer exercises Holding.EventLog_HoldingsChange on 00ee, a contract of the sender that is not a stated input');
      await hooks.onSigned?.('op-1');
      if (step === 'transport-after-sign') throw new CantonSubmitUnknown('delivery.fill', 'op-1', new Error('socket hang up'));
      if (step === 'closed-after-sign') throw new CantonSubmitUnknown('delivery.fill', 'op-1', new GatewayError('TICKET_CLOSED', true, 'already submitted'));
      return { type: 'canton.submitted', op: 'delivery.fill', operationId: 'op-1', updateId: 'upd-1', result: { receiptCid: '00cc' }, delivered: order.minReceived } as never;
    },
  };
  const results: Promise<DeliveryResult>[] = [];
  const make = (instanceId: string) =>
    new CantonDelivery({
      store, operations, sendGuardSec: 20, instanceId, leaseMs: 60_000, retryMs: 2_000, clock, logger: createRecordingLogger(), events,
      fillerId: 'cancore-dev-1', fillSigners: { [SOURCE]: signer }, cantonParty: PARTY,
    });
  const delivery = make('replica-1');
  const run = (d = delivery): Promise<DeliveryResult> => {
    const p = d.deliver(ticket, () => void results.push(run(d)));
    results.push(p);
    return p;
  };
  const fill = () => store.withOrder(ORDER_HASH, (tx) => tx.getFill(0));
  const seed = (record: TicketRecord) => store.withOrder(ORDER_HASH, (tx) => tx.putTicket(record));
  /** Runs timers due within `ms` and waits for every delivery they started. */
  const advance = async (ms: number) => {
    clock.advance(ms);
    await Promise.all(results);
  };
  return { clock, store, events, ticket, run, fill, seed, advance, calls, asked, make, operations, signer };
}

describe('Canton delivery: a commit (CAN-1867)', () => {
  test('TC-SDK-1867-40: committed → confirmed with the update id, the ticket filled, `filled` with fillRef = keccak256(utf8(updateId))', async () => {
    const h = harness({ script: ['commit'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'sent', txHash: cantonFillRef('upd-1') });
    await expect(h.fill()).resolves.toMatchObject<Partial<FillRecord>>({ state: 'confirmed', txRef: 'upd-1', chain: 'canton:devnet', sentAtMs: START });
    expect((await h.store.withOrder(ORDER_HASH, (tx) => tx.getTicket(0)))?.state).toBe('filled');
    expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'filled', txHash: cantonFillRef('upd-1') }));
    // A recorded fill is never prepared again.
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking' });
    expect(h.calls).toHaveLength(1);
  });
});

describe('Canton delivery: not before the order\'s validFrom (CAN-3026)', () => {
  test('TC-SDK-3026-01: a ticket whose validFrom is ahead waits, unclaimed and unprepared, and fills once the clock is LEDGER_CLOCK_SLACK_MS past it', async () => {
    const h = harness({ validFromSec: START / 1000 + 5, script: ['commit'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'waiting', detail: expect.stringContaining('validFrom not reached') });
    expect(h.calls).toHaveLength(0);
    await expect(h.fill()).resolves.toBeUndefined();
    await h.advance(5_000 + LEDGER_CLOCK_SLACK_MS - 1);
    expect(h.calls).toHaveLength(0);
    await h.advance(1);
    expect(h.calls).toEqual([START + 5_000 + LEDGER_CLOCK_SLACK_MS]);
    // BUG-1609: the fill check holds the disclosed DeliveryOrder to this floor.
    expect(h.asked).toEqual([expect.objectContaining({ validFrom: String(START / 1000 + 5) })]);
    await expect(h.fill()).resolves.toMatchObject({ state: 'confirmed', txRef: 'upd-1' });
  });

  test('TC-SDK-3026-02: a ticket.issued without validFrom (a gateway that predates it) waits on the offered validFrom', async () => {
    const h = harness({ script: ['commit'] });
    h.ticket.offer = { ...h.ticket.offer!, validFrom: String(START / 1000 + 3) } as TicketOffer;
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'waiting' });
    await h.advance(3_000 + LEDGER_CLOCK_SLACK_MS);
    expect(h.calls).toEqual([START + 3_000 + LEDGER_CLOCK_SLACK_MS]);
    expect(h.asked).toEqual([expect.objectContaining({ validFrom: String(START / 1000 + 3) })]);
  });

  test('TC-SDK-3026-03: trading refuses the prepare before validFrom (CANTON_NOT_READY): retried, nothing signed, then filled', async () => {
    const h = harness({ validFromSec: START / 1000 - 5, script: ['not-ready', 'commit'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'waiting', detail: expect.stringContaining('CANTON_NOT_READY') });
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending' });
    await h.advance(2_000);
    expect(h.calls).toHaveLength(2);
    await expect(h.fill()).resolves.toMatchObject({ state: 'confirmed' });
  });
});

describe('Canton delivery: after the signature nothing ends failed (CAN-1867, review F-1)', () => {
  test('TC-SDK-1867-41: the submit answer is lost, the repeat meets TICKET_CLOSED → sent, outcome unknown; no third prepare', async () => {
    const h = harness({ script: ['transport-after-sign', 'closed-at-prepare'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'waiting' });
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending', sentAtMs: START, leaseUntilMs: 0 });
    await h.advance(2_000);
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', txRef: '', reason: expect.stringContaining('outcome unknown') });
    expect(h.calls).toHaveLength(2);
    await h.advance(60_000);
    expect(h.calls).toHaveLength(2);
  });

  test('TC-SDK-1867-42: the submit answer is lost and no time is left to try again → sent, never failed', async () => {
    const h = harness({ validUntilSec: START / 1000 + 21, script: ['transport-after-sign'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('outcome unknown') });
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent' });
  });

  test('TC-SDK-1867-43: TICKET_CLOSED on a repeated submit of the first try → sent, never failed', async () => {
    const h = harness({ script: ['closed-after-sign'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking' });
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', sentAtMs: START });
  });
});

describe('Canton delivery: before the signature (CAN-1867)', () => {
  test('TC-SDK-1867-44: the backend prepared something else → failed, nothing signed', async () => {
    const h = harness({ script: ['refused-before-sign'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'refused', reason: 'ticket-mismatch' });
    const f = await h.fill();
    expect(f).toMatchObject({ state: 'failed' });
    expect(f?.sentAtMs).toBeUndefined();
  });

  test('TC-SDK-1867-45: TICKET_CLOSED at the first prepare, never signed → failed, not deliverable', async () => {
    const h = harness({ script: ['closed-at-prepare'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'refused', reason: 'not-deliverable' });
    await expect(h.fill()).resolves.toMatchObject({ state: 'failed' });
  });
});

describe('Canton delivery: an output no order of the route can be delivered to (BUG-1528)', () => {
  test('TC-SDK-BUG-1528-01: Cancore cannot pin the registry factory (REGISTRY_FACTORY_UNTRUSTED) → refused output-unservable at once, failed, never retried', async () => {
    const h = harness({ script: ['factory-untrusted', 'commit'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'refused', reason: 'output-unservable', detail: expect.stringContaining('REGISTRY_FACTORY_UNTRUSTED') });
    await expect(h.fill()).resolves.toMatchObject({ state: 'failed' });
    expect(h.events.events).toContainEqual(expect.objectContaining({ type: 'stage', stage: 'fill.refused', detail: expect.objectContaining({ reason: 'output-unservable' }) }));
    await h.advance(60_000);
    expect(h.calls).toHaveLength(1);
  });

  test('TC-SDK-BUG-1528-02: the registry transfer fails the node check of the pinned registry → refused output-unservable, nothing signed', async () => {
    const h = harness({ script: ['registry-transfer-refused'] });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'refused', reason: 'output-unservable', detail: expect.stringContaining('EventLog_HoldingsChange') });
    const f = await h.fill();
    expect(f).toMatchObject({ state: 'failed' });
    expect(f?.sentAtMs).toBeUndefined();
  });
});

describe('Canton delivery: a replica that died mid-delivery (CAN-1867, review F-1)', () => {
  const dead = (leaseUntilMs: number): FillRecord => ({
    orderHash: ORDER_HASH, attempt: 0, chain: 'canton:devnet', txRef: '', amount: encodeCantonAmount('25').toString(), state: 'pending',
    owner: 'replica-dead', leaseUntilMs, sentAtMs: START - 1_000, updatedAtMs: START - 1_000,
  });

  test('TC-SDK-1867-46: its lease still runs → tracked, looked at again when it ends, taken over; the repeat meets TICKET_CLOSED → sent', async () => {
    const h = harness({ script: ['closed-at-prepare'] });
    await h.seed(h.ticket);
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 10_000)));
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('another replica') });
    expect(h.calls).toHaveLength(0);
    await h.advance(10_001);
    expect(h.calls).toHaveLength(1);
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', reason: expect.stringContaining('outcome unknown') });
  });

  test('TC-SDK-1867-47: its lease expired and no time is left → sent, not pending forever', async () => {
    const h = harness({ validUntilSec: START / 1000 + 10, script: [] });
    await h.seed(h.ticket);
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START - 1)));
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('outcome unknown') });
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent' });
    expect(h.calls).toHaveLength(0);
  });

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  const receipted = (h: ReturnType<typeof harness>): TicketRecord => ({ ...h.ticket, receipt: { type: 'ticket.receipt', form: 'canton' } as never });

  /** The production wiring (filler.ts): `Executor.receipted` is `TicketDesk.receipted`; `ticket.expired` reaches `TicketDesk.onExpired`. */
  function wired(h: ReturnType<typeof harness>) {
    const logger = createRecordingLogger();
    const desk = new TicketDesk({ store: h.store, clock: h.clock, logger, events: h.events } as unknown as TicketDeskOptions);
    const chains = new FillerChains({}, {}, logger);
    const executor = new Executor({
      store: h.store, chains, fillSigners: { [SOURCE]: h.signer }, fillerId: 'cancore-dev-1', cantonParty: PARTY, receipted: (o, a) => desk.receipted(o, a), instanceId: 'replica-1',
      clock: h.clock, logger, events: h.events, delivery: { pollIntervalMs: 2_000, nonceLeaseTtlMs: 60_000 }, canton: { operations: h.operations as never, sendGuardSec: 20 },
    });
    const protocol = { on: () => undefined, onLogin: () => undefined, pullAttestations: async () => false } as unknown as FillerProtocolClient;
    const settler = new Settler({ store: h.store, chains, executor, protocol, fillerId: 'cancore-dev-1', instanceId: 'replica-1', clock: h.clock, logger, events: h.events });
    return { desk, executor, settler };
  }

  async function expiredBeforeRestart(h: ReturnType<typeof harness>) {
    const w = wired(h);
    await h.seed(receipted(h));
    // filler-gateway sends ticket.expired only at validUntil + grace.
    h.clock.advance(300_000 + 60_000);
    await w.desk.onExpired({ frame: { type: 'ticket.expired', orderHash: ORDER_HASH, attempt: 0, result: 'NO_SHOW' }, channel: 'ws', firstSeen: true } as never);
    expect((await h.store.withOrder(ORDER_HASH, (tx) => tx.getTicket(0)))?.state).toBe('expired');
    return w;
  }
  const outcomeUnknown = (h: ReturnType<typeof harness>) => h.events.events.filter((e) => e.type === 'stage' && e.stage === 'fill.sent' && e.detail?.outcome === 'unknown');

  test('TC-SDK-BUG-1610-01: it signed, and ticket.expired came before the restart → resume closes it sent, outcome unknown, never prepared again; the settlement takes it up', async () => {
    const h = harness({ script: ['commit'] });
    // Its lease ends as the replica restarts.
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 360_000)));
    const { executor, settler } = await expiredBeforeRestart(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', txRef: '', sentAtMs: START - 1_000, reason: expect.stringContaining('outcome unknown') });
    expect(h.calls).toHaveLength(0);
    // Past `no-fill`: the settlement loads the fill; this harness has no source chain to settle on.
    await expect(settler.selfSettle(ORDER_HASH)).rejects.toMatchObject({ reason: 'no-delivery-key' });
    executor.stop();
    // A closed fill is not resumed again.
    const next = wired(h).executor;
    await next.start();
    await flush();
    expect(outcomeUnknown(h)).toHaveLength(1);
    next.stop();
  });

  test('TC-SDK-BUG-1610-02: its lease still runs when the expired ticket is delivered → tracked, closed sent once the lease ends, never prepared again', async () => {
    const h = harness({ script: ['commit'] });
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 370_000)));
    const { executor } = await expiredBeforeRestart(h);
    await expect(executor.deliver(ORDER_HASH, 0)).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('another replica') });
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending' });
    h.clock.advance(10_001);
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', reason: expect.stringContaining('outcome unknown') });
    expect(h.calls).toHaveLength(0);
  });

  test('TC-SDK-BUG-1610-03: a claim that never signed is not resumed once its ticket expired: nothing went out, no-receipt as before', async () => {
    const h = harness({ script: ['commit'] });
    const { sentAtMs: _signed, ...unsigned } = dead(START + 10_000);
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(unsigned));
    const { executor } = await expiredBeforeRestart(h);
    await executor.start();
    await flush();
    expect(h.events.events).not.toContainEqual(expect.objectContaining({ stage: 'fill.refused' }));
    await expect(executor.deliver(ORDER_HASH, 0)).resolves.toMatchObject({ status: 'refused', reason: 'no-receipt' });
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending' });
    expect(h.calls).toHaveLength(0);
    executor.stop();
  });

  test('TC-SDK-BUG-1610-07: a pending EVM-chain fill with sentAtMs is left to its nonce: resume and deliver never close it', async () => {
    const h = harness({ script: ['commit'] });
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill({ ...dead(START + 10_000), chain: SOURCE }));
    const { executor } = await expiredBeforeRestart(h);
    await executor.start();
    await flush();
    await expect(executor.deliver(ORDER_HASH, 0)).resolves.toMatchObject({ status: 'refused', reason: 'no-receipt' });
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending', chain: SOURCE });
    expect(outcomeUnknown(h)).toHaveLength(0);
    executor.stop();
  });

  test('TC-SDK-BUG-1610-04: the replica that signed restarts after ticket.expired → its own claim is closed at once, though its lease still runs', async () => {
    const h = harness({ script: ['commit'] });
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill({ ...dead(START + 420_000), owner: 'replica-1' }));
    const { executor } = await expiredBeforeRestart(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', reason: expect.stringContaining('outcome unknown') });
    executor.stop();
  });

  const expiredStages = (h: ReturnType<typeof harness>) => h.events.events.filter((e) => e.type === 'stage' && e.stage === 'fill.expired');
  const unfilled = (result = 'NO_SHOW') => ({ state: 'failed', txRef: '', reason: expect.stringContaining(`expired: ticket.expired ${result}`) });
  /** The harness ticket's validUntil is START + 300 s; `expiredBeforeRestart` leaves the clock 60 s past it. */
  const PAST_LATE_COMMIT = 300_000 + CANTON_LATE_COMMIT_MS - 360_000;
  const sentUnknown = (): FillRecord => {
    const { owner: _o, leaseUntilMs: _l, ...rest } = dead(0);
    return { ...rest, state: 'sent', reason: 'outcome unknown: the submit answer was lost', sentAtMs: START };
  };
  const expiredTicket = (h: ReturnType<typeof harness>, result: string): TicketRecord =>
    ({ ...receipted(h), state: 'expired', expired: { type: 'ticket.expired', orderHash: ORDER_HASH, attempt: 0, result } }) as unknown as TicketRecord;

  test('TC-SDK-BUG-1710-05: ticket.expired NO_SHOW over a signed claim → sent at resume as before; failed once no commit can land, on the next sweep; fill.expired once', async () => {
    const h = harness({ script: ['commit'] });
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 360_000)));
    const { executor } = await expiredBeforeRestart(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent', reason: expect.stringContaining('outcome unknown') });
    h.clock.advance(PAST_LATE_COMMIT - 1);
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ state: 'sent' });
    // The executor sweep runs every nonceLeaseTtlMs (60 s here).
    h.clock.advance(60_000);
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ ...unfilled(), sentAtMs: START - 1_000 });
    h.clock.advance(120_000);
    await flush();
    expect(expiredStages(h)).toEqual([expect.objectContaining({ orderHash: ORDER_HASH, attempt: 0, detail: { chain: 'canton', reason: expect.stringContaining('NO_SHOW') } })]);
    expect(h.calls).toHaveLength(0);
    executor.stop();
  });

  test('TC-SDK-BUG-1710-06: a claim still pending under a long lease is closed failed once no commit can land, not left to the lease; never prepared', async () => {
    const h = harness({ script: ['commit'] });
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 3_600_000)));
    const { executor } = await expiredBeforeRestart(h);
    h.clock.advance(PAST_LATE_COMMIT);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject(unfilled());
    await expect(executor.deliver(ORDER_HASH, 0)).resolves.toMatchObject({ status: 'refused', reason: 'no-receipt' });
    expect(h.calls).toHaveLength(0);
    executor.stop();
  });

  test.each(['NO_SHOW', 'NO_SHOW_UNCONFIRMED', 'EXEMPT'])('TC-SDK-BUG-1710-07: a store whose ticket expired %s with the fill sent, outcome unknown, is closed failed on resume', async (result) => {
    const h = harness({ script: [] });
    await h.seed(expiredTicket(h, result));
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(sentUnknown()));
    h.clock.advance(300_000 + CANTON_LATE_COMMIT_MS);
    const { executor } = wired(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject({ ...unfilled(result), sentAtMs: START });
    expect(expiredStages(h)).toHaveLength(1);
    executor.stop();
  });

  test('TC-SDK-BUG-1710-08: left as they are — ticket.expired FILLED, no ticket.expired, a confirmed fill or one sent with its update id, an unsigned claim, an EVM fill, attestations held (verified or not yet checked) or a settlement held, or a resume just before validUntil + CANTON_LATE_COMMIT_MS', async () => {
    const attested = (tx: OrderTransaction) => tx.putAttestations({ orderHash: ORDER_HASH, attempt: 0, channel: 'ws', raw: new Uint8Array([123, 125]), verified: true, receivedAtMs: START });
    // Received, not yet checked (settler `load` keeps it `verified: false` with no reason).
    const received = (tx: OrderTransaction) => tx.putAttestations({ orderHash: ORDER_HASH, attempt: 0, channel: 'ws', raw: new Uint8Array([123, 125]), verified: false, receivedAtMs: START });
    const settling = (tx: OrderTransaction) => tx.putSettlement({ orderHash: ORDER_HASH, attempt: 0, state: 'pending', chain: SOURCE, updatedAtMs: START });
    const cases: { ticket: (h: ReturnType<typeof harness>) => TicketRecord; fill: FillRecord; at: number; held?: (tx: OrderTransaction) => Promise<void> }[] = [
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS, held: attested },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS, held: received },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS, held: settling },
      { ticket: (h) => expiredTicket(h, 'FILLED'), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => receipted(h), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: { ...sentUnknown(), state: 'confirmed', txRef: 'upd-1' }, at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: { ...sentUnknown(), txRef: 'upd-1' }, at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: (({ sentAtMs: _s, ...unsigned }) => unsigned)(dead(START + 10_000)), at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: { ...sentUnknown(), chain: SOURCE }, at: CANTON_LATE_COMMIT_MS },
      { ticket: (h) => expiredTicket(h, 'NO_SHOW'), fill: sentUnknown(), at: CANTON_LATE_COMMIT_MS - 1 },
    ];
    for (const c of cases) {
      const h = harness({ script: [] });
      await h.seed(c.ticket(h));
      await h.store.withOrder(ORDER_HASH, async (tx) => {
        await tx.putFill(c.fill);
        await c.held?.(tx);
      });
      h.clock.advance(300_000 + c.at);
      const { executor } = wired(h);
      await executor.start();
      await flush();
      await expect(h.fill()).resolves.toMatchObject({ state: c.fill.state });
      expect(expiredStages(h)).toHaveLength(0);
      executor.stop();
    }
  });

  test('TC-SDK-BUG-1710-10: a set that failed verification does not hold the fill: closed failed once no commit can land', async () => {
    const h = harness({ script: [] });
    await h.seed(expiredTicket(h, 'NO_SHOW'));
    await h.store.withOrder(ORDER_HASH, async (tx) => {
      await tx.putFill(sentUnknown());
      await tx.putAttestations({ orderHash: ORDER_HASH, attempt: 0, channel: 'ws', raw: new Uint8Array([123, 125]), verified: false, reason: 'mismatch: fillRef', receivedAtMs: START });
    });
    h.clock.advance(300_000 + CANTON_LATE_COMMIT_MS);
    const { executor } = wired(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject(unfilled());
    executor.stop();
  });

  test('TC-SDK-BUG-1710-09: a fill closed failed still loads for settlement — an attested proof that comes settles it (past no-fill)', async () => {
    const h = harness({ script: [] });
    await h.seed(expiredTicket(h, 'NO_SHOW'));
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(sentUnknown()));
    h.clock.advance(300_000 + CANTON_LATE_COMMIT_MS);
    const { executor, settler } = wired(h);
    await executor.start();
    await flush();
    await expect(h.fill()).resolves.toMatchObject(unfilled());
    // This harness has no source chain to settle on: past `no-fill`, the settlement stops at the delivery key.
    await expect(settler.selfSettle(ORDER_HASH)).rejects.toMatchObject({ reason: 'no-delivery-key' });
    executor.stop();
  });

  test('TC-SDK-BUG-1610-05: resume still delivers a receipted ticket only once its receipt went out', async () => {
    const h = harness({ script: ['commit'] });
    const { sentAtMs: _sent, ...notYetSent } = receipted(h);
    for (const ticket of [notYetSent, { ...receipted(h), unsent: true as const }]) {
      await h.seed(ticket);
      const { executor } = wired(h);
      await executor.start();
      await flush();
      executor.stop();
    }
    expect(h.events.events).not.toContainEqual(expect.objectContaining({ stage: 'fill.refused' }));
    await expect(h.fill()).resolves.toBeUndefined();
  });

  test('TC-SDK-BUG-1610-06: a stopped delivery waits on no lease: nothing runs once it ends', async () => {
    const h = harness({ script: ['closed-at-prepare'] });
    await h.seed(h.ticket);
    await h.store.withOrder(ORDER_HASH, (tx) => tx.putFill(dead(START + 10_000)));
    const stopped = h.make('replica-1');
    stopped.stop();
    await expect(h.run(stopped)).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('another replica') });
    await h.advance(10_001);
    expect(h.calls).toHaveLength(0);
  });
});
