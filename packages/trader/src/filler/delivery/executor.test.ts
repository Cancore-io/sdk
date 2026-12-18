import { FILL_TICKET_DOMAIN, FILL_TICKET_TYPES, fillerIdHash, repayToFromEvm, type Hex, type OrderJson, type TicketJson } from '@cancore/contracts';
import { CANCORE_ROUTER_ABI, IBURN_MINT_ERC20_ABI } from '@cancore/contracts';
import { ChainClient, ChainReadError, FillerChains, fillDepth, hashOrder, readAtDepth, type ChainConfig, type OpenDepth } from '../chain';
import { encodeFunctionCall, entryOf, type AbiEntry } from '../chain/abi';
import type { FillerEvent, GasSpentEvent, StageEvent } from '../events';
import { stoppableClock } from '../runtime';
import type { FillSigner } from '../signer';
import type { TransactionSigner } from '../signer';
import type { FillerStore, TicketRecord } from '../store';
import {
  createRecordingEventSink,
  createRecordingLogger,
  createTestFillSigner,
  createTestTypedDataSigner,
  decodeSignedTransaction,
  FakeChain,
  FakeClock,
  InMemoryFillerStore,
} from '../testing';
import { Executor, type DeliveryOptions, type ExecutorOptions } from './executor';
import { LeaseLostError, REPLACEMENT_FEE_CAP_MULTIPLE, TransactionDriver, type SuspectNonce } from './transactions';

const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OTHER_KEY: Hex = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const TICKET_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const SRC_ROUTER: Hex = '0x5656565656565656565656565656565656565656';
const DST_ROUTER: Hex = '0x1111111111111111111111111111111111111111';
const TOKEN: Hex = '0x00000000000000000000000000000000000000aa';
const RECIPIENT: Hex = `0x${'0b'.repeat(20)}`;
const FILLER = 'acme-1';
const DST = 'eip155:1' as const;

const fillSigner = createTestFillSigner(FILL_KEY);
const ticketSigner = createTestTypedDataSigner(TICKET_KEY);
const POLICY: ChainConfig = { router: DST_ROUTER, openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 0n };
const TIMING: DeliveryOptions = { pollIntervalMs: 1_000, replaceAfterMs: 10_000, nonceLeaseTtlMs: 5_000 };

const flush = async () => {
  for (let i = 0; i < 80; i++) await new Promise((resolve) => setImmediate(resolve));
};

interface WorldOptions {
  /** Seconds from now to `validUntil`. Default 300. */
  ttlS?: number;
  amountOut?: bigint;
  /** Overrides of the issued ticket. */
  ticket?: Partial<TicketJson>;
  /** Ticket state stored. Default `receipted`, sent. */
  state?: TicketRecord['state'];
  allowance?: bigint;
  delivery?: DeliveryOptions;
  chain?: Partial<ChainConfig>;
}

/** A BSC → Ethereum order, its ticket receipted, the filler stocked on the fake destination; the fake chain's clock follows the process clock. */
async function world(options: WorldOptions = {}) {
  const clock = new FakeClock();
  const nowS = BigInt(Math.floor(clock.now() / 1000));
  const dst = new FakeChain(1n, 'eth');
  dst.setTimestamp(dst.head, nowS);
  dst.blockTime = 1n;
  const store = new InMemoryFillerStore(clock);
  const order: OrderJson = {
    user: '0x2222222222222222222222222222222222222222',
    originChainId: '56',
    inputToken: '0x0000000000000000000000000000000000000056',
    inputAmount: '105',
    destination: `0x${'00'.repeat(31)}01`,
    outputAsset: `0x${'00'.repeat(12)}${TOKEN.slice(2)}`,
    minReceived: '99',
    recipient: `0x${'00'.repeat(12)}${RECIPIENT.slice(2)}`,
    createdAt: String(nowS - 60n),
    fillDeadline: String(nowS + 3_600n),
    feeBps: '500',
    fillerId: fillerIdHash(FILLER),
  };
  const orderHash = hashOrder(order, { chainId: 56n, router: SRC_ROUTER });
  const validUntil = nowS + BigInt(options.ttlS ?? 300);
  const ticket: TicketJson = {
    orderHash,
    fillerId: fillerIdHash(FILLER),
    deliveryKey: fillSigner.address.toLowerCase() as Hex,
    repayTo: repayToFromEvm(fillSigner.address),
    attempt: 0,
    validFrom: String(nowS - 5n),
    validUntil: String(validUntil),
    ...options.ticket,
  };
  const ticketSig = await ticketSigner.signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: { ...ticket } });
  const amountOut = options.amountOut ?? 100n;
  const record: TicketRecord = {
    orderHash,
    attempt: 0,
    state: options.state ?? 'receipted',
    offer: { type: 'ticket.offer', id: 'o1', fillerId: FILLER, sentAt: clock.now(), sig: '0x', orderHash, attempt: 0, order, amountOut: amountOut.toString(), validFrom: ticket.validFrom, validUntil: String(validUntil), acceptBy: clock.now() } as never,
    issued: { type: 'ticket.issued', id: 'i1', fillerId: FILLER, sentAt: clock.now(), sig: '0x', form: 'evm', orderHash, attempt: 0, ticket, ticketSig } as never,
    receipt: { type: 'ticket.receipt', id: 'r1' } as never,
    sentAtMs: clock.now(),
    updatedAtMs: clock.now(),
  };
  await store.withOrder(orderHash, (tx) => tx.putTicket(record));
  dst.router(DST_ROUTER);
  dst.token(TOKEN).setBalance(fillSigner.address, 1_000n).approve(fillSigner.address, DST_ROUTER, options.allowance ?? 1_000n);

  const events = createRecordingEventSink();
  const logger = createRecordingLogger();
  const chains = new FillerChains({ [DST]: [dst] }, { [DST]: { ...POLICY, ...options.chain } }, logger);
  const receipted = async (hash: Hex, attempt: number) => {
    const r = await store.withOrder(hash, (tx) => tx.getTicket(attempt));
    return r?.state === 'receipted' && r.sentAtMs !== undefined && r.receipt ? r : undefined;
  };
  const executor = (instanceId = 'r1', delivery: DeliveryOptions = { ...TIMING, ...options.delivery }, extra: Partial<ExecutorOptions> = {}) =>
    new Executor({ store, chains, fillSigners: { 'eip155:56': fillSigner, [DST]: fillSigner }, fillerId: FILLER, receipted, instanceId, clock, logger, events, delivery, ...extra });

  /** Moves the process clock and the chain together, a second at a time: one block per second, mining the mempool. */
  const tick = async (ms: number, mine = true) => {
    for (let left = ms; left > 0; left -= 1_000) {
      clock.advance(Math.min(1_000, left));
      const target = BigInt(Math.floor(clock.now() / 1000));
      while (mine && dst.timestampOf(dst.head) < target) dst.mine();
      await flush();
    }
  };
  const fills = () => [...dst.minedTransactions.values(), ...dst.mempool.values()].filter((t) => t.to === DST_ROUTER);
  const stages = (stage: string) => events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === stage);
  return { clock, dst, store, order, orderHash, ticket, ticketSig, validUntil, nowS, events, logger, chains, executor, tick, fills, stages };
}

const fillOf = (w: Awaited<ReturnType<typeof world>>) => w.store.withOrder(w.orderHash, (tx) => tx.getFill(0));

describe('Executor — fill (T-25)', () => {
  test('sends fill(order, amount, ticket, ticketSig) from the delivery key the ticket names; filled once fillConfirmations deep', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const result = await executor.deliver(w.orderHash, 0);
    expect(result).toMatchObject({ status: 'sent' });

    const [sent] = w.fills();
    expect(sent!.from).toBe(fillSigner.address.toLowerCase());
    expect(sent!.hash).toBe(result.txHash);
    expect(w.stages('fill.sent')[0]!.detail).toMatchObject({ nonce: '0', txHash: result.txHash });

    await w.tick(1_000); // mined: 1 deep of 3
    expect((await fillOf(w))!).toMatchObject({ state: 'included', txRef: result.txHash, received: '100' });
    expect(w.events.events.some((e) => e.type === 'filled')).toBe(false);

    await w.tick(2_000); // 3 deep
    const fill = await fillOf(w);
    expect(fill).toMatchObject({ state: 'confirmed', amount: '100', nonce: '0' });
    expect(fill!.inclusion).toMatchObject({ blockHash: w.dst.blockHash(BigInt(fill!.inclusion!.blockNumber)) });
    expect(fill!.inclusion!.receipt).toMatchObject({ transactionHash: result.txHash });
    expect(w.events.events.filter((e) => e.type === 'filled')).toEqual([{ type: 'filled', orderHash: w.orderHash, attempt: 0, txHash: result.txHash, amount: '100' }]);
    expect(w.stages('fill.confirmed')[0]!.detail).toMatchObject({ gasUsed: '95000', replacements: 0 });
    expect(await w.store.withOrder(w.orderHash, (tx) => tx.getTicket(0))).toMatchObject({ state: 'filled' });
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toEqual([]);
    expect(w.dst.token(TOKEN).balances.get(RECIPIENT)).toBe(100n);
    executor.stop();
  });

  test('CAN-2808: openConfirmations "finalized" and no fillConfirmations: the fill is done once the finalized block reaches it, however deep it is', async () => {
    const w = await world({ chain: { openConfirmations: 'finalized' } });
    w.dst.finalized = w.dst.head;
    const executor = w.executor();
    await executor.start();
    const result = await executor.deliver(w.orderHash, 0);
    await w.tick(10_000);
    const included = await fillOf(w);
    expect(included).toMatchObject({ state: 'included', txRef: result.txHash });
    const inclusionBlock = BigInt(included!.inclusion!.blockNumber);
    expect(w.dst.head - inclusionBlock + 1n).toBeGreaterThanOrEqual(10n);

    w.dst.finalized = inclusionBlock - 1n;
    await w.tick(1_000);
    expect(await fillOf(w)).toMatchObject({ state: 'included' });

    w.dst.finalized = inclusionBlock;
    await w.tick(1_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: result.txHash });
    executor.stop();
  });

  test('CAN-2808: an explicit fillConfirmations wins over a finality tag in openConfirmations', async () => {
    const w = await world({ chain: { openConfirmations: 'finalized', fillConfirmations: 3 } });
    w.dst.finalized = w.dst.head;
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed' });
    executor.stop();
  });

  test('a fee-on-transfer output: the hook over-sends and the router measures what arrived (T-26)', async () => {
    const w = await world({ delivery: { fillAmount: ({ amountOut }) => (amountOut * 10_000n + 9_899n) / 9_900n } });
    w.dst.token(TOKEN).transferFeeBps = 100n;
    const executor = w.executor();
    await executor.start();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', amount: '102', received: '101' });
    expect(w.dst.token(TOKEN).balances.get(RECIPIENT)).toBe(101n);
    executor.stop();
  });

  test('the same attempt asked twice, in one process or after a restart, sends one fill', async () => {
    const w = await world();
    const a = w.executor('r1');
    await a.start();
    const [first, second] = await Promise.all([a.deliver(w.orderHash, 0), a.deliver(w.orderHash, 0)]);
    expect(first).toBe(second);
    a.stop();
    const b = w.executor('r2');
    expect(await b.deliver(w.orderHash, 0)).toMatchObject({ status: 'tracking', txHash: first.txHash });
    expect(w.fills()).toHaveLength(1);
  });
});

describe('Executor — nothing is sent', () => {
  const sendCalls = (w: Awaited<ReturnType<typeof world>>) => w.dst.calls.filter((c) => c.method === 'eth_sendRawTransaction');

  test.each<[string, WorldOptions, string]>([
    ['no ticket.receipt went out (T-22)', { state: 'checking' }, 'no-receipt'],
    ['less than sendGuard left to validUntil (T-29)', { ttlS: 29 }, 'send-guard'],
    ['validUntil has passed', { ttlS: -1 }, 'send-guard'],
    ['the issued ticket names another delivery key (S13)', { ticket: { deliveryKey: createTestFillSigner(OTHER_KEY).address.toLowerCase() as Hex } }, 'ticket-mismatch'],
    ['the issued ticket names another payee (S13)', { ticket: { repayTo: repayToFromEvm(RECIPIENT) } }, 'ticket-mismatch'],
    ['the amount is below minReceived', { amountOut: 98n }, 'below-min-received'],
  ])('%s', async (_, options, reason) => {
    const w = await world(options);
    const result = await w.executor().deliver(w.orderHash, 0);
    expect(result).toMatchObject({ status: 'refused', reason });
    expect(sendCalls(w)).toHaveLength(0);
    expect(w.stages('fill.refused')[0]!.detail).toMatchObject({ reason });
  });

  test('exactly sendGuard left: sent (the guard is inclusive of its bound)', async () => {
    const w = await world({ ttlS: 30 });
    expect(await w.executor().deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
  });

  test('filled(orderHash) already true (recovery): refused, no transaction', async () => {
    const w = await world();
    w.dst.router(DST_ROUTER).filled.set(w.orderHash.toLowerCase(), 50n);
    expect(await w.executor().deliver(w.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'already-filled' });
    expect(sendCalls(w)).toHaveLength(0);
  });

  test('eth_estimateGas reverts: the custom error is named, the attempt closed failed', async () => {
    const w = await world();
    w.dst.token(TOKEN).setBalance(fillSigner.address, 1n);
    expect(await w.executor().deliver(w.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'reverted', detail: 'TransferFailed()' });
    expect(await fillOf(w)).toMatchObject({ state: 'failed' });
    expect(sendCalls(w)).toHaveLength(0);
  });
});

describe('Executor — validFrom on chain time (CAN-2986)', () => {
  const sendCalls = (w: Awaited<ReturnType<typeof world>>) => w.dst.calls.filter((c) => c.method === 'eth_sendRawTransaction');
  const estimateCalls = (w: Awaited<ReturnType<typeof world>>) => w.dst.calls.filter((c) => c.method === 'eth_estimateGas');
  // FakeChain estimates at head + 1, while a real node estimates on the latest block itself: the fake is more permissive,
  // so a test that wants the router to see a block short of validFrom moves the head further back than one block.

  test('the latest block exactly at validFrom: sent at once (the router refuses only block.timestamp < validFrom)', async () => {
    const w = await world();
    w.dst.setTimestamp(w.dst.head, BigInt(w.ticket.validFrom));
    const executor = w.executor();
    await executor.start();

    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    expect(w.fills()).toHaveLength(1);
    executor.stop();
  });

  test('a chain-lag wait is logged, and stops polling once the executor is stopped', async () => {
    const w = await world();
    w.dst.blockTime = 12n;
    w.dst.setTimestamp(w.dst.head, w.nowS - 10n);
    const executor = w.executor();
    await executor.start();

    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting' });
    expect(w.logger.entries.some((e) => e.message === 'delivery: not sent yet, the latest block is short of validFrom' && String(e.fields?.detail ?? '').startsWith('validFrom not reached on chain'))).toBe(true);

    executor.stop();
    w.dst.mine();
    await w.tick(3_000, false);
    expect(estimateCalls(w)).toHaveLength(0);
    expect(sendCalls(w)).toHaveLength(0);
  });

  test('the latest block lags the clock past validFrom: waits for a block at or after validFrom, then sends', async () => {
    const w = await world();
    w.dst.blockTime = 12n;
    w.dst.setTimestamp(w.dst.head, w.nowS - 10n);
    const executor = w.executor();
    await executor.start();

    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting' });
    expect(estimateCalls(w)).toHaveLength(0);
    expect(sendCalls(w)).toHaveLength(0);
    expect(w.stages('fill.refused')).toHaveLength(0);

    w.dst.mine();
    await w.tick(1_000, false);
    expect(w.fills()).toHaveLength(1);
    expect(w.stages('fill.sent')).toHaveLength(1);
    executor.stop();
  });

  test('the latest block unreadable: waiting, nothing estimated or sent, read again on the next poll', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const driver = executor.driver(DST)!;
    const chainTime = driver.chainTime.bind(driver);
    driver.chainTime = async () => {
      throw new Error('endpoint down');
    };

    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting', detail: 'latest block unreadable: endpoint down' });
    expect(estimateCalls(w)).toHaveLength(0);

    driver.chainTime = chainTime;
    await w.tick(1_000);
    expect(w.fills()).toHaveLength(1);
    executor.stop();
  });

  test('eth_estimateGas reverts TicketNotYetValid(): retried, the attempt stays open, sent once the chain is there', async () => {
    const w = await world();
    w.dst.blockTime = 12n;
    w.dst.setTimestamp(w.dst.head, w.nowS - 20n);
    const executor = w.executor();
    await executor.start();
    const driver = executor.driver(DST)!;
    const chainTime = driver.chainTime.bind(driver);
    driver.chainTime = async () => BigInt(w.ticket.validFrom);

    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting', detail: 'eth_estimateGas: TicketNotYetValid()' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending' });
    expect(w.stages('fill.refused')).toHaveLength(0);
    expect(sendCalls(w)).toHaveLength(0);

    driver.chainTime = chainTime;
    w.dst.mine(2n);
    await w.tick(1_000, false);
    expect(w.fills()).toHaveLength(1);
    expect(w.stages('fill.refused')).toHaveLength(0);
    executor.stop();
  });
});

