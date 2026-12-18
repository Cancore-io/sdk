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
import type { FillRecord, TicketRecord } from '../store';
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

function harness(opts: { validUntilSec?: number; validFromSec?: number; script: Step[]; beforeSign?: (call: number) => Promise<void> }) {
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
  const submits: string[] = [];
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
      await opts.beforeSign?.(calls.length);
      await hooks.onSigned?.('op-1');
      submits.push(step);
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
  return { clock, store, events, ticket, run, fill, seed, advance, calls, asked, submits, make, operations, signer };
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

describe('Canton delivery: a replica that lost its claim while signing (BUG-1969)', () => {
  test('TC-SDK-BUG-1969-01: replica A signs longer than its lease, replica B takes the claim over and commits → A submits nothing, the fill stays B\'s confirmed', async () => {
    const h = harness({
      script: ['commit', 'commit'],
      beforeSign: async (call) => {
        if (call !== 1) return;
        h.clock.advance(60_001);
        await expect(h.run(h.make('replica-2'))).resolves.toMatchObject({ status: 'sent' });
      },
    });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('took the delivery over') });
    expect(h.calls).toHaveLength(2);
    expect(h.submits).toHaveLength(1);
    await expect(h.fill()).resolves.toMatchObject({ state: 'confirmed', txRef: 'upd-1' });
    expect(h.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    await h.advance(120_000);
    expect(h.calls).toHaveLength(2);
  });

  test('TC-SDK-BUG-1969-02: B still holds the claim when A finishes signing → A submits nothing, keeps no sentAtMs of its own, looks again once B\'s lease ends', async () => {
    const h = harness({
      script: ['commit', 'closed-at-prepare'],
      beforeSign: async (call) => {
        if (call !== 1) return;
        h.clock.advance(60_001);
        await h.store.withOrder(ORDER_HASH, async (tx) => {
          const fill = (await tx.getFill(0))!;
          await tx.putFill({ ...fill, owner: 'replica-2', leaseUntilMs: h.clock.now() + 60_000 });
        });
      },
    });
    await h.seed(h.ticket);
    await expect(h.run()).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('took the delivery over') });
    expect(h.submits).toHaveLength(0);
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending', owner: 'replica-2' });
    expect((await h.fill())?.sentAtMs).toBeUndefined();
    await h.advance(59_999);
    expect(h.calls).toHaveLength(1);
    await h.advance(2);
    expect(h.calls).toHaveLength(2);
  });

  test('TC-SDK-BUG-1969-03: A is stopped while it signs and loses its claim → it submits nothing and schedules no look again', async () => {
    const a = { delivery: undefined as CantonDelivery | undefined };
    const h = harness({
      script: ['commit'],
      beforeSign: async () => {
        a.delivery!.stop();
        h.clock.advance(60_001);
        await h.store.withOrder(ORDER_HASH, async (tx) => {
          const fill = (await tx.getFill(0))!;
          await tx.putFill({ ...fill, owner: 'replica-2', leaseUntilMs: h.clock.now() + 60_000 });
        });
      },
    });
    a.delivery = h.make('replica-1');
    await h.seed(h.ticket);
    await expect(h.run(a.delivery)).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('took the delivery over') });
    await h.advance(120_000);
    expect(h.calls).toHaveLength(1);
    expect(h.submits).toHaveLength(0);
  });

  test('TC-SDK-BUG-1969-04: A is stopped after it scheduled its look again → B\'s lease ends, nothing runs, A never claims, signs or submits again', async () => {
    const h = harness({
      script: ['commit', 'commit'],
      beforeSign: async (call) => {
        if (call !== 1) return;
        h.clock.advance(60_001);
        await h.store.withOrder(ORDER_HASH, async (tx) => {
          const fill = (await tx.getFill(0))!;
          await tx.putFill({ ...fill, owner: 'replica-2', leaseUntilMs: h.clock.now() + 60_000 });
        });
      },
    });
    const a = h.make('replica-1');
    await h.seed(h.ticket);
    await expect(h.run(a)).resolves.toMatchObject({ status: 'tracking', detail: expect.stringContaining('took the delivery over') });
    a.stop();
    await h.advance(120_000);
    expect(h.calls).toHaveLength(1);
    expect(h.submits).toHaveLength(0);
    await expect(h.fill()).resolves.toMatchObject({ state: 'pending', owner: 'replica-2' });
  });
});
