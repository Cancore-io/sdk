import { fillerIdHash, type Hex } from '@cancore/contracts';
import { encodeEventLog } from '../chain/abi';
import { FILLED, filledSeen, locateFill, type OwnFill } from './filled';
import type { TransactionReceipt } from './transactions';

const ORDER: Hex = `0x${'0a'.repeat(32)}`;
const KEY: Hex = `0x${'0b'.repeat(20)}`;
const own: OwnFill = { orderHash: ORDER, attempt: 1, deliveryKey: KEY, fillerId: 'acme-1' };
const tx = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A `Filled` log as a node answers it, of `own` unless overridden. */
const filled = (txHash: Hex, overrides: Partial<{ orderHash: Hex; attempt: number; deliveryKey: Hex; fillerId: Hex }> = {}) => ({
  ...encodeEventLog(FILLED, { orderHash: ORDER, fillerId: fillerIdHash('acme-1'), deliveryKey: KEY, repayTo: `0x${'00'.repeat(12)}${KEY.slice(2)}`, received: 100n, recipient: `0x${'00'.repeat(32)}`, filledAt: 1n, attempt: 1, ...overrides }),
  transactionHash: txHash,
});

describe('BUG-1908: filledSeen picks the Filled of its own attempt, delivery key and filler', () => {
  test('BUG-1908-06: its own Filled wins wherever it sits; a Filled of the same order under another attempt is reported not own', () => {
    expect(filledSeen([filled(tx(1), { attempt: 0 }), filled(tx(2))], own)).toEqual({ txHash: tx(2), own: true, attempt: 1, deliveryKey: KEY });
    expect(filledSeen([filled(tx(1), { attempt: 0 })], own)).toEqual({ txHash: tx(1), own: false, attempt: 0, deliveryKey: KEY });
  });

  test.each([
    ['another delivery key', { deliveryKey: `0x${'0c'.repeat(20)}` as Hex }],
    ['another fillerId', { fillerId: fillerIdHash('rival-1') }],
  ])('BUG-1908-07: the same attempt under %s is not own', (_case, overrides) => {
    expect(filledSeen([filled(tx(1), overrides)], own)).toMatchObject({ txHash: tx(1), own: false });
  });

  test('BUG-1908-08: a log with no transaction hash, one that does not decode or one of another order is passed over; none left is undefined', () => {
    const { transactionHash: _hash, ...unhashed } = filled(tx(1));
    const truncated = { ...filled(tx(2)), data: '0x' as Hex };
    const otherOrder = filled(tx(3), { orderHash: `0x${'0d'.repeat(32)}` });
    expect(filledSeen([unhashed, truncated, otherOrder, { transactionHash: tx(4) }], own)).toBeUndefined();
    expect(filledSeen([truncated, filled(tx(5))], { ...own, deliveryKey: KEY.toUpperCase().replace('0X', '0x') as Hex })).toMatchObject({ txHash: tx(5), own: true });
  });
});