describe('Executor — router allowance', () => {
  test('short allowance: approve(router, configured limit) first, then the fill; never unlimited', async () => {
    const w = await world({ allowance: 0n, delivery: { approvals: { [DST]: { [TOKEN]: 5_000n } } } });
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(w.stages('approve.sent')[0]!.detail).toMatchObject({ token: TOKEN, amount: '5000' });
    await w.tick(1_000);
    expect(await delivering).toMatchObject({ status: 'sent' });
    expect(w.dst.token(TOKEN).allowances.get(`${fillSigner.address.toLowerCase()}:${DST_ROUTER}`)).toBe(5_000n);
    const nonces = w.fills().map((t) => t.nonce);
    expect(nonces).toEqual([1n]);
    executor.stop();
  });

  test('no limit configured: approves exactly the amount of the fill', async () => {
    const w = await world({ allowance: 0n });
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(w.stages('approve.sent')[0]!.detail).toMatchObject({ amount: '100' });
    await w.tick(1_000);
    expect(await delivering).toMatchObject({ status: 'sent' });
    executor.stop();
  });

  test('a token that refuses to change a non-zero allowance is approved to zero first', async () => {
    const w = await world({ allowance: 10n, delivery: { approvals: { [DST]: { [TOKEN]: 5_000n } } } });
    w.dst.token(TOKEN).zeroFirst = true;
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(w.stages('approve.sent').map((s) => s.detail!.amount)).toEqual(['0']);
    await w.tick(4_000);
    expect(w.stages('approve.sent').map((s) => s.detail!.amount)).toEqual(['0', '5000']);
    await w.tick(2_000);
    expect(await delivering).toMatchObject({ status: 'sent' });
    executor.stop();
  });
});

describe('BUG-1588: the sweep keeps the router allowance topped up, not only the start', () => {
  // The ticket is not receipted: no fill at start spends the allowance these tests read.
  const LIMIT = 5_000n;
  const routerAllowance = (w: Awaited<ReturnType<typeof world>>) => String(w.dst.token(TOKEN).allowances.get(`${fillSigner.address.toLowerCase()}:${DST_ROUTER}`));
  const spendAllowanceTo = (w: Awaited<ReturnType<typeof world>>, left: bigint) => w.dst.token(TOKEN).approve(fillSigner.address, DST_ROUTER, left);

  test('BUG-1588-01: an allowance spent below half of its limit after start is approved back to the limit by the next sweep; exactly half is left alone', async () => {
    const w = await world({ state: 'checking', allowance: LIMIT, delivery: { approvals: { [DST]: { [TOKEN]: LIMIT } } } });
    const executor = w.executor();
    await executor.start();
    await w.tick(6_000);
    expect(w.stages('approve.sent')).toEqual([]);

    spendAllowanceTo(w, LIMIT / 2n);
    await w.tick(12_000);
    expect(w.stages('approve.sent')).toEqual([]);

    spendAllowanceTo(w, LIMIT / 2n - 1n);
    await w.tick(6_000);
    expect(w.stages('approve.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ token: TOKEN, amount: LIMIT.toString() })]);
    await w.tick(2_000);
    expect(routerAllowance(w)).toBe(LIMIT.toString());
    executor.stop();
  });

  test('BUG-1588-02: an approve still pending is not sent again by later sweeps of this replica or by a second replica; none once it lands', async () => {
    const w = await world({ state: 'checking', allowance: 1_000n, delivery: { approvals: { [DST]: { [TOKEN]: LIMIT } } } });
    w.dst.minTip = 10n ** 12n;
    const slowReplace = { ...TIMING, replaceAfterMs: 600_000, approvals: { [DST]: { [TOKEN]: LIMIT } } };
    const r1 = w.executor('r1', slowReplace);
    await r1.start();
    await flush();
    const r2 = w.executor('r2', slowReplace);
    await r2.start();
    await w.tick(16_000);
    expect(w.stages('approve.sent')).toHaveLength(1);

    w.dst.minTip = 0n;
    await w.tick(3_000);
    expect(routerAllowance(w)).toBe(LIMIT.toString());
    await w.tick(12_000);
    expect(w.stages('approve.sent')).toHaveLength(1);
    r1.stop();
    r2.stop();
  });

  test('BUG-1588-03: a limit configured under a mixed-case token address is topped up as well', async () => {
    const mixedCaseToken = `0x${TOKEN.slice(2, -2)}AA` as Hex;
    const w = await world({ state: 'checking', allowance: 0n, delivery: { approvals: { [DST]: { [mixedCaseToken]: LIMIT } } } });
    const executor = w.executor();
    await executor.start();
    await w.tick(2_000);
    expect(w.stages('approve.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ token: TOKEN, amount: LIMIT.toString() })]);
    expect(routerAllowance(w)).toBe(LIMIT.toString());
    executor.stop();
  });

  test('BUG-1588-04: a stopped executor tops up nothing, whatever the allowance falls to', async () => {
    const w = await world({ state: 'checking', allowance: LIMIT, delivery: { approvals: { [DST]: { [TOKEN]: LIMIT } } } });
    const executor = w.executor();
    await executor.start();
    executor.stop();
    spendAllowanceTo(w, 0n);
    await w.tick(12_000);
    expect(w.stages('approve.sent')).toEqual([]);
  });
});

describe('Executor — replace-by-fee (T-29)', () => {
  test('a stuck fill is replaced on the same nonce with both fees raised; the replacement confirms', async () => {
    const w = await world();
    w.dst.minTip = 10n ** 12n; // nothing at the market tip is mined
    const executor = w.executor();
    await executor.start();
    const first = await executor.deliver(w.orderHash, 0);
    await w.tick(10_000);
    const [replaced] = w.stages('fill.replaced');
    expect(replaced!.detail).toMatchObject({ from: first.txHash, nonce: '0' });
    const pending = [...w.dst.mempool.values()];
    expect(pending).toHaveLength(1);
    const original = decodeSignedTransaction((await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex))[0]!.transactions[0]!.raw);
    expect(pending[0]!.nonce).toBe(original.nonce);
    expect(pending[0]!.maxPriorityFeePerGas * 100n).toBeGreaterThanOrEqual(original.maxPriorityFeePerGas * 115n);
    expect(pending[0]!.maxFeePerGas * 100n).toBeGreaterThanOrEqual(original.maxFeePerGas * 115n);
    expect(pending[0]!.data).toBe(original.data);

    w.dst.minTip = 0n;
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: pending[0]!.hash });
    expect(w.stages('fill.confirmed')[0]!.detail).toMatchObject({ replacements: 1 });
    executor.stop();
  });

  test('no replacement above maxFeePerGasWei', async () => {
    const w = await world({ chain: { maxFeePerGasWei: 3_100_000_000n } });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor();
    await executor.deliver(w.orderHash, 0);
    await w.tick(12_000);
    expect(w.stages('fill.replaced')).toHaveLength(0);
    executor.stop();
  });

  test('the chain passed validUntil with the fill pending: no replacement of the fill; its nonce is freed by a transfer to self', async () => {
    const w = await world({ ttlS: 40 });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 60_000 });
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    await w.tick(45_000);
    expect(w.stages('fill.replaced')).toHaveLength(0);
    const [cancel] = [...w.dst.mempool.values()];
    expect(cancel).toMatchObject({ to: fillSigner.address.toLowerCase(), data: '0x', value: 0n, nonce: 0n });
    w.dst.minTip = 0n;
    await w.tick(1_000);
    expect(w.stages('fill.cancelled')).toHaveLength(0);
    await w.tick(2_000);
    expect(w.stages('fill.cancelled')).toHaveLength(1);
    expect(await fillOf(w)).toMatchObject({ state: 'failed', reason: expect.stringContaining('cancelled') });
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toEqual([]);
    executor.stop();
  });
});

describe('Executor — replacement caps (F-3, R-14, CAN-2299)', () => {
  const ME = fillSigner.address.toLowerCase() as Hex;
  const openNonce = async (w: Awaited<ReturnType<typeof world>>) => (await w.store.nonces.listOpen(DST, ME))[0];

  /** How many +15 % replacements fit under the 3× cap, from `first`. */
  const replacementsUnderCap = (first: bigint): number => {
    let fee = first;
    let n = 0;
    for (;;) {
      const next = (fee * 115n + 99n) / 100n;
      if (next > first * REPLACEMENT_FEE_CAP_MULTIPLE) return n;
      fee = next;
      n++;
    }
  };

  test('a stuck fill is replaced up to 3× its first fee, then capped once; the last bytes stay and are resent when dropped', async () => {
    const w = await world();
    w.dst.minTip = 10n ** 12n; // nothing at any tip the cap allows is mined
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    const first = decodeSignedTransaction((await openNonce(w))!.transactions[0]!.raw);
    await w.tick(150_000);

    expect(w.stages('fill.replaced')).toHaveLength(replacementsUnderCap(first.maxFeePerGas));
    const capped = w.stages('tx.capped');
    expect(capped).toHaveLength(1);
    expect(capped[0]!.detail).toMatchObject({ kind: 'fill', reason: 'relative-cap', nonce: '0' });
    const record = (await openNonce(w))!;
    for (const tx of record.transactions) expect(tx.maxFeePerGas).toBeLessThanOrEqual(first.maxFeePerGas * REPLACEMENT_FEE_CAP_MULTIPLE);
    const last = record.transactions.at(-1)!;
    expect(capped[0]!.detail).toMatchObject({ txHash: last.hash });

    // The node drops it: the same bytes go out again, no new transaction and no second tx.capped.
    w.dst.mempool.delete(`${ME}:0`);
    await w.tick(3_000);
    expect([...w.dst.mempool.values()].map((t) => t.hash)).toEqual([last.hash]);
    expect((await openNonce(w))!.transactions).toHaveLength(record.transactions.length);
    expect(w.stages('tx.capped')).toHaveLength(1);

    w.dst.minTip = 0n;
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: last.hash });
    executor.stop();
  });

  test('a fill at its 3× cap whose validUntil passes while the base fee stays high is cancelled, and the next nonce goes (review sdk#94)', async () => {
    const w = await world({ ttlS: 60, chain: { maxFeePerGasWei: 50_000_000_000n } });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 3_000 });
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    await w.tick(35_000);
    expect(w.stages('tx.capped')[0]!.detail).toMatchObject({ kind: 'fill', reason: 'relative-cap' });

    // The base fee stays ×10: the capped fill can never be mined; tips are no longer the obstacle.
    w.dst.baseFeePerGas *= 10n;
    w.dst.minTip = 0n;
    await w.tick(40_000);
    const mined = [...w.dst.minedTransactions.values()].filter((t) => t.from === ME);
    expect(mined).toHaveLength(1);
    expect(mined[0]).toMatchObject({ nonce: 0n, to: ME, data: '0x', value: 0n });
    expect(w.stages('fill.cancelled')).toHaveLength(1);
    expect(await openNonce(w)).toBeUndefined();
    const next = await executor.acquire(executor.driver(DST)!, async (lease) => lease);
    expect(next.nonce).toBe(1n);
    executor.stop();
  });

  test('BUG-1710-01: a fill whose cancel cannot be mined under maxFeePerGasWei is failed once the cancel is stale and validUntil passed fillConfirmations deep with the order unfilled; its nonce stays tracked and is freed later, with one final stage', async () => {
    const w = await world({ ttlS: 60, chain: { maxFeePerGasWei: 50_000_000_000n, fillConfirmations: 2 } });
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    // Base fee above the ceiling: neither the fill nor any cancel the ceiling allows can be mined.
    w.dst.baseFeePerGas = 100_000_000_000n;
    await w.tick(59_000);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    await w.tick(4_000);
    // Past validUntil, fillConfirmations deep: the cancel just sent may still free the nonce, so the fill waits for it.
    expect([...w.dst.mempool.values()][0]).toMatchObject({ to: ME, data: '0x' });
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    await w.tick(12_000);
    expect(await fillOf(w)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/^expired: validUntil/) });
    expect(w.stages('fill.expired')).toHaveLength(1);
    expect(await openNonce(w)).toBeDefined();
    expect(w.dst.router(DST_ROUTER).filled.has(w.orderHash)).toBe(false);

    w.dst.baseFeePerGas = 1_000_000_000n;
    await w.tick(15_000);
    expect(await openNonce(w)).toBeUndefined();
    expect(await fillOf(w)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/^expired: validUntil/) });
    expect(w.stages('fill.expired')).toHaveLength(1);
    expect(w.stages('fill.cancelled')).toHaveLength(0);
    executor.stop();
  });

  test('BUG-1710-02: past validUntil, a fill the router holds while the endpoint shows neither its receipt nor its spent nonce is never failed; it confirms once they show', async () => {
    const w = await world({ ttlS: 30, chain: { fillConfirmations: 2 } });
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    w.dst.hideReceipts = true;
    const request = w.dst.request.bind(w.dst);
    let lagging = true;
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> =>
      lagging && req.method === 'eth_getTransactionCount' ? ('0x0' as T) : request<T>(req);
    const filledReads = jest.spyOn(w.chains.get(DST)!.router, 'filled');
    await w.tick(50_000); // the cancel goes out past validUntil (31 s) and is stale from 41 s: the proof is looked for
    expect(filledReads).toHaveBeenCalledWith(w.orderHash, { blockHash: expect.stringMatching(/^0x/) });
    expect(w.dst.router(DST_ROUTER).filled.has(w.orderHash.toLowerCase())).toBe(true);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    expect(w.stages('fill.expired')).toHaveLength(0);
    lagging = false;
    w.dst.hideReceipts = false;
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: sent.txHash });
    executor.stop();
  });

  /** A fill priced at the ceiling, then a base fee above it: every replacement and cancel is refused by the ceiling. */
  async function cappedAtCeiling() {
    const w = await world({ ttlS: 60, chain: { maxFeePerGasWei: 2_500_000_000n, fillConfirmations: 2 } });
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    w.dst.baseFeePerGas = 3_000_000_000n;
    return { w, executor };
  }

  test('BUG-1710-03: with its cancel refused by the ceiling, the fill is failed at the first block fillConfirmations deep stamped after validUntil, never at one stamped validUntil', async () => {
    const { w, executor } = await cappedAtCeiling();
    await w.tick(15_000);
    expect(w.stages('tx.capped')[0]!.detail).toMatchObject({ kind: 'fill', reason: 'ceiling' });
    await w.tick(46_000);
    // The head is past validUntil; the block fillConfirmations deep is stamped validUntil itself, where the router still takes the fill.
    expect(w.dst.timestampOf(w.dst.head)).toBeGreaterThan(w.validUntil);
    expect(w.dst.timestampOf(w.dst.head - 1n)).toBe(w.validUntil);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    await w.tick(1_000);
    expect(await fillOf(w)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/^expired: validUntil/) });
    expect(w.stages('fill.expired')).toHaveLength(1);
    expect(w.dst.mempool.size).toBe(1);
    executor.stop();
  });

  test('BUG-1710-04: a failing read in the expiry proof does not hold the nonce: the dropped fill is broadcast again', async () => {
    const { w, executor } = await cappedAtCeiling();
    await w.tick(15_000);
    const driver = executor.driver(DST)!;
    const rawBlock = driver.rawBlock.bind(driver);
    // Only the proof reads a block by number here; the chain time (`latest`) stays readable.
    jest.spyOn(driver, 'rawBlock').mockImplementation(async (at) => (typeof at === 'bigint' ? Promise.reject(new Error('rpc down')) : rawBlock(at)));
    w.dst.mempool.clear();
    await w.tick(3_000);
    expect(w.dst.mempool.size).toBe(1);
    expect(w.logger.entries.some((e) => e.message === 'delivery: expiry proof failed, the nonce is driven on')).toBe(true);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    executor.stop();
  });

  test('BUG-1710-05: with openConfirmations "finalized", the proof reads the finalized block itself, once: failed only once that block is stamped after validUntil', async () => {
    const w = await world({ ttlS: 60, chain: { maxFeePerGasWei: 2_500_000_000n, openConfirmations: 'finalized' } });
    w.dst.finalized = w.dst.head;
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    w.dst.baseFeePerGas = 3_000_000_000n;
    const driver = executor.driver(DST)!;
    const reads = jest.spyOn(driver, 'rawBlock');
    await w.tick(62_000);
    expect(w.dst.timestampOf(w.dst.head)).toBeGreaterThan(w.validUntil);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    expect(reads.mock.calls.some(([at]) => at === 'finalized')).toBe(true);
    expect(reads.mock.calls.some(([at]) => typeof at === 'bigint')).toBe(false);

    w.dst.finalized = w.dst.head;
    await w.tick(1_000);
    expect(await fillOf(w)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/^expired: validUntil/) });
    expect(w.stages('fill.expired')).toHaveLength(1);
    expect(BigInt(String(w.stages('fill.expired')[0]!.detail!.block))).toBe(w.dst.finalized);
    executor.stop();
  });

  /** A settle of this replica's on the fake chain, priced at the market now and tracked by the executor. */
  async function trackedSettle(w: Awaited<ReturnType<typeof world>>, executor: Executor) {
    const driver = executor.driver(DST)!;
    // To self with no data: the fake chain executes it as a plain transfer.
    const { lease, tx } = await executor.acquire(driver, async (taken) => ({ lease: taken, tx: await driver.send(taken, { to: ME, data: '0x', value: 0n }, 21_000n, await driver.marketFees(), { kind: 'settle', orderHash: w.orderHash, attempt: 0 }, w.clock.now()) }));
    executor.watch(driver, lease);
    return tx;
  }

  test('base fee ×10: a settle keeps rising past 3× its first fee, up to maxFeePerGasWei, and lands before refundAfter', async () => {
    const w = await world({ chain: { maxFeePerGasWei: 50_000_000_000n } });
    const refundAfter = w.nowS + 7_200n;
    w.dst.router(DST_ROUTER).openIntent(w.orderHash, { refundAfter, openedAt: w.nowS - 60n });
    const executor = w.executor();
    await executor.start();
    const sent = await trackedSettle(w, executor);
    w.dst.baseFeePerGas *= 10n; // the settle priced before the rise no longer pays the base fee
    await w.tick(15_000);

    const [replaced] = w.stages('tx.replaced');
    expect(replaced!.detail).toMatchObject({ kind: 'settle', from: sent.hash });
    expect(BigInt(replaced!.detail!.maxFeePerGas as string)).toBeGreaterThan(sent.maxFeePerGas * REPLACEMENT_FEE_CAP_MULTIPLE);
    expect(BigInt(replaced!.detail!.maxFeePerGas as string)).toBeLessThanOrEqual(50_000_000_000n);
    expect(w.stages('tx.capped')).toHaveLength(0);
    const mined = [...w.dst.minedTransactions.values()].find((t) => t.from === ME && t.nonce === 0n);
    expect(mined).toBeDefined();
    expect(w.dst.timestampOf(mined!.blockNumber)).toBeLessThan(refundAfter);
    executor.stop();
  });

  test.each(['safe', 'finalized'] as const)('CAN-2808: openConfirmations "%s" and no fillConfirmations: a settle is done once that block reaches it, not one block earlier', async (tag) => {
    const w = await world({ chain: { openConfirmations: tag } });
    w.dst[tag] = 0n;
    const settled: Hex[] = [];
    const settleOpen = async (hash: Hex) => (await w.store.nonces.listOpen(DST, ME)).some((r) => r.transactions.some((t) => t.hash === hash));
    const executor = w.executor();
    executor.onSettleIncluded(async (_chain, tx) => { settled.push(tx.hash); });
    await executor.start();
    const sent = await trackedSettle(w, executor);
    await w.tick(10_000);
    const mined = w.dst.minedTransactions.get(sent.hash);
    expect(mined).toBeDefined();
    expect(w.dst.head - mined!.blockNumber + 1n).toBeGreaterThanOrEqual(10n);

    w.dst[tag] = mined!.blockNumber - 1n;
    await w.tick(1_000);
    expect(settled).toEqual([]);
    expect(await settleOpen(sent.hash)).toBe(true);

    w.dst[tag] = mined!.blockNumber;
    await w.tick(1_000);
    expect(settled).toEqual([sent.hash]);
    expect(await settleOpen(sent.hash)).toBe(false);
    executor.stop();
  });

  test('the same rise caps a fill at 3×: the policy differs by kind', async () => {
    const w = await world({ chain: { maxFeePerGasWei: 50_000_000_000n } });
    const executor = w.executor();
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    w.dst.baseFeePerGas *= 10n;
    await w.tick(15_000);
    expect(w.stages('fill.replaced')).toHaveLength(0);
    expect(w.stages('tx.capped')[0]!.detail).toMatchObject({ kind: 'fill', reason: 'relative-cap' });
    executor.stop();
  });

  test('a settle within settleUrgencyMs of refundAfter is priced at maxFeePerGasWei at once, then capped by it', async () => {
    const ceiling = 50_000_000_000n;
    const w = await world({ chain: { maxFeePerGasWei: ceiling } });
    // Urgent 30 s from now: two ordinary replacements first.
    const refundAfter = w.nowS + 3_630n;
    w.dst.router(DST_ROUTER).openIntent(w.orderHash, { refundAfter, openedAt: w.nowS - 60n });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', TIMING, { settleUrgencyMs: 3_600_000 });
    await executor.start();
    await trackedSettle(w, executor);
    await w.tick(25_000);
    const ordinary = w.stages('tx.replaced');
    expect(ordinary.length).toBeGreaterThanOrEqual(1);
    for (const r of ordinary) expect(r.detail).not.toHaveProperty('urgent');

    await w.tick(20_000);
    const urgent = w.stages('tx.replaced').filter((r) => r.detail?.urgent === true);
    expect(urgent).toHaveLength(1);
    expect(urgent[0]!.detail).toMatchObject({ kind: 'settle', maxFeePerGas: ceiling.toString() });

    await w.tick(20_000);
    const capped = w.stages('tx.capped');
    expect(capped).toHaveLength(1);
    expect(capped[0]!.detail).toMatchObject({ kind: 'settle', reason: 'ceiling', urgent: true });
    expect(w.stages('tx.replaced').filter((r) => r.detail?.urgent === true)).toHaveLength(1);
    executor.stop();
  });
});

describe('Executor — reorgs (T-30)', () => {
  test('a fill reorged out before validUntil is resent on its nonce and confirms', async () => {
    const w = await world();
    w.dst.dropOnReorg = true;
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    await w.tick(1_000);
    expect(await fillOf(w)).toMatchObject({ state: 'included' });
    const block = w.dst.minedTransactions.get(sent.txHash!)!.blockNumber;

    w.dst.reorg(block);
    expect(w.dst.minedTransactions.size).toBe(0);
    await w.tick(1_000, false);
    expect(w.stages('fill.reorged')).toHaveLength(1);
    expect(w.dst.pendingByHash(sent.txHash!)).toBeDefined(); // the same bytes, the same nonce

    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: sent.txHash });
    expect(w.events.events.filter((e: FillerEvent) => e.type === 'filled')).toHaveLength(1);
    executor.stop();
  });

  test('BUG-1556 S-01: a cancel counts only fillConfirmations deep; a reorg that mines the fill instead confirms the fill', async () => {
    const w = await world({ ttlS: 40 });
    const me = fillSigner.address.toLowerCase() as Hex;
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 60_000 });
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    const fillRaw = (await w.store.nonces.listOpen(DST, me))[0]!.transactions[0]!.raw;
    await w.tick(45_000);
    const [cancel] = [...w.dst.mempool.values()];
    expect(cancel).toMatchObject({ to: me, data: '0x', nonce: 0n });
    w.dst.minTip = 0n;
    await w.tick(1_000);
    const block = w.dst.minedTransactions.get(cancel!.hash)!.blockNumber;
    expect(w.dst.head - block + 1n).toBeLessThan(3n);
    expect(w.stages('fill.cancelled')).toHaveLength(0);
    expect(await fillOf(w)).not.toMatchObject({ state: 'failed' });
    expect((await w.store.nonces.listOpen(DST, me)).map((r) => r.nonce)).toEqual([0n]);

    w.dst.dropOnReorg = true;
    w.dst.reorg(block - 1n);
    w.dst.setTimestamp(w.dst.head + 1n, w.validUntil);
    await w.dst.request({ method: 'eth_sendRawTransaction', params: [fillRaw] });
    w.dst.mine();
    for (let i = 0; i < 6; i++) {
      w.clock.advance(1_000);
      w.dst.mine();
      await flush();
    }
    expect(w.stages('fill.cancelled')).toHaveLength(0);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed' });
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    executor.stop();
  });

  test('BUG-1556 S-01: a cancel reorged out before it is fillConfirmations deep keeps its nonce tracked, so the next nonce is not stuck behind a hole', async () => {
    const w = await world({ ttlS: 40 });
    const me = fillSigner.address.toLowerCase() as Hex;
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 60_000 });
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    await w.tick(45_000);
    const [cancel] = [...w.dst.mempool.values()];
    w.dst.minTip = 0n;
    await w.tick(1_000);
    const block = w.dst.minedTransactions.get(cancel!.hash)!.blockNumber;
    w.dst.dropOnReorg = true;
    w.dst.reorg(block);
    await w.tick(10_000);
    expect(BigInt(await w.dst.request<string>({ method: 'eth_getTransactionCount', params: [me, 'latest'] }))).toBe(1n);
    expect(w.stages('fill.cancelled')).toHaveLength(1);
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    executor.stop();
  });

  test('reorged out after validUntil: not resent; the inclusion proof (header + receipt) stays', async () => {
    const w = await world({ ttlS: 31, chain: { fillConfirmations: 50 } });
    w.dst.dropOnReorg = true;
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    await w.tick(1_000);
    const block = w.dst.minedTransactions.get(sent.txHash!)!.blockNumber;
    await w.tick(40_000);
    w.dst.reorg(block);
    await w.tick(1_000);
    expect(w.dst.pendingByHash(sent.txHash!)).toBeUndefined();
    const fill = await fillOf(w);
    expect(fill!.inclusion).toMatchObject({ blockNumber: block.toString(), receipt: { transactionHash: sent.txHash } });
    executor.stop();
  });
});

describe('Executor — one writer per nonce, restart (N-9, N-15, N-34)', () => {
  test('a second replica without the lease sends nothing on the nonce', async () => {
    const w = await world();
    const a = w.executor('r1');
    await a.start();
    await a.deliver(w.orderHash, 0);
    const [lease] = await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex);
    const b = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r2', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    await expect(b.send({ ...lease!, owner: 'r2' }, { to: DST_ROUTER, data: '0x', value: 0n }, 21_000n, { maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }, { kind: 'cancel' }, 0)).rejects.toBeInstanceOf(LeaseLostError);
    expect(w.dst.mempool.size).toBe(1);
    a.stop();
  });

  test('crash after the fill was recorded on its nonce, before the broadcast: the next replica takes the lease after its TTL and sends those bytes — no second fill', async () => {
    const w = await world();
    // The dead replica r1: nonce 0 leased, the fill signed and recorded on it, nothing broadcast, no fill record.
    const dead = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await dead.acquire();
    const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [w.order, 100n, w.ticket, w.ticketSig]);
    const call = { to: DST_ROUTER, data, value: 0n, gasLimit: 150_000n, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    const raw = await fillSigner.signTransaction({ chainId: 1n, nonce: lease.nonce, ...call });
    const { hash } = decodeSignedTransaction(raw);
    expect(await w.store.nonces.recordTransaction(lease, { hash, raw, kind: 'fill', orderHash: w.orderHash, attempt: 0, ...call, sentAtMs: w.clock.now() })).toBe(true);

    const b = w.executor('r2');
    await b.start();
    expect(await b.deliver(w.orderHash, 0)).toMatchObject({ status: 'tracking', txHash: hash }); // the nonce journal names the fill
    expect(w.dst.mempool.size).toBe(0); // r1's lease is live: r2 does not touch the nonce
    await w.tick(7_000, false); // past the TTL: r2 claims nonce 0 and rebroadcasts the recorded bytes
    expect(w.dst.pendingByHash(hash)).toBeDefined();
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: hash, amount: '100' });
    expect(w.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    expect(w.fills()).toHaveLength(1);
    expect(w.logger.entries.some((e) => e.message === 'delivery: took over expired nonce leases')).toBe(true);
    b.stop();
  });

  test('an abandoned nonce with nothing recorded is reused, never skipped', async () => {
    const w = await world();
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const first = await driver.acquire();
    const again = await driver.acquire();
    expect(again.nonce).toBe(first.nonce);
  });
});