describe('BUG-1908: locateFill reads the Filled logs from below the block the fill was first read in and checks the receipt they name', () => {
  const ROUTER: Hex = `0x${'0e'.repeat(20)}`;
  const AT = { blockHash: `0x${'ff'.repeat(32)}` as Hex };
  const receiptOf = (txHash: Hex, status: 0 | 1): TransactionReceipt => ({ hash: txHash, status, blockNumber: 9_000n, blockHash: `0x${'01'.repeat(32)}`, gasUsed: 1n, effectiveGasPrice: 1n, logs: [] }) as unknown as TransactionReceipt;
  /** A node whose head and block `at` are `to`, answering `logs` to every range and `receipt` for any hash; the ranges asked are kept. */
  function node(to: bigint, options: { logs?: Record<string, unknown>[]; receipt?: TransactionReceipt; canonical?: boolean } = {}) {
    const ranges: Array<[bigint, bigint]> = [];
    const driver = {
      client: { resolve: async () => to, head: async () => to, logs: async (_filter: unknown, from: bigint, upTo: bigint) => (ranges.push([from, upTo]), { logs: options.logs ?? [], header: {} }) },
      receipt: async () => options.receipt,
      isCanonical: async () => options.canonical ?? true,
    } as unknown as Parameters<typeof locateFill>[0];
    return { driver, ranges };
  }

  test('BUG-1908-09: from FILLED_LOOKBACK below the first read up to `at`, 2 000 blocks a read, never past FILLED_LOOKBACK above it; with no log of its own past that, lost', async () => {
    const track: { filledBy?: bigint } = {};
    const first = node(10_000n);
    expect(await locateFill(first.driver, ROUTER, own, AT, track)).toMatchObject({ kind: 'unseen' });
    expect(track.filledBy).toBe(10_000n);
    expect(first.ranges).toEqual([[5_000n, 6_999n], [7_000n, 8_999n], [9_000n, 10_000n]]);
    const last = node(15_000n);
    expect(await locateFill(last.driver, ROUTER, own, AT, track)).toMatchObject({ kind: 'unseen' });
    expect(last.ranges).toEqual([[5_000n, 6_999n], [7_000n, 8_999n], [9_000n, 10_999n], [11_000n, 12_999n], [13_000n, 14_999n], [15_000n, 15_000n]]);
    const past = node(15_001n, { logs: [{ ...filled(tx(1), { attempt: 0 }), blockNumber: '0x2328' }] });
    expect(await locateFill(past.driver, ROUTER, own, AT, track)).toEqual({ kind: 'lost', why: 'the router holds a fill whose Filled log is past the lookback', detail: { filledBy: '10000' } });
    expect(past.ranges).toEqual(last.ranges);
    const young = node(100n);
    await locateFill(young.driver, ROUTER, own, AT, {});
    expect(young.ranges).toEqual([[0n, 100n]]);
  });

  test('BUG-1908-10: a Filled of another attempt counts only with a canonical, successful receipt; our own goes on with its receipt and depth', async () => {
    const theirs = [{ ...filled(tx(1), { attempt: 0 }), blockNumber: '0x2328' }];
    const located = (options: Parameters<typeof node>[1]) => locateFill(node(10_000n, options).driver, ROUTER, own, AT, {});
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 1) })).toMatchObject({ kind: 'other', depth: 1_001n, detail: { txHash: tx(1), filledAttempt: 0, deliveryKey: KEY } });
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 0) })).toMatchObject({ kind: 'unseen', why: 'the Filled of another attempt, delivery key or filler names a reverted transaction' });
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 1), canonical: false })).toMatchObject({ kind: 'unseen', why: 'the fill receipt is not canonical yet' });
    expect(await located({ logs: theirs })).toMatchObject({ kind: 'unseen', why: 'the router holds the fill, its receipt is not visible yet', detail: { txHash: tx(1) } });
    expect(await located({ logs: [filled(tx(2))], receipt: receiptOf(tx(2), 1) })).toMatchObject({ kind: 'own', txHash: tx(2), depth: 1_001n });
    expect(await located({ logs: [filled(tx(2))], receipt: receiptOf(tx(2), 1), canonical: false })).toMatchObject({ kind: 'unseen', why: 'the fill receipt is not canonical yet' });
  });

  test('BUG-1908-13: once the Filled of our own attempt shows, the fill is never lost, however far past the lookback its depth takes', async () => {
    const track = { filledBy: 10_000n };
    const late = node(40_000n, { logs: [filled(tx(2))], receipt: receiptOf(tx(2), 1) });
    expect(await locateFill(late.driver, ROUTER, own, AT, track)).toMatchObject({ kind: 'own', txHash: tx(2), depth: 31_001n });
    expect(late.ranges.at(-1)).toEqual([15_000n, 15_000n]);
    const unseen = node(40_000n, { logs: [filled(tx(2))] });
    expect(await locateFill(unseen.driver, ROUTER, own, AT, track)).toMatchObject({ kind: 'unseen', detail: { txHash: tx(2) } });
  });
});