describe('Executor — a lying pending count (CAN-2636)', () => {
  const ME = fillSigner.address.toLowerCase() as Hex;
  const FEES = { feeBumpPercent: 15, gasLimitMarginPercent: 20 };

  /** The fake chain answers `pending` as `inflated` from now on; every other call stays honest. */
  const inflatePending = (w: Awaited<ReturnType<typeof world>>, inflated: bigint) => {
    const honest = w.dst.request.bind(w.dst);
    w.dst.request = (async (request) =>
      request.method === 'eth_getTransactionCount' && request.params?.[1] === 'pending' ? `0x${inflated.toString(16)}` : honest(request)) as typeof w.dst.request;
  };

  test('an inflated pending answer does not move the counter: latest + open nonces is used, and it is reported', async () => {
    const w = await world();
    inflatePending(w, 100n);
    const suspects: SuspectNonce[] = [];
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: FEES, logger: w.logger, onSuspectNonce: (s) => suspects.push(s) });
    const lease = await driver.acquire();
    expect(lease.nonce).toBe(0n);
    expect(suspects).toEqual([{ chain: DST, address: ME, pending: 100n, latest: 0n, open: 0, used: 0n }]);
    expect(w.logger.entries.some((e) => e.message.startsWith('tx: the pending nonce is above latest'))).toBe(true);
  });

  test('pending within latest + open nonces is taken as is: own transactions in flight are not a jump', async () => {
    const w = await world();
    const suspects: SuspectNonce[] = [];
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: FEES, logger: w.logger, onSuspectNonce: (s) => suspects.push(s) });
    const first = await driver.acquire();
    await driver.send(first, { to: ME, data: '0x', value: 0n }, 21_000n, await driver.marketFees(), { kind: 'cancel' }, w.clock.now());
    const second = await driver.acquire(); // pending 1 = latest 0 + 1 open nonce
    expect(second.nonce).toBe(1n);
    expect(suspects).toEqual([]);
  });

  test('the executor reports nonce.suspect and still fills on the true next nonce', async () => {
    const w = await world();
    inflatePending(w, 1_000n);
    const executor = w.executor();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    expect(w.fills().map((t) => t.nonce)).toEqual([0n]);
    const [suspect] = w.stages('nonce.suspect');
    expect(suspect!.detail).toMatchObject({ chain: DST, address: ME, pending: '1000', latest: '0', open: 0, used: '0' });
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed' });
    executor.stop();
  });
});

describe('review sdk#65', () => {
  const driverOf = (w: Awaited<ReturnType<typeof world>>, owner: string) =>
    new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner, leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });

  test('F-1: an abandoned empty nonce whose lease EXPIRED is reused by the next fill, not skipped', async () => {
    const w = await world();
    const abandoned = await driverOf(w, 'r1').acquire(); // a send that failed after taking nonce 0
    expect(abandoned.nonce).toBe(0n);
    w.clock.advance(6_000); // past the 5 s lease, no delivery meanwhile
    const executor = w.executor('r1');
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    expect(w.fills().map((t) => t.nonce)).toEqual([0n]);
    executor.stop();
  });

  test('F-1: an empty nonce another replica abandoned below our fill is filled by the sweep, and the fill is mined', async () => {
    const w = await world();
    await driverOf(w, 'r2').acquire(); // r2 holds nonce 0 and dies before sending
    const executor = w.executor('r1');
    await executor.start();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    expect(w.fills().map((t) => t.nonce)).toEqual([1n]);
    await w.tick(4_000);
    expect(w.dst.minedTransactions.size).toBe(0); // nonce 1 waits for nonce 0
    await w.tick(10_000); // r2's lease expires, the sweep claims nonce 0 and sends a transfer to self on it
    expect([...w.dst.minedTransactions.values()].map((t) => [t.nonce, t.to === fillSigner.address.toLowerCase() ? 'gap' : 'fill'])).toEqual([[0n, 'gap'], [1n, 'fill']]);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed' });
    executor.stop();
  });

  test('F-2: a fill executed while the endpoint shows no receipt is never recorded failed; it confirms once the receipt shows', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    w.dst.hideReceipts = true;
    await w.tick(8_000); // mined, the nonce spent, no receipt for well over SPENT_TICKS
    expect(w.dst.router(DST_ROUTER).filled.has(w.orderHash.toLowerCase())).toBe(true);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toHaveLength(1);
    expect(w.logger.entries.some((e) => e.message === 'delivery: the router holds the fill, its receipt is not visible yet')).toBe(true);
    w.dst.hideReceipts = false;
    await w.tick(2_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: sent.txHash });
    expect(w.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    executor.stop();
  });

  test('F-4: the attempt claim is renewed while the approve waits: a second replica does not take it and no second fill goes out', async () => {
    const w = await world({ allowance: 0n });
    w.dst.minTip = 10n ** 12n; // the approve is stuck
    const r1 = w.executor('r1', { ...TIMING, replaceAfterMs: 600_000 });
    const delivering = r1.deliver(w.orderHash, 0);
    await w.tick(12_000); // more than two claim TTLs (5 s)
    const r2 = w.executor('r2');
    expect(await r2.deliver(w.orderHash, 0)).toMatchObject({ status: 'tracking', detail: 'another replica is sending it' });
    w.dst.minTip = 0n;
    await w.tick(3_000);
    expect(await delivering).toMatchObject({ status: 'sent' });
    expect(w.fills()).toHaveLength(1);
    r1.stop();
  });
});

// BUG-1915: a stop() that lands while the approve is being prepared sends neither the approve nor the fill, and never
// closes the attempt failed in the shared store: its claim is released for any replica.
describe('BUG-1915: Executor after stop()', () => {
  // 31 s of a 30 s sendGuard left: the retry after the stop would already be past the guard.
  test.each([['with time to spare', 300, 0], ['at the send guard', 31, 500]])('BUG-1915 stop() while the approve is prepared (%s): no approve or fill goes out, the fill stays pending and its claim is released', async (_name, ttlS, elapsedMs) => {
    const w = await world({ allowance: 0n, ttlS });
    let releaseEstimate!: () => void;
    const estimate = new Promise<void>((resolve) => (releaseEstimate = resolve));
    const request = w.dst.request.bind(w.dst);
    let held = false;
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      if (req.method === 'eth_estimateGas' && !held) {
        held = true;
        await estimate;
      }
      return request<T>(req);
    };
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(held).toBe(true);
    w.clock.advance(elapsedMs);
    executor.stop();
    const claims = jest.spyOn(w.store.nonces, 'claimExpired');
    releaseEstimate();
    expect(await delivering).toMatchObject({ status: 'waiting' });
    await w.tick(5_000);
    expect([...w.dst.mempool.values(), ...w.dst.minedTransactions.values()]).toEqual([]);
    expect(w.stages('approve.sent')).toEqual([]);
    expect(w.stages('fill.refused')).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting', detail: 'delivery stopped' });
    expect(claims).not.toHaveBeenCalled();
  });

  test('BUG-1915 stop() while an approve already sent is stuck: the allowance wait ends at once, the fill stays pending and its claim is released', async () => {
    const w = await world({ allowance: 0n, ttlS: 60 });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 600_000 });
    const delivering = executor.deliver(w.orderHash, 0);
    await w.tick(2_000);
    expect(w.stages('approve.sent')).toHaveLength(1);
    const reads: unknown[] = [];
    const request = w.dst.request.bind(w.dst);
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      if (req.method === 'eth_call') reads.push(req.params?.[0]);
      return request<T>(req);
    };
    executor.stop();
    expect(await Promise.race([delivering, flush().then(() => 'still waiting')])).toMatchObject({ status: 'waiting' });
    expect(reads).toEqual([]);
    expect(w.clock.pending).toBe(0);
    await w.tick(40_000);
    expect(w.fills()).toEqual([]);
    expect(w.stages('approve.sent')).toHaveLength(1);
    expect(w.stages('fill.refused')).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });

  test('BUG-1915 stop() during the lease sweep: the sweep does not schedule itself again', async () => {
    const w = await world();
    const executor = w.executor();
    const before = w.clock.pending;
    await executor.start();
    w.clock.advance(TIMING.nonceLeaseTtlMs!);
    executor.stop();
    await flush();
    expect(w.clock.pending).toBe(before);
  });

  /** Holds the first `method` call to the destination until the returned release is called. */
  const holdRpc = (w: Awaited<ReturnType<typeof world>>, method: string) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const request = w.dst.request.bind(w.dst);
    const state = { held: false, release };
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      if (req.method === method && !state.held) {
        state.held = true;
        await gate;
      }
      return request<T>(req);
    };
    return state;
  };
  const sentAnything = (w: Awaited<ReturnType<typeof world>>) => [...w.dst.mempool.values(), ...w.dst.minedTransactions.values()].map((t) => ({ hash: t.hash, to: t.to }));

  test('BUG-1915 stop during fee lookup prevents signing', async () => {
    const w = await world();
    const executor = w.executor();
    const driver = executor.driver(DST)!;
    const fees = driver.marketFees.bind(driver);
    jest.spyOn(driver, 'marketFees').mockImplementationOnce(async () => {
      executor.stop();
      return fees();
    });
    const sign = jest.spyOn(fillSigner, 'signTransaction');
    try {
      await executor.deliver(w.orderHash, 0);
      expect(driver.marketFees).toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
      expect(w.fills()).toHaveLength(0);
    } finally {
      sign.mockRestore();
    }
  });

  test('BUG-1915 stop() while the nonce is taken: the fill is neither signed nor broadcast, it stays pending and its claim is released', async () => {
    const w = await world();
    const nonce = holdRpc(w, 'eth_getTransactionCount');
    const executor = w.executor();
    const fees = jest.spyOn(executor.driver(DST)!, 'marketFees');
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(nonce.held).toBe(true);
    executor.stop();
    nonce.release();
    expect(await delivering).toMatchObject({ status: 'waiting' });
    expect(fees).not.toHaveBeenCalled();
    await w.tick(5_000);
    expect(sentAnything(w)).toEqual([]);
    expect(w.stages('fill.sent')).toEqual([]);
    expect(w.stages('fill.refused')).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });

  test('BUG-1915 stop() after the fill is recorded on its nonce: it is not broadcast; the next start broadcasts it', async () => {
    const w = await world();
    let releaseRecord!: () => void;
    const recordWritten = new Promise<void>((resolve) => (releaseRecord = resolve));
    const record = w.store.nonces.recordTransaction;
    let recorded = false;
    w.store.nonces.recordTransaction = async (lease, tx) => {
      const ok = await record(lease, tx);
      recorded = true;
      await recordWritten;
      return ok;
    };
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(recorded).toBe(true);
    executor.stop();
    releaseRecord();
    expect(await delivering).toMatchObject({ status: 'sent' });
    await flush();
    expect(sentAnything(w)).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    w.store.nonces.recordTransaction = record;
    const next = w.executor();
    await next.start();
    await w.tick(3_000);
    expect(w.fills()).toHaveLength(1);
    next.stop();
  });

  test('BUG-1915 stop() while the lease sweep claims the first chain: the next chain is not claimed', async () => {
    const w = await world();
    const src = new FakeChain(56n, 'bsc');
    const chains = new FillerChains({ 'eip155:56': [src], [DST]: [w.dst] }, { 'eip155:56': { ...POLICY, router: SRC_ROUTER }, [DST]: POLICY }, w.logger);
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    const claimExpired = w.store.nonces.claimExpired;
    const claimed: string[] = [];
    w.store.nonces.claimExpired = async (request) => {
      claimed.push(request.chain);
      if (request.chain === 'eip155:56') await first;
      return claimExpired(request);
    };
    const executor = w.executor('r1', undefined, { chains });
    const starting = executor.start();
    await flush();
    expect(claimed).toEqual(['eip155:56']);
    executor.stop();
    releaseFirst();
    await starting;
    await flush();
    expect(claimed).toEqual(['eip155:56']);
  });

  test('BUG-1915 stop() while the first nonce gap is filled: the next gap is not touched', async () => {
    const w = await world();
    const address = fillSigner.address.toLowerCase() as Hex;
    for (let i = 0; i < 2; i++) await w.store.nonces.allocate({ chain: DST, address, owner: 'r2', ttlMs: 5_000, chainNonce: 0n });
    const executor = w.executor();
    await executor.start();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    expect(w.fills().map((t) => t.nonce)).toEqual([2n]);
    const driver = executor.driver(DST)!;
    const withEmptyNonce = driver.withEmptyNonce.bind(driver);
    let releaseGap!: () => void;
    const gap = new Promise<void>((resolve) => (releaseGap = resolve));
    const gaps = jest.spyOn(driver, 'withEmptyNonce').mockImplementation(async (record, use) => {
      await gap;
      return withEmptyNonce(record, use);
    });
    await w.tick(TIMING.nonceLeaseTtlMs!);
    expect(gaps).toHaveBeenCalledTimes(1);
    executor.stop();
    releaseGap();
    await flush();
    expect(gaps).toHaveBeenCalledTimes(1);
    expect(sentAnything(w).filter((t) => t.to === address)).toEqual([]);
  });

  test('BUG-1915 recoverSettlement() after stop() claims no lease and signs nothing', async () => {
    const w = await world();
    const executor = w.executor();
    const driver = executor.driver(DST)!;
    executor.stop();
    const claimExpired = jest.spyOn(w.store.nonces, 'claimExpired');
    await expect(executor.recoverSettlement(driver, w.orderHash, 0, { to: DST_ROUTER, data: '0x', value: 0n })).rejects.toThrow('stopped');
    expect(claimExpired).not.toHaveBeenCalled();
    expect(sentAnything(w)).toEqual([]);
  });

  test('BUG-1915 stop() + start() during the lease sweep: the old sweep does not loop again, one loop runs', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    let releaseSweep!: () => void;
    const sweeping = new Promise<void>((resolve) => (releaseSweep = resolve));
    const claimExpired = w.store.nonces.claimExpired;
    let held = false;
    w.store.nonces.claimExpired = async (request) => {
      if (!held) {
        held = true;
        await sweeping;
      }
      return claimExpired(request);
    };
    w.clock.advance(TIMING.nonceLeaseTtlMs!);
    await flush();
    expect(held).toBe(true);
    executor.stop();
    await executor.start();
    const running = w.clock.pending;
    const topUps = jest.spyOn(executor as unknown as { topUpConfigured: () => Promise<void> }, 'topUpConfigured');
    releaseSweep();
    await flush();
    expect(w.clock.pending).toBe(running);
    expect(topUps).not.toHaveBeenCalled();
    executor.stop();
  });

  test('BUG-1915 on the clock createFiller() stops: stop() during the allowance wait ends it at once and releases the claim', async () => {
    const w = await world({ allowance: 0n, ttlS: 60 });
    w.dst.minTip = 10n ** 12n;
    const timers = stoppableClock(w.clock);
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 600_000 }, { clock: timers });
    const delivering = executor.deliver(w.orderHash, 0);
    await w.tick(2_000);
    expect(w.stages('approve.sent')).toHaveLength(1);
    timers.stop();
    executor.stop();
    expect(await Promise.race([delivering, flush().then(() => 'still waiting')])).toMatchObject({ status: 'waiting' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    expect(w.fills()).toEqual([]);
  });

  test('BUG-1915 on the clock createFiller() stops: a stop() that lands while the allowance is read again ends the wait at once', async () => {
    const w = await world({ allowance: 0n, ttlS: 60 });
    w.dst.minTip = 10n ** 12n;
    const timers = stoppableClock(w.clock);
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 600_000 }, { clock: timers });
    const delivering = executor.deliver(w.orderHash, 0);
    await w.tick(2_000);
    expect(w.stages('approve.sent')).toHaveLength(1);
    const read = holdRpc(w, 'eth_call');
    w.clock.advance(TIMING.pollIntervalMs!);
    await flush();
    expect(read.held).toBe(true);
    timers.stop();
    executor.stop();
    read.release();
    expect(await Promise.race([delivering, flush().then(() => 'still waiting')])).toMatchObject({ status: 'waiting' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });

  /** Holds the first ERC-20 `allowance` read on the destination until the returned release is called. */
  const holdAllowanceRead = (w: Awaited<ReturnType<typeof world>>) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const request = w.dst.request.bind(w.dst);
    const state = { held: false, release };
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      const data = String((req.params?.[0] as { data?: string } | undefined)?.data ?? '');
      if (req.method === 'eth_call' && data.startsWith('0xdd62ed3e') && !state.held) {
        state.held = true;
        await gate;
      }
      return request<T>(req);
    };
    return state;
  };

  test.each([['too low, past the send guard', 0n, 31, 1_500], ['enough', 10n ** 30n, 300, 0]])('BUG-1915 stop() while the allowance is read (%s): nothing is decided or sent, the fill stays pending and its claim is released', async (_name, allowance, ttlS, elapsedMs) => {
    const w = await world({ allowance, ttlS });
    const read = holdAllowanceRead(w);
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(read.held).toBe(true);
    w.clock.advance(elapsedMs);
    executor.stop();
    const leases = jest.spyOn(w.store.nonces, 'allocate');
    read.release();
    expect(await delivering).toMatchObject({ status: 'waiting' });
    await w.tick(5_000);
    expect(leases).not.toHaveBeenCalled();
    expect(sentAnything(w)).toEqual([]);
    expect(w.stages('fill.refused')).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });

  test('BUG-1915 stop() while the claim is renewed before the allowance read: the allowance is not read, nothing is sent, the claim is released', async () => {
    const w = await world({ allowance: 0n });
    let releaseRenewal!: () => void;
    const renewing = new Promise<void>((resolve) => (releaseRenewal = resolve));
    const withOrder = w.store.withOrder.bind(w.store);
    let held = false;
    w.store.withOrder = (async (orderHash: Hex, use: never) => {
      const fill = held ? undefined : await withOrder(orderHash, (tx) => tx.getFill(0));
      if (fill?.state === 'pending' && fill.txRef === '') {
        held = true;
        await renewing;
      }
      return withOrder(orderHash, use);
    }) as typeof w.store.withOrder;
    const request = w.dst.request.bind(w.dst);
    let allowanceReads = 0;
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      if (req.method === 'eth_call' && String((req.params?.[0] as { data?: string } | undefined)?.data ?? '').startsWith('0xdd62ed3e')) allowanceReads++;
      return request<T>(req);
    };
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(held).toBe(true);
    executor.stop();
    releaseRenewal();
    expect(await delivering).toMatchObject({ status: 'waiting' });
    expect(allowanceReads).toBe(0);
    expect(sentAnything(w)).toEqual([]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });

  test('BUG-1915 stop() while expired leases are claimed before a send: no new nonce lease is taken, nothing is sent', async () => {
    const w = await world();
    let releaseClaim!: () => void;
    const claiming = new Promise<void>((resolve) => (releaseClaim = resolve));
    const claimExpired = w.store.nonces.claimExpired;
    let held = false;
    w.store.nonces.claimExpired = async (request) => {
      if (!held) {
        held = true;
        await claiming;
      }
      return claimExpired(request);
    };
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(held).toBe(true);
    executor.stop();
    const leases = jest.spyOn(w.store.nonces, 'allocate');
    releaseClaim();
    expect(await delivering).toMatchObject({ status: 'waiting' });
    expect(leases).not.toHaveBeenCalled();
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toEqual([]);
    expect(sentAnything(w)).toEqual([]);
  });

  test('BUG-1915 on the clock createFiller() stops: a stop() while the approve is broadcast ends the allowance wait at once', async () => {
    const w = await world({ allowance: 0n, ttlS: 60 });
    const timers = stoppableClock(w.clock);
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 600_000 }, { clock: timers });
    const broadcast = holdRpc(w, 'eth_sendRawTransaction');
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    expect(broadcast.held).toBe(true);
    timers.stop();
    executor.stop();
    broadcast.release();
    expect(await Promise.race([delivering, flush().then(() => 'still waiting')])).toMatchObject({ status: 'waiting' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    expect(w.fills()).toEqual([]);
  });

  test('BUG-1915 stop() while the fill is signed: the signed fill is neither recorded nor broadcast, the nonce stays empty', async () => {
    const w = await world();
    const executor = w.executor();
    const sign = fillSigner.signTransaction.bind(fillSigner);
    let signed = false;
    const signing = jest.spyOn(fillSigner, 'signTransaction').mockImplementationOnce(async (tx) => {
      signed = true;
      executor.stop();
      return sign(tx);
    });
    try {
      expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'waiting' });
    } finally {
      signing.mockRestore();
    }
    expect(signed).toBe(true);
    expect(sentAnything(w)).toEqual([]);
    expect((await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).map((r) => r.transactions.length)).toEqual([0]);
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
  });
});

describe('CAN-2894: executedFill canonicality', () => {
  const otherHash = `0x${'ab'.repeat(32)}` as Hex;
  const staleBlockHash = `0x${'cd'.repeat(32)}` as Hex;

  function interceptLoggedFill(w: Awaited<ReturnType<typeof world>>, overrideBlockHash?: Hex) {
    const origRequest = w.dst.request.bind(w.dst);
    let sentHash: string | undefined;
    w.dst.request = async <T = unknown>(req: { method: string; params?: readonly unknown[] }): Promise<T> => {
      if (req.method === 'eth_getTransactionReceipt') {
        const hash = String(req.params?.[0]).toLowerCase();
        if (hash === sentHash) return null as T;
        if (hash === otherHash && sentHash) {
          const real = await origRequest<Record<string, unknown> | null>({ method: 'eth_getTransactionReceipt', params: [sentHash] });
          return (real ? { ...real, transactionHash: otherHash, ...(overrideBlockHash ? { blockHash: overrideBlockHash } : {}) } : null) as T;
        }
      }
      if (req.method === 'eth_getLogs') {
        const logs = await origRequest<Array<{ transactionHash?: string }>>(req);
        return logs.map((l) => ({ ...l, transactionHash: otherHash })) as T;
      }
      return origRequest<T>(req);
    };
    return (txHash: Hex) => {
      sentHash = txHash.toLowerCase();
    };
  }

  test('rejects a receipt whose blockHash differs from the canonical block; nonce stays tracked', async () => {
    const w = await world();
    const setSent = interceptLoggedFill(w, staleBlockHash);
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    expect(sent.txHash).toBeDefined();
    setSent(sent.txHash!);
    await w.tick(8_000);

    expect(w.dst.router(DST_ROUTER).filled.has(w.orderHash.toLowerCase())).toBe(true);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    expect(w.stages('fill.included')).toHaveLength(0);
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toHaveLength(1);
    expect(w.logger.entries.some((e) => e.message === 'delivery: the fill receipt is not canonical yet')).toBe(true);
    executor.stop();
  });

  test('includes and confirms when the logged receipt blockHash matches the canonical block', async () => {
    const w = await world();
    const setSent = interceptLoggedFill(w);
    const executor = w.executor();
    await executor.start();
    const sent = await executor.deliver(w.orderHash, 0);
    expect(sent.txHash).toBeDefined();
    setSent(sent.txHash!);
    await w.tick(8_000);

    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: otherHash });
    expect(w.stages('fill.included')).toHaveLength(1);
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toHaveLength(0);
    executor.stop();
  });
});

// CAN-2893: property harness for finality depth and tags (RX-1, RX-2 of the CAN-2808 audit).
/** Fixed, so a failing draw replays from the seed its message prints. */
const SEED = 0xca2893;
const PURE_DRAWS = 200;
const DELIVERY_DRAWS = 12;

type Rng = () => number;

function seededRandom(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (rng: Rng, low: number, high: number): number => low + Math.floor(rng() * (high - low + 1));
const chance = (rng: Rng, probability: number): boolean => rng() < probability;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[between(rng, 0, items.length - 1)]!;

async function forDraws(draws: number, check: (rng: Rng) => void | Promise<void>): Promise<void> {
  const rng = seededRandom(SEED);
  for (let draw = 0; draw < draws; draw++) {
    try {
      await check(rng);
    } catch (error) {
      throw new Error(`seed 0x${SEED.toString(16)}, draw ${draw}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const ascending = (values: readonly bigint[]): bigint[] => [...values].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

const chainWith = (openConfirmations: OpenDepth, fillConfirmations?: number): ChainConfig => ({ ...POLICY, openConfirmations, fillConfirmations });

describe('BUG-1589: gas of own transactions, charged to the trade', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const gasEvents = (w: World) => w.events.events.filter((e): e is GasSpentEvent => e.type === 'gas');
  /** The cost as the chain's own receipt states it. */
  const costOf = async (w: World, hash: Hex) => {
    const raw = await w.dst.request<{ gasUsed: string; effectiveGasPrice: string; blockNumber: string; blockHash: Hex }>({ method: 'eth_getTransactionReceipt', params: [hash] });
    const gasUsed = BigInt(raw.gasUsed);
    const price = BigInt(raw.effectiveGasPrice);
    return { gasUsed: gasUsed.toString(), effectiveGasPrice: price.toString(), feeWei: (gasUsed * price).toString(), blockNumber: BigInt(raw.blockNumber).toString(), blockHash: raw.blockHash };
  };

  test('BUG-1589-01: a confirmed fill reports gasUsed × effectiveGasPrice once, charged to its order and attempt', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const { txHash } = await executor.deliver(w.orderHash, 0);
    await w.tick(1_000);
    expect(gasEvents(w)).toEqual([]);
    await w.tick(4_000);
    expect(gasEvents(w)).toEqual([{ type: 'gas', orderHash: w.orderHash, attempt: 0, kind: 'fill', chain: DST, txHash, reverted: false, ...(await costOf(w, txHash!)) }]);
    expect(BigInt(gasEvents(w)[0]!.feeWei)).toBeGreaterThan(0n);
    executor.stop();
  });

  test('BUG-1589-02: a fill mined and reverted still reports the gas it burnt, reverted', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const { txHash } = await executor.deliver(w.orderHash, 0);
    w.dst.token(TOKEN).setBalance(fillSigner.address, 0n);
    await w.tick(5_000);
    expect(await fillOf(w)).toMatchObject({ state: 'failed' });
    expect(gasEvents(w)).toEqual([{ type: 'gas', orderHash: w.orderHash, attempt: 0, kind: 'fill', chain: DST, txHash, reverted: true, ...(await costOf(w, txHash!)) }]);
    expect(gasEvents(w)[0]!.gasUsed).toBe('30000');
    executor.stop();
  });

  test('BUG-1589-03: the cancel that frees an expired fill nonce is charged to that fill order', async () => {
    const w = await world({ ttlS: 40 });
    w.dst.minTip = 10n ** 12n;
    const executor = w.executor('r1', { ...TIMING, replaceAfterMs: 60_000 });
    await executor.start();
    await executor.deliver(w.orderHash, 0);
    await w.tick(45_000);
    const [cancel] = [...w.dst.mempool.values()];
    expect(cancel).toMatchObject({ data: '0x', nonce: 0n });
    w.dst.minTip = 0n;
    await w.tick(3_000);
    expect(w.stages('fill.cancelled')).toHaveLength(1);
    expect(gasEvents(w)).toEqual([{ type: 'gas', orderHash: w.orderHash, attempt: 0, kind: 'cancel', chain: DST, txHash: cancel!.hash, reverted: false, ...(await costOf(w, cancel!.hash)) }]);
    executor.stop();
  });

  test('BUG-1589-04: an approve reports its gas with no order: it serves every order of its token', async () => {
    const w = await world({ allowance: 0n });
    const executor = w.executor();
    await executor.start();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    const approveHash = w.stages('approve.sent')[0]!.detail!.txHash as Hex;
    await w.tick(10_000);
    const { txHash } = await delivering;
    const approve = gasEvents(w).find((e) => e.kind === 'approve');
    expect(approve).toEqual({ type: 'gas', kind: 'approve', chain: DST, txHash: approveHash, reverted: false, ...(await costOf(w, approveHash)) });
    expect(gasEvents(w).filter((e) => e.kind === 'fill').map((e) => e.txHash)).toEqual([txHash]);
    executor.stop();
  });

  test('BUG-1589-05: a settle on a leased nonce reports its gas, charged to the order it settles', async () => {
    const w = await world();
    const executor = w.executor();
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await driver.acquire();
    const settle = await driver.send(lease, { to: SRC_ROUTER, data: '0x', value: 0n }, 21_000n, await driver.marketFees(), { kind: 'settle', orderHash: w.orderHash, attempt: 0 }, w.clock.now());
    executor.watch(driver, lease);
    await w.tick(5_000);
    expect(gasEvents(w)).toEqual([{ type: 'gas', orderHash: w.orderHash, attempt: 0, kind: 'settle', chain: DST, txHash: settle.hash, reverted: false, ...(await costOf(w, settle.hash)) }]);
    executor.stop();
  });

  test('BUG-1589-20: a nonce spent with no receipt of its own transaction visible is given up with a gas.unpriced alert naming them, and no gas', async () => {
    const w = await world();
    const executor = w.executor();
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await driver.acquire();
    const settle = await driver.send(lease, { to: SRC_ROUTER, data: '0x', value: 0n }, 21_000n, await driver.marketFees(), { kind: 'settle', orderHash: w.orderHash, attempt: 0 }, w.clock.now());
    w.dst.hideReceipts = true;
    executor.watch(driver, lease);
    await w.tick(6_000);
    expect(w.stages('gas.unpriced')).toEqual([expect.objectContaining({ orderHash: w.orderHash, attempt: 0, detail: { chain: DST, nonce: '0', kinds: 'settle', txHashes: settle.hash } })]);
    expect(gasEvents(w)).toEqual([]);
    expect(await w.store.nonces.listOpen(DST, fillSigner.address.toLowerCase() as Hex)).toEqual([]);
    executor.stop();
  });

  /** A settle on a leased nonce of the delivery key, sent and handed to the executor to track. */
  const watchedSettle = async (w: World, executor: Executor) => {
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await driver.acquire();
    const settle = await driver.send(lease, { to: SRC_ROUTER, data: '0x', value: 0n }, 21_000n, await driver.marketFees(), { kind: 'settle', orderHash: w.orderHash, attempt: 0 }, w.clock.now());
    return { driver, lease, settle, watch: () => executor.watch(driver, lease) };
  };
  /** A sink that rejects `gas` events while `refuse()` holds and records everything else, and what it accepted. */
  const refusingSink = (w: World, refuse: () => boolean) => ({
    emit: (event: FillerEvent): void | Promise<void> => (event.type === 'gas' && refuse() ? Promise.reject(new Error('the database is down')) : w.events.emit(event)),
  });
  const me = fillSigner.address.toLowerCase() as Hex;

  test('BUG-1589-23: a sink that rejects the gas keeps the nonce open and gets it again on the next looks; once it accepts, the gas arrives once and the nonce closes', async () => {
    const w = await world();
    let refused = 0;
    const executor = w.executor('r1', TIMING, { events: refusingSink(w, () => refused++ < 3) });
    const { settle, watch } = await watchedSettle(w, executor);
    watch();
    await w.tick(4_000);
    expect(refused).toBeGreaterThanOrEqual(1);
    expect(gasEvents(w)).toEqual([]);
    expect((await w.store.nonces.listOpen(DST, me)).map((r) => r.nonce)).toEqual([0n]);
    await w.tick(6_000);
    expect(gasEvents(w)).toEqual([expect.objectContaining({ kind: 'settle', txHash: settle.hash, orderHash: w.orderHash })]);
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    expect(w.stages('gas.unpriced')).toEqual([]);
    executor.stop();
  });

  test('BUG-1589-24: a sink that never accepts the gas holds the nonce for GAS_REPORT_ATTEMPTS looks only: then an error log, gas.unpriced, and the nonce closes', async () => {
    const w = await world();
    const executor = w.executor('r1', TIMING, { events: refusingSink(w, () => true) });
    const { settle, watch } = await watchedSettle(w, executor);
    watch();
    await w.tick(8_000);
    expect((await w.store.nonces.listOpen(DST, me)).map((r) => r.nonce)).toEqual([0n]);
    await w.tick(10_000);
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    expect(w.logger.entries).toContainEqual(expect.objectContaining({ level: 'error', message: expect.stringContaining('gas report given up'), fields: expect.objectContaining({ txHash: settle.hash }) }));
    expect(w.stages('gas.unpriced')).toEqual([expect.objectContaining({ orderHash: w.orderHash, detail: expect.objectContaining({ kinds: 'settle', txHashes: settle.hash }) })]);
    executor.stop();
  });

  test('BUG-1589-25: a nonce spent by another transaction while the router holds a fill of an earlier attempt: no gas for that fill twice, gas.unpriced for the nonce own fill', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const first = await executor.deliver(w.orderHash, 0);
    await w.tick(5_000);
    expect(gasEvents(w).map((e) => e.txHash)).toEqual([first.txHash]);
    const driver = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await driver.acquire();
    const call = { to: DST_ROUTER, data: w.fills()[0]!.data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 9n };
    const raw = await fillSigner.signTransaction({ chainId: 1n, nonce: lease.nonce, ...call });
    const { hash } = decodeSignedTransaction(raw);
    expect(await w.store.nonces.recordTransaction(lease, { hash, raw, kind: 'fill', orderHash: w.orderHash, attempt: 1, ...call, sentAtMs: w.clock.now() })).toBe(true);
    const other = await fillSigner.signTransaction({ chainId: 1n, nonce: lease.nonce, to: me, data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 10n ** 9n });
    await w.dst.request({ method: 'eth_sendRawTransaction', params: [other] });
    executor.watch(driver, lease);
    await w.tick(8_000);
    expect(w.stages('gas.unpriced')).toEqual([expect.objectContaining({ orderHash: w.orderHash, attempt: 1, detail: expect.objectContaining({ nonce: '1', kinds: 'fill', txHashes: hash }) })]);
    expect(gasEvents(w).map((e) => e.txHash)).toEqual([first.txHash]);
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    executor.stop();
  });

  test('BUG-1589-26: a receipt that lags the nonce for SPENT_TICKS looks shows on the extra read: the nonce closes with its own hash and gas, no gas.unpriced', async () => {
    const w = await world();
    const executor = w.executor();
    const { driver, settle, watch } = await watchedSettle(w, executor);
    const visible = driver.receipt.bind(driver);
    let hidden = 0;
    driver.receipt = async (hash) => {
      const receipt = await visible(hash);
      if (receipt && hidden < 3) {
        hidden++;
        return undefined;
      }
      return receipt;
    };
    watch();
    await w.tick(8_000);
    expect(hidden).toBe(3);
    expect(gasEvents(w)).toEqual([expect.objectContaining({ kind: 'settle', txHash: settle.hash, orderHash: w.orderHash })]);
    expect(w.stages('gas.unpriced')).toEqual([]);
    expect(await w.store.nonces.listOpen(DST, me)).toEqual([]);
    executor.stop();
  });
});

describe('fillDepth', () => {
  test('CAN-2893: fillDepth never reads below one confirmation, whatever integer the config holds, with or without fillConfirmations (RX-1)', async () => {
    await forDraws(PURE_DRAWS, (rng) => {
      const zeroOrNegative = -between(rng, 0, 50);
      expect(fillDepth(chainWith(zeroOrNegative))).toBe(1);
      expect(fillDepth(chainWith(3, zeroOrNegative))).toBe(1);
      const positive = between(rng, 1, 50);
      expect(fillDepth(chainWith(positive))).toBe(positive);
    });
  });

  test('CAN-2893: fillDepth reads fillConfirmations when it is set (0 included), else openConfirmations; a tag passes through', async () => {
    await forDraws(PURE_DRAWS, (rng) => {
      const open: OpenDepth = chance(rng, 0.4) ? pick(rng, ['safe', 'finalized'] as const) : between(rng, 0, 12);
      const fill = chance(rng, 0.5) ? undefined : between(rng, 0, 12);
      const source = fill ?? open;
      expect(fillDepth(chainWith(open, fill))).toBe(typeof source === 'number' ? Math.max(1, source) : source);
    });
  });
});

describe('readAtDepth', () => {
  test('CAN-2893: readAtDepth names N confirmations as N and a tag as itself; the client resolves N to head − (N − 1) and a tag to the block the RPC reports for it', async () => {
    await forDraws(PURE_DRAWS, async (rng) => {
      const head = BigInt(between(rng, 30, 300));
      const depth = between(rng, 1, 20);
      const tag = pick(rng, ['safe', 'finalized'] as const);
      const boundaryBlock = head - BigInt(depth) + 1n;
      const chain = new FakeChain(1n);
      chain.head = head;
      chain[tag] = boundaryBlock;
      const client = new ChainClient({ chain: DST, endpoints: [chain], maxHeadLagBlocks: 5, logger: createRecordingLogger() });
      expect(readAtDepth(depth)).toEqual({ confirmations: depth });
      expect(readAtDepth(tag)).toBe(tag);
      expect(await client.resolve(readAtDepth(depth))).toBe(boundaryBlock);
      expect(await client.resolve(readAtDepth(tag))).toBe(boundaryBlock);
    });
  });
});

type FinalityWorld = Awaited<ReturnType<typeof world>> & { readonly delivery: Executor };

async function finalityWorld(chain: ChainConfig): Promise<FinalityWorld> {
  const w = await world({ chain });
  return { ...w, delivery: w.executor() };
}

async function deliverOnce(w: FinalityWorld): Promise<Hex> {
  await w.delivery.start();
  const result = await w.delivery.deliver(w.orderHash, 0);
  expect(result).toMatchObject({ status: 'sent' });
  return result.txHash!;
}

/** The tag is set after the mine and before the poll, so one poll sees one head and one tag. */
async function step(w: FinalityWorld, setTag?: () => void): Promise<boolean> {
  w.dst.mine();
  setTag?.();
  w.clock.advance(1_000);
  await flush();
  const fill = await fillOf(w);
  return fill?.state === 'confirmed';
}

const includedBlock = (w: FinalityWorld, txHash: Hex): bigint => w.dst.minedTransactions.get(txHash)!.blockNumber;

/** A swallowed tick error retries and reads as "not yet", which would pass a `false` verdict for the wrong reason. */
const tickFailures = (w: FinalityWorld) => w.logger.entries.filter((e) => e.message.startsWith('delivery: tick failed'));

// No monotonicity property: `confirmed` is terminal and its tracker is dropped (Executor.track), so depth is never re-evaluated after it is met.
describe('delivery finality through Executor', () => {
  test('CAN-2893: a numeric depth d is met at head h exactly when h − b + 1 ≥ d', async () => {
    await forDraws(DELIVERY_DRAWS, async (rng) => {
      const depth = between(rng, 1, 6);
      const w = await finalityWorld(chainWith(depth));
      const txHash = await deliverOnce(w);
      const met: boolean[] = [];
      const heads: bigint[] = [];
      for (let i = 0; i < depth + 3; i++) {
        met.push(await step(w));
        heads.push(w.dst.head);
      }
      const b = includedBlock(w, txHash);
      expect(met).toEqual(heads.map((h) => h - b + 1n >= BigInt(depth)));
      expect(tickFailures(w)).toEqual([]);
      w.delivery.stop();
    });
  }, 60_000);

  test.each(['safe', 'finalized'] as const)('CAN-2893: a %s tag is met exactly when the inclusion block b is at or below its block t: b = t is met, b = t + 1 is not', async (tag) => {
    await forDraws(DELIVERY_DRAWS, async (rng) => {
      const w = await finalityWorld(chainWith(tag));
      w.dst[tag] = 0n;
      const txHash = await deliverOnce(w);
      expect(await step(w)).toBe(false);
      const b = includedBlock(w, txHash);
      const schedule = ascending([b - 1n, b, ...Array.from({ length: 3 }, () => b + BigInt(between(rng, -3, 3)))]);
      const met: boolean[] = [];
      for (const t of schedule) met.push(await step(w, () => (w.dst[tag] = t)));
      expect(met).toEqual(schedule.map((t) => b <= t));
      expect(tickFailures(w)).toEqual([]);
      w.delivery.stop();
    });
  }, 60_000);

  test.each(['safe', 'finalized'] as const)('CAN-2893: the numeric and the %s verdicts agree at t = h − d + 1, for every head and inclusion block', async (tag) => {
    await forDraws(DELIVERY_DRAWS, async (rng) => {
      const depth = between(rng, 1, 6);
      const numeric = await finalityWorld(chainWith(depth));
      const byTag = await finalityWorld(chainWith(tag));
      const numericTx = await deliverOnce(numeric);
      const tagTx = await deliverOnce(byTag);
      const numericMet: boolean[] = [];
      const tagMet: boolean[] = [];
      for (let i = 0; i < depth + 3; i++) {
        numericMet.push(await step(numeric));
        tagMet.push(await step(byTag, () => (byTag.dst[tag] = byTag.dst.head - BigInt(depth) + 1n)));
      }
      expect(includedBlock(byTag, tagTx)).toBe(includedBlock(numeric, numericTx));
      expect(tagMet).toEqual(numericMet);
      expect(tickFailures(byTag)).toEqual([]);
      numeric.delivery.stop();
      byTag.delivery.stop();
    });
  }, 60_000);
});

/**
 * The first read of a block's header by number goes wrong, every later read is real: `missing` fails as `rawBlock`
 * fails on a node that answers `null` for a block it does not have yet (a lagging node behind a load balancer,
 * CAN-2776); `other-fork` answers a header of another block at that height, as a node on another fork does;
 * `store-write` reads the header and fails the store write that follows it, the write of the inclusion proof.
 */
function lagOnce(fault: 'missing' | 'other-fork' | 'store-write' = 'missing', store?: FillerStore): { missed: () => number } {
  const real = TransactionDriver.prototype.rawBlock;
  let missed = 0;
  let armed = false;
  jest.spyOn(TransactionDriver.prototype, 'rawBlock').mockImplementation(async function (this: TransactionDriver, at) {
    if (missed > 0 || armed || typeof at !== 'bigint') return real.call(this, at);
    if (fault === 'store-write') {
      armed = true;
      return real.call(this, at);
    }
    missed += 1;
    if (fault === 'missing') throw new ChainReadError(this.chain, 'malformed', `no block ${at}`);
    return { ...(await real.call(this, at)), hash: `0x${'ee'.repeat(32)}` };
  });
  if (store) {
    const write = store.withOrder.bind(store);
    jest.spyOn(store, 'withOrder').mockImplementation(((orderHash, fn) => {
      if (!armed || missed > 0) return write(orderHash, fn);
      missed += 1;
      return Promise.reject(new Error('store unavailable'));
    }) as FillerStore['withOrder']);
  }
  return { missed: () => missed };
}

describe('BUG-1900: a failed read of the inclusion is retried, not skipped', () => {
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['BUG-1900-01', 'the fill block missing on the node once', 'missing'],
    ['BUG-1900-04', 'the store write of the inclusion failing once', 'store-write'],
  ] as const)('%s: %s: the next look stores the inclusion proof and received, and the fill confirms with them', async (_id, _case, fault) => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const result = await executor.deliver(w.orderHash, 0);
    const lag = lagOnce(fault, w.store);
    await w.tick(1_000);
    expect(lag.missed()).toBe(1);
    await w.tick(1_000);
    const included = await fillOf(w);
    expect(included).toMatchObject({ state: 'included', txRef: result.txHash, received: '100' });
    expect(included!.inclusion).toMatchObject({ blockHash: w.dst.blockHash(BigInt(included!.inclusion!.blockNumber)), receipt: { transactionHash: result.txHash } });
    expect(w.stages('fill.included')).toHaveLength(1);

    await w.tick(3_000);
    const confirmed = await fillOf(w);
    expect(confirmed).toMatchObject({ state: 'confirmed', received: '100', inclusion: { blockHash: included!.inclusion!.blockHash } });
    expect(w.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    executor.stop();
  });

  test.each([
    ['BUG-1900-02', 'misses the block once', 'missing'],
    ['BUG-1900-05', 'fails the store write of the inclusion once', 'store-write'],
  ] as const)('%s: N-15 — the sender died before its fill record and the new owner %s: the fill is still recorded, confirmed, filled and handed to settlement', async (_id, _case, fault) => {
    const w = await world();
    const dead = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r1', leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });
    const lease = await dead.acquire();
    const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [w.order, 100n, w.ticket, w.ticketSig]);
    const call = { to: DST_ROUTER, data, value: 0n, gasLimit: 150_000n, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    const raw = await fillSigner.signTransaction({ chainId: 1n, nonce: lease.nonce, ...call });
    const { hash } = decodeSignedTransaction(raw);
    expect(await w.store.nonces.recordTransaction(lease, { hash, raw, kind: 'fill', orderHash: w.orderHash, attempt: 0, ...call, sentAtMs: w.clock.now() })).toBe(true);
    expect(await fillOf(w)).toBeUndefined();

    const settled: Hex[] = [];
    const b = w.executor('r2', undefined, { onFilled: (orderHash) => void settled.push(orderHash) });
    await b.start();
    expect(await b.deliver(w.orderHash, 0)).toMatchObject({ status: 'tracking', txHash: hash });
    await w.tick(7_000, false);
    expect(w.dst.pendingByHash(hash)).toBeDefined();
    const lag = lagOnce(fault, w.store);
    await w.tick(1_000);
    expect(lag.missed()).toBe(1);
    expect(await fillOf(w)).toBeUndefined();
    await w.tick(3_000);
    const fill = await fillOf(w);
    expect(fill).toMatchObject({ state: 'confirmed', txRef: hash, amount: '100', received: '100' });
    expect(fill!.inclusion).toMatchObject({ receipt: { transactionHash: hash } });
    expect(await w.store.withOrder(w.orderHash, (tx) => tx.getTicket(0))).toMatchObject({ state: 'filled' });
    expect(w.events.events.filter((e) => e.type === 'filled')).toEqual([{ type: 'filled', orderHash: w.orderHash, attempt: 0, txHash: hash, amount: '100' }]);
    expect(settled).toEqual([w.orderHash]);
    expect(w.fills()).toHaveLength(1);
    b.stop();
  });

  test('BUG-1900-03: a header of another fork at the fill block is refused: the next look stores the header whose hash the receipt names', async () => {
    const w = await world();
    const executor = w.executor();
    await executor.start();
    const result = await executor.deliver(w.orderHash, 0);
    const lag = lagOnce('other-fork');
    await w.tick(1_000);
    expect(lag.missed()).toBe(1);
    expect(await fillOf(w)).toMatchObject({ state: 'sent' });
    await w.tick(1_000);
    const included = await fillOf(w);
    expect(included).toMatchObject({ state: 'included', txRef: result.txHash });
    expect(included!.inclusion!.header.hash).toBe(included!.inclusion!.blockHash);
    expect(included!.inclusion!.blockHash).toBe(w.dst.blockHash(BigInt(included!.inclusion!.blockNumber)));
    await w.tick(3_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', inclusion: { header: { hash: included!.inclusion!.blockHash } } });
    executor.stop();
  });
});

describe('BUG-1909: a fill send that failed takes as sent only its own transaction on its nonce', () => {
  const KEY = fillSigner.address.toLowerCase() as Hex;
  const FOREIGN_FEES = { feeBumpPercent: 15, gasLimitMarginPercent: 20 };
  const APPROVE = entryOf(IBURN_MINT_ERC20_ABI as unknown as readonly AbiEntry[], 'function', 'approve');

  /** The fill key, except that its first signature of a call to the router hangs until `fail()`, then throws: a signer that timed out. */
  function stalledSigner() {
    let signing!: () => void;
    let fail!: () => void;
    const started = new Promise<void>((resolve) => (signing = resolve));
    const failed = new Promise<void>((resolve) => (fail = resolve));
    let stalled = false;
    const signer: FillSigner = {
      ...fillSigner,
      async signTransaction(tx) {
        if (stalled || tx.to.toLowerCase() !== DST_ROUTER) return fillSigner.signTransaction(tx);
        stalled = true;
        signing();
        await failed;
        throw new Error('signer: timed out');
      },
    };
    return { signer, started, fail };
  }

  /** Replica r1 with the stalled signer, its fill send hung on the signature past the lease of its nonce. */
  async function hungPastItsLease(w: Awaited<ReturnType<typeof world>>) {
    const stalled = stalledSigner();
    const a = w.executor('r1', undefined, { fillSigners: { 'eip155:56': fillSigner, [DST]: stalled.signer } });
    const delivering = a.deliver(w.orderHash, 0);
    await stalled.started;
    w.clock.advance(TIMING.nonceLeaseTtlMs! + 1_000);
    return { a, delivering, fail: stalled.fail };
  }

  test.each([
    ['an approve', { to: TOKEN, data: encodeFunctionCall(APPROVE, [DST_ROUTER, 1_000n]), value: 0n }, 60_000n, { kind: 'approve' as const }],
    ['a cancel', { to: KEY, data: '0x' as Hex, value: 0n }, 21_000n, { kind: 'cancel' as const }],
    ['a fill of another order', { to: DST_ROUTER, data: '0xdeadbeef' as Hex, value: 0n }, 200_000n, { kind: 'fill' as const, orderHash: `0x${'ab'.repeat(32)}` as Hex, attempt: 0 }],
  ])('BUG-1909-01: another replica records %s on the nonce taken over while the signer hung, then the signature fails: the attempt is not marked sent with that hash, it is sent again on the next nonce and confirms', async (_kind, call, gasLimit, purpose) => {
    const w = await world();
    const { a, delivering, fail } = await hungPastItsLease(w);
    const other = new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer: fillSigner, store: w.store, owner: 'r2', leaseTtlMs: 60_000, fees: FOREIGN_FEES, logger: w.logger });
    expect(await w.store.nonces.claimExpired({ chain: DST, address: KEY, owner: 'r2', ttlMs: 60_000 })).toMatchObject([{ nonce: 0n, owner: 'r2' }]);
    const foreign = await other.withNonce(async (lease) => other.send(lease, call, gasLimit, await other.marketFees(), purpose, w.clock.now()));
    fail();

    expect(await delivering).toMatchObject({ status: 'waiting', detail: 'signer: timed out' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', txRef: '' });
    expect(w.stages('fill.sent')).toHaveLength(0);
    expect(w.logger.entries.some((e) => e.message === 'delivery: broadcast refused, the tracker retries it')).toBe(false);

    await w.tick(1_000); // the retry: the foreign transaction is mined on nonce 0, the fill goes out on nonce 1
    expect(w.dst.minedTransactions.get(foreign.hash)).toMatchObject({ nonce: 0n });
    expect(w.stages('fill.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ nonce: '1' })]);
    await w.tick(4_000);
    const fill = await fillOf(w);
    expect(fill).toMatchObject({ state: 'confirmed', nonce: '1', amount: '100' });
    expect(fill!.txRef).not.toBe(foreign.hash);
    expect(w.events.events.filter((e) => e.type === 'filled')).toEqual([{ type: 'filled', orderHash: w.orderHash, attempt: 0, txHash: fill!.txRef, amount: '100' }]);
    expect(w.dst.token(TOKEN).balances.get(RECIPIENT)).toBe(100n);
    a.stop();
  });

  test.each([
    ['', false],
    [', with less than sendGuard left to validUntil when the signature fails', true],
  ])('BUG-1909-02: the replica that took the nonce over sends this same attempt on it%s: the hung one tracks that fill, never closes or refuses the attempt, and no second fill goes out', async (_when, late) => {
    const w = await world();
    const { a, delivering, fail } = await hungPastItsLease(w);
    const b = w.executor('r2');
    const taken = await b.deliver(w.orderHash, 0);
    expect(taken).toMatchObject({ status: 'sent' });
    expect(w.stages('fill.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ nonce: '0', txHash: taken.txHash })]);
    if (late) {
      b.stop();
      w.clock.advance(265_000); // validUntil − 29 s: a retry would land inside sendGuard (30 s)
    }
    fail();

    expect(await delivering).toEqual({ status: 'tracking', txHash: taken.txHash });
    expect(await fillOf(w)).toMatchObject({ state: 'sent', txRef: taken.txHash, nonce: '0' });
    expect(w.stages('fill.refused')).toHaveLength(0);
    expect(w.stages('fill.sent')).toHaveLength(1);
    if (!late) {
      await w.tick(5_000);
      expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: taken.txHash });
      expect(w.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    }
    expect(w.fills()).toHaveLength(1);
    a.stop();
    b.stop();
  });

  test('BUG-1909-03: its own fill recorded on a nonce it still holds and the broadcast refused: marked sent with that hash, rebroadcast, confirmed', async () => {
    const w = await world();
    const request = w.dst.request.bind(w.dst);
    const raws: unknown[] = [];
    w.dst.request = async <T>(r: Parameters<typeof request>[0]): Promise<T> => {
      if (r.method === 'eth_sendRawTransaction' && raws.push(r.params?.[0]) === 1) throw new Error('RPC timeout');
      return request<T>(r);
    };
    const executor = w.executor();
    const result = await executor.deliver(w.orderHash, 0);
    const [record] = await w.store.nonces.listOpen(DST, KEY);
    const recorded = record!.transactions[0]!;
    expect(result).toEqual({ status: 'sent', txHash: recorded.hash });
    expect(await fillOf(w)).toMatchObject({ state: 'sent', txRef: recorded.hash, nonce: '0' });
    expect(w.logger.entries.find((e) => e.message === 'delivery: broadcast refused, the tracker retries it')).toBeDefined();

    await w.tick(1_000); // the tracker resends the recorded bytes
    await w.tick(4_000);
    expect(raws.length).toBeGreaterThanOrEqual(2);
    expect(raws.every((raw) => raw === recorded.raw)).toBe(true);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: recorded.hash });
    expect(w.fills()).toHaveLength(1);
    executor.stop();
  });

  test('BUG-1909-11: its own fill recorded and broadcast, then the store fails once writing it sent: the retry tracks that fill on the nonce it holds and it confirms, no second fill', async () => {
    const w = await world();
    const write = w.store.withOrder.bind(w.store);
    let failed = false;
    jest.spyOn(w.store, 'withOrder').mockImplementation(((orderHash, fn) => write(orderHash, (otx) => {
      const put = otx.putFill.bind(otx);
      otx.putFill = async (fill) => {
        if (fill.state !== 'sent' || failed) return put(fill);
        failed = true;
        throw new Error('store unavailable');
      };
      return fn(otx);
    })) as FillerStore['withOrder']);
    const executor = w.executor(); // not started: no sweep picks the nonce up
    const result = await executor.deliver(w.orderHash, 0);
    const [record] = await w.store.nonces.listOpen(DST, KEY);
    const recorded = record!.transactions[0]!;
    expect(failed).toBe(true);
    expect(record).toMatchObject({ owner: 'r1', nonce: 0n });
    expect(result).toEqual({ status: 'tracking', txHash: recorded.hash });

    await w.tick(1_000);
    await w.tick(4_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: recorded.hash });
    expect(w.fills()).toHaveLength(1);
    executor.stop();
    jest.restoreAllMocks();
  });

  test('BUG-1909-06: its own fill recorded, the broadcast hangs while another replica takes the nonce over, then fails: tracked, not sent again; the new owner sends those bytes and they confirm', async () => {
    const w = await world();
    const request = w.dst.request.bind(w.dst);
    let hung = false;
    w.dst.request = async <T>(r: Parameters<typeof request>[0]): Promise<T> => {
      if (r.method !== 'eth_sendRawTransaction' || hung) return request<T>(r);
      hung = true;
      w.clock.advance(TIMING.nonceLeaseTtlMs! + 1_000);
      await w.store.nonces.claimExpired({ chain: DST, address: KEY, owner: 'r2', ttlMs: 60_000 });
      throw new Error('RPC timeout');
    };
    const a = w.executor('r1');
    const result = await a.deliver(w.orderHash, 0);
    const [record] = await w.store.nonces.listOpen(DST, KEY);
    const recorded = record!.transactions[0]!;
    expect(record).toMatchObject({ owner: 'r2', nonce: 0n });
    expect(result).toEqual({ status: 'tracking', txHash: recorded.hash });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', txRef: '' });
    expect(w.stages('fill.sent')).toHaveLength(0);
    expect(await a.deliver(w.orderHash, 0)).toEqual({ status: 'tracking', txHash: recorded.hash });
    await w.tick(2_000); // two tracker polls, short of replaceAfterMs
    // r1 drives nothing on r2's nonce: no renewal, no rebroadcast
    expect((await w.store.nonces.listOpen(DST, KEY))[0]).toMatchObject({ owner: 'r2', expiresAtMs: record!.expiresAtMs, transactions: [{ hash: recorded.hash }] });

    const b = w.executor('r2');
    await b.start(); // resumes the attempt: the fill on the nonce journal is driven, not sent again
    await w.tick(1_000);
    await w.tick(4_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed', txRef: recorded.hash });
    expect(w.fills()).toHaveLength(1);
    expect(w.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    a.stop();
    b.stop();
  });

  test.each([
    ['less than sendGuard is left to validUntil', 'send-guard', 'sent'],
    ['the fill of the replica that took over is mined, and the estimate reverts AlreadyFilled', 'already-filled', 'confirmed'],
  ] as const)('BUG-1909-08: eth_estimateGas hangs past the claim, another replica takes the attempt over and sends it, then %s: the attempt is not closed or refused, no second fill goes out', async (_when, refusal, left) => {
    const w = await world();
    const request = w.dst.request.bind(w.dst);
    let estimating!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => (estimating = resolve));
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    let hung = false;
    w.dst.request = async <T>(r: Parameters<typeof request>[0]): Promise<T> => {
      if (r.method !== 'eth_estimateGas' || hung || (r.params?.[0] as { to?: string } | undefined)?.to?.toLowerCase() !== DST_ROUTER) return request<T>(r);
      hung = true;
      estimating();
      await resumed;
      return request<T>(r);
    };
    const a = w.executor('r1');
    const delivering = a.deliver(w.orderHash, 0);
    await started;
    w.clock.advance(TIMING.nonceLeaseTtlMs! + 1_000);
    const b = w.executor('r2');
    const taken = await b.deliver(w.orderHash, 0);
    expect(taken).toMatchObject({ status: 'sent' });
    if (refusal === 'send-guard') {
      b.stop();
      w.clock.advance(265_000); // validUntil − 29 s: inside sendGuard (30 s)
    } else {
      await w.tick(5_000);
    }
    resume();

    expect(await delivering).toEqual({ status: 'tracking', detail: 'another replica took the attempt over' });
    expect(await fillOf(w)).toMatchObject({ state: left, txRef: taken.txHash });
    expect(w.stages('fill.refused')).toHaveLength(0);
    expect(w.stages('fill.sent')).toHaveLength(1);
    expect(w.fills()).toHaveLength(1);
    a.stop();
    b.stop();
  });

  test('BUG-1909-09: both replicas hang in eth_estimateGas, r2 holding the claim it took over; r1 resumes inside sendGuard: it leaves r2\'s live claim open; r2 then closes its own', async () => {
    const w = await world();
    const request = w.dst.request.bind(w.dst);
    const hung: Array<{ started: Promise<void>; resume: () => void }> = [];
    const gates = [0, 1].map(() => {
      let started!: () => void;
      let resume!: () => void;
      const gate = { started: new Promise<void>((r) => (started = r)), resumed: new Promise<void>((r) => (resume = r)), start: () => started() };
      hung.push({ started: gate.started, resume });
      return gate;
    });
    let estimates = 0;
    w.dst.request = async <T>(r: Parameters<typeof request>[0]): Promise<T> => {
      const gate = r.method === 'eth_estimateGas' && (r.params?.[0] as { to?: string } | undefined)?.to?.toLowerCase() === DST_ROUTER ? gates[estimates++] : undefined;
      if (gate) {
        gate.start();
        await gate.resumed;
      }
      return request<T>(r);
    };
    const a = w.executor('r1');
    const first = a.deliver(w.orderHash, 0);
    await hung[0]!.started;
    w.clock.advance(TIMING.nonceLeaseTtlMs! + 1_000);
    const b = w.executor('r2');
    const second = b.deliver(w.orderHash, 0);
    await hung[1]!.started;
    w.clock.advance(265_000); // validUntil − 29 s: inside sendGuard (30 s)
    hung[0]!.resume();

    expect(await first).toEqual({ status: 'tracking', detail: 'another replica took the attempt over' });
    expect(await fillOf(w)).toMatchObject({ state: 'pending', owner: 'r2' });
    expect(w.stages('fill.refused')).toHaveLength(0);

    hung[1]!.resume();
    expect(await second).toMatchObject({ status: 'refused', reason: 'send-guard' });
    expect(await fillOf(w)).toMatchObject({ state: 'failed', owner: 'r2' });
    expect(w.fills()).toHaveLength(0);
    a.stop();
    b.stop();
  });

  test('BUG-1909-10: filled(orderHash) unreadable before any claim, no time left to try again: refused send-guard, nothing written', async () => {
    const w = await world({ ttlS: 30 });
    const request = w.dst.request.bind(w.dst);
    w.dst.request = async <T>(r: Parameters<typeof request>[0]): Promise<T> => {
      if (r.method === 'eth_call' && (r.params?.[0] as { to?: string } | undefined)?.to?.toLowerCase() === DST_ROUTER) throw new Error('RPC timeout');
      return request<T>(r);
    };
    expect(await w.executor().deliver(w.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'send-guard' });
    expect(await fillOf(w)).toBeUndefined();
    expect(w.stages('fill.refused')).toHaveLength(1);
  });
});

describe('BUG-1910: a refused broadcast keeps its nonce tracked; an approve that may still pass never fails the fill', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const ME = fillSigner.address.toLowerCase() as Hex;
  const REFUSED = 'tx: broadcast refused, the tracker retries it';
  const FEES = { maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  const driverOf = (w: World, owner = 'r1', signer: TransactionSigner = fillSigner) =>
    new TransactionDriver({ chain: DST, client: w.chains.get(DST)!.client, signer, store: w.store, owner, leaseTtlMs: 5_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger: w.logger });

  /** The fake chain fails the first request `picks` as a dropped connection: the node never sees it. Reads back that request's params. */
  const failOnce = (w: World, picks: (method: string, params: readonly unknown[]) => boolean) => {
    const honest = w.dst.request.bind(w.dst);
    let failed: readonly unknown[] | undefined;
    w.dst.request = (async (request) => {
      if (!failed && picks(request.method, request.params ?? [])) {
        failed = request.params ?? [];
        throw new Error('connection reset by peer');
      }
      return honest(request);
    }) as typeof w.dst.request;
    return () => failed;
  };
  const broadcastTo = (to: Hex) => (method: string, params: readonly unknown[]) => method === 'eth_sendRawTransaction' && decodeSignedTransaction(params[0] as Hex).to.toLowerCase() === to;
  const estimateTo = (to: Hex) => (method: string, params: readonly unknown[]) => method === 'eth_estimateGas' && String((params[0] as { to?: string }).to).toLowerCase() === to;
  const hashOf = (failed: () => readonly unknown[] | undefined) => decodeSignedTransaction(failed()![0] as Hex).hash;
  const minedByNonce = (w: World, gapHash: Hex) => [...w.dst.minedTransactions.values()].map((t) => [t.nonce, t.hash === gapHash ? 'gap' : t.to === DST_ROUTER ? 'fill' : 'other']);

  test('BUG-1910-01: the approve broadcast refused: it stays on its nonce with a tracker that sends the same bytes again, and the fill goes out after it', async () => {
    const w = await world({ allowance: 0n, delivery: { approvals: { [DST]: { [TOKEN]: 5_000n } } } });
    const failed = failOnce(w, broadcastTo(TOKEN));
    const executor = w.executor();
    const delivering = executor.deliver(w.orderHash, 0);
    await flush();
    const approveHash = hashOf(failed);
    expect(w.stages('approve.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ token: TOKEN, amount: '5000', txHash: approveHash, nonce: '0' })]);
    expect(w.logger.entries.find((e) => e.message === REFUSED)?.fields).toMatchObject({ chain: DST, nonce: '0', kind: 'approve', txHash: approveHash });
    await w.tick(3_000);
    expect(await delivering).toMatchObject({ status: 'sent' });
    expect(w.dst.minedTransactions.get(approveHash)?.nonce).toBe(0n);
    expect(w.fills().map((t) => t.nonce)).toEqual([1n]);
    await w.tick(4_000);
    expect(await fillOf(w)).toMatchObject({ state: 'confirmed' });
    executor.stop();
  });

  test.each([
    ['BUG-1910-02', 'eth_estimateGas of the approve', estimateTo(TOKEN)],
    ['BUG-1910-03', 'eth_maxPriorityFeePerGas of the approve', (method: string) => method === 'eth_maxPriorityFeePerGas'],
  ] as const)('%s: %s fails once, before anything is recorded: the attempt is tried again, never refused, and the fill goes out', async (_id, _read, picks) => {
    const w = await world({ allowance: 0n });
    const failed = failOnce(w, picks);
    const executor = w.executor();
    expect(await executor.deliver(w.orderHash, 0)).toEqual({ status: 'waiting', detail: 'allowance not ready' });
    expect(failed()).toBeDefined();
    expect(await fillOf(w)).toMatchObject({ state: 'pending', leaseUntilMs: 0 });
    await w.tick(5_000);
    expect(w.stages('fill.refused')).toEqual([]);
    expect(w.stages('approve.sent').map((s) => s.detail)).toEqual([expect.objectContaining({ token: TOKEN, amount: '100', nonce: '0' })]);
    expect(w.fills().map((t) => t.nonce)).toEqual([1n]);
    expect((await fillOf(w))?.state).toMatch(/^(sent|included|confirmed)$/);
    executor.stop();
  });

  /** The token reverts `approve` on simulation: a token that blocks the delivery key, say. */
  const revertApprove = (w: World) => {
    const honest = w.dst.request.bind(w.dst);
    w.dst.request = (async (request) => (estimateTo(TOKEN)(request.method, request.params ?? []) ? Promise.reject({ code: 3, message: 'execution reverted' }) : honest(request))) as typeof w.dst.request;
  };

  test.each([
    ['BUG-1910-04', 'the token reverts the approve', {}, revertApprove, 'eth_estimateGas reverted'],
    ['BUG-1910-05', 'base fee + tip is above the fee ceiling', { maxFeePerGasWei: 1n }, () => undefined, 'above the ceiling'],
  ] as const)('%s: an approve that can never pass still fails the fill at once — %s', async (_id, _case, chain, setup, detail) => {
    const w = await world({ allowance: 0n, chain });
    setup(w);
    const executor = w.executor();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'allowance', detail: expect.stringContaining(detail) });
    expect(await fillOf(w)).toMatchObject({ state: 'failed' });
    await w.tick(5_000);
    expect(w.stages('fill.refused')).toHaveLength(1);
    expect(w.stages('approve.sent')).toEqual([]);
    executor.stop();
  });

  test('BUG-1910-06: the gap cancel broadcast refused: tracked at once and sent again on the next look, so the fill above it is mined before the next sweep', async () => {
    const w = await world();
    await driverOf(w, 'r2').acquire(); // r2 holds nonce 0 and dies before sending
    const failed = failOnce(w, broadcastTo(ME));
    const executor = w.executor('r1');
    await executor.start();
    expect(await executor.deliver(w.orderHash, 0)).toMatchObject({ status: 'sent' });
    for (let second = 0; second < 12 && !failed(); second++) await w.tick(1_000); // r2's lease expires, a sweep claims nonce 0 and its gap cancel is refused
    const gapHash = hashOf(failed);
    expect(minedByNonce(w, gapHash)).toEqual([]);
    await w.tick(3_000); // the sweeps are 5 s apart: only the gap's own tracker can have sent it again by now
    expect(minedByNonce(w, gapHash)).toEqual([[0n, 'gap'], [1n, 'fill']]);
    expect(w.logger.entries.find((e) => e.message === REFUSED)?.fields).toMatchObject({ chain: DST, nonce: '0', kind: 'cancel', txHash: gapHash });
    expect((await fillOf(w))?.state).toMatch(/^(included|confirmed)$/);
    executor.stop();
  });

  test('BUG-1910-07: sendKeepingRecord — a broadcast refused after the record gives back the recorded transaction and says so', async () => {
    const w = await world();
    const driver = driverOf(w);
    const lease = await driver.acquire();
    const failed = failOnce(w, broadcastTo(ME));
    const tx = await driver.sendKeepingRecord(lease, { to: ME, data: '0x', value: 0n }, 21_000n, FEES, { kind: 'cancel' }, w.clock.now());
    expect(tx.hash).toBe(hashOf(failed));
    expect((await driver.record(lease))?.transactions).toEqual([tx]);
    expect(w.dst.pendingByHash(tx.hash)).toBeUndefined();
    expect(w.logger.entries.find((e) => e.message === REFUSED)?.fields).toMatchObject({ chain: DST, nonce: lease.nonce.toString(), kind: 'cancel', txHash: tx.hash, error: expect.stringContaining('connection reset by peer') });
  });

  test('BUG-1910-08: sendKeepingRecord — a nonce another replica took over during the broadcast is not this send: the refusal is thrown', async () => {
    const w = await world();
    const driver = driverOf(w);
    const lease = await driver.acquire();
    const honest = w.dst.request.bind(w.dst);
    w.dst.request = (async (request) => {
      if (request.method !== 'eth_sendRawTransaction') return honest(request);
      w.clock.advance(6_000);
      expect(await w.store.nonces.claimExpired({ chain: DST, address: driver.address, owner: 'r2', ttlMs: 5_000 })).toHaveLength(1);
      throw new Error('connection reset by peer');
    }) as typeof w.dst.request;
    await expect(driver.sendKeepingRecord(lease, { to: ME, data: '0x', value: 0n }, 21_000n, FEES, { kind: 'cancel' }, w.clock.now())).rejects.toThrow('connection reset by peer');
    expect((await driver.record(lease))?.owner).toBe('r2');
    expect(w.logger.entries.some((e) => e.message === REFUSED)).toBe(false);
  });

  test.each([
    ['kind', { kind: 'fill' }],
    ['orderHash', { orderHash: `0x${'cd'.repeat(32)}` }],
    ['attempt', { attempt: 1 }],
    ['to', { to: TOKEN }],
    ['data', { data: '0xabcdee' }],
    ['value', { value: 1n }],
  ] as const)('BUG-1910-09: sendKeepingRecord — a send that fails before its record, on a nonce whose last transaction differs in %s, is that failure, never the other transaction', async (_field, differs) => {
    const w = await world();
    const lease = await driverOf(w).acquire();
    const call = { to: DST_ROUTER, data: '0xabcdef' as Hex, value: 0n };
    const purpose = { kind: 'settle' as const, orderHash: w.orderHash, attempt: 0 };
    const other = { ...purpose, ...call, ...differs };
    const raw = await fillSigner.signTransaction({ chainId: 1n, nonce: lease.nonce, to: other.to, data: other.data, value: other.value, gasLimit: 100_000n, ...FEES });
    expect(await w.store.nonces.recordTransaction(lease, { hash: decodeSignedTransaction(raw).hash, raw, ...other, gasLimit: 100_000n, ...FEES, sentAtMs: w.clock.now() })).toBe(true);
    const signerDown = new Error('signer unavailable');
    const down = driverOf(w, 'r1', { address: fillSigner.address, signTransaction: () => Promise.reject(signerDown) });
    await expect(down.sendKeepingRecord(lease, call, 100_000n, FEES, purpose, w.clock.now())).rejects.toBe(signerDown);
  });

  test('BUG-1910-10: sendKeepingRecord — a replacement whose broadcast is refused gives back the replacement, not the first transaction of the nonce', async () => {
    const w = await world();
    const driver = driverOf(w);
    const lease = await driver.acquire();
    const purpose = { kind: 'settle' as const, orderHash: w.orderHash, attempt: 0 };
    const first = await driver.send(lease, { to: DST_ROUTER, data: '0xabcdef', value: 0n }, 100_000n, FEES, purpose, w.clock.now());
    const failed = failOnce(w, broadcastTo(DST_ROUTER));
    const raised = { maxFeePerGas: FEES.maxFeePerGas * 2n, maxPriorityFeePerGas: FEES.maxPriorityFeePerGas * 2n };
    const replacement = await driver.sendKeepingRecord(lease, { to: DST_ROUTER, data: '0xabcdee', value: 0n }, 100_000n, raised, purpose, w.clock.now());
    expect(replacement.hash).toBe(hashOf(failed));
    expect((await driver.record(lease))?.transactions).toEqual([first, replacement]);
  });

  test('BUG-1910-11: sendKeepingRecord — a send that fails before its record on an empty nonce of its own is that failure', async () => {
    const w = await world();
    const lease = await driverOf(w).acquire();
    const signerDown = new Error('signer unavailable');
    const down = driverOf(w, 'r1', { address: fillSigner.address, signTransaction: () => Promise.reject(signerDown) });
    await expect(down.sendKeepingRecord(lease, { to: ME, data: '0x', value: 0n }, 21_000n, FEES, { kind: 'cancel' }, w.clock.now())).rejects.toBe(signerDown);
  });

  test('BUG-1910-12: sendKeepingRecord — a mixed-case destination still finds its own lower-case record', async () => {
    const w = await world();
    const driver = driverOf(w);
    const lease = await driver.acquire();
    const failed = failOnce(w, broadcastTo(ME));
    const mixedCase = `0x${ME.slice(2).toUpperCase()}` as Hex;
    expect(mixedCase).not.toBe(ME);
    const tx = await driver.sendKeepingRecord(lease, { to: mixedCase, data: '0x', value: 0n }, 21_000n, FEES, { kind: 'cancel' }, w.clock.now());
    expect(tx.hash).toBe(hashOf(failed));
  });

  test('BUG-1910-13: sendKeepingRecord — a lost lease is thrown as is, without reading the nonce record', async () => {
    const w = await world();
    const driver = driverOf(w);
    const lease = await driver.acquire();
    const listOpen = jest.spyOn(w.store.nonces, 'listOpen').mockRejectedValue(new Error('store down'));
    await expect(driver.sendKeepingRecord({ ...lease, owner: 'r2' }, { to: ME, data: '0x', value: 0n }, 21_000n, FEES, { kind: 'cancel' }, w.clock.now())).rejects.toBeInstanceOf(LeaseLostError);
    expect(listOpen).not.toHaveBeenCalled();
  });
});
