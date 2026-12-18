import { fillerIdHash, type Hex } from '@cancore/contracts';
import { encodeEventLog } from '../chain/abi';
import { filledSeen, locateFill, provenOwnFill, type FillTrack, type OwnFill } from './filled';
import { FILLED } from './fillOutcome';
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

  test('BUG-1908-08: a log with no transaction hash, one that does not decode or one of another order is passed over, as is a log a reorg removed; none left is undefined', () => {
    const { transactionHash: _hash, ...unhashed } = filled(tx(1));
    const truncated = { ...filled(tx(2)), data: '0x' as Hex };
    const otherOrder = filled(tx(3), { orderHash: `0x${'0d'.repeat(32)}` });
    expect(filledSeen([unhashed, truncated, otherOrder, { transactionHash: tx(4) }], own)).toBeUndefined();
    expect(filledSeen([{ ...filled(tx(6)), removed: true }], own)).toBeUndefined();
    expect(filledSeen([truncated, filled(tx(5))], { ...own, deliveryKey: KEY.toUpperCase().replace('0X', '0x') as Hex })).toMatchObject({ txHash: tx(5), own: true });
  });
});

describe('BUG-1908: locateFill reads the Filled logs over the blocks of the ticket window and checks the receipt they name', () => {
  const ROUTER: Hex = `0x${'0e'.repeat(20)}`;
  const AT = { blockHash: `0x${'ff'.repeat(32)}` as Hex };
  /** Block n is mined at unix second n. */
  const TICKET = { validFrom: 5_000n, validUntil: 9_500n };
  const receiptOf = (txHash: Hex, status: 0 | 1): TransactionReceipt => ({ hash: txHash, status, blockNumber: 9_000n, blockHash: `0x${'01'.repeat(32)}`, gasUsed: 1n, effectiveGasPrice: 1n, logs: [] }) as unknown as TransactionReceipt;
  /** A node whose head and block `at` are `to`, block n at second `stamp(n)` (n by default) after `onBlock(n)`, answering `logs` to every range (or only to one holding `logBlock`), `receipt` for any hash, and knowing the `known` transactions; the ranges asked are kept as `from-to`. */
  function node(to: bigint, options: { logs?: Record<string, unknown>[]; logBlock?: bigint; stamp?: (n: bigint) => bigint; onBlock?: (n: bigint) => void; receipt?: TransactionReceipt; canonical?: boolean; known?: Hex[] } = {}) {
    const ranges: string[] = [];
    const driver = {
      client: { resolve: async () => to, head: async () => to, logs: async (_filter: unknown, from: bigint, upTo: bigint) => (ranges.push(`${from}-${upTo}`), { logs: options.logBlock === undefined || (from <= options.logBlock && options.logBlock <= upTo) ? (options.logs ?? []) : [], header: {} }) },
      receipt: async () => options.receipt,
      isCanonical: async () => options.canonical ?? true,
      rawBlock: async (n: bigint) => (options.onBlock?.(n), { timestamp: `0x${(options.stamp?.(n) ?? n).toString(16)}`, hash: `${n}@${options.stamp?.(n) ?? n}` }),
      known: async (hash: Hex) => (options.known ?? []).includes(hash),
    } as unknown as Parameters<typeof locateFill>[0];
    return { driver, ranges };
  }
  const locate = (n: ReturnType<typeof node>, track: FillTrack = {}, journaled: Hex[] = [tx(9)]) => locateFill(n.driver, ROUTER, own, AT, track, TICKET, journaled);

  test('BUG-1908-09: the logs are read 2 000 blocks a read over the blocks of the ticket window, the same window on a later read or after a restart; lost only FILLED_LOOKBACK blocks past it, with no transaction of the nonce known', async () => {
    const track: FillTrack = {};
    const open = node(7_000n);
    expect(await locate(open, track)).toMatchObject({ kind: 'unseen' });
    expect(open.ranges).toEqual(['5000-6999', '7000-7000']);
    expect(track).toEqual({ fillFrom: 5_000n, windowEdge: { block: 5_000n, hash: '5000@5000' } });
    const closed = node(14_500n);
    expect(await locate(closed, track)).toMatchObject({ kind: 'unseen' });
    expect(closed.ranges).toEqual(['5000-6999', '7000-8999', '9000-9500']);
    expect(track).toEqual({ fillFrom: 5_000n, fillUntil: 9_500n, windowEdge: { block: 9_501n, hash: '9501@9501' } });
    const restarted = node(14_501n, { logs: [{ ...filled(tx(1), { orderHash: `0x${'0d'.repeat(32)}` }) }] });
    expect(await locate(restarted)).toEqual({ kind: 'lost', why: 'the router holds a fill with no Filled of this attempt in its ticket window', detail: { fillFrom: '5000', fillUntil: '9500' } });
    expect(restarted.ranges).toEqual(closed.ranges);
    expect(await locate(node(14_501n, { known: [tx(9)] }), track)).toMatchObject({ kind: 'unseen', why: 'the router holds the fill, its receipt is not visible yet' });
    expect(await locateFill(node(40_000n).driver, ROUTER, own, AT, {}, undefined, [])).toMatchObject({ kind: 'unseen', why: 'the router holds the fill, the journaled fill carries no ticket to bound its Filled log by' });
  });

  test('BUG-1908-10: a Filled of another attempt counts only with a canonical, successful receipt; our own goes on with its receipt and depth', async () => {
    const theirs = [{ ...filled(tx(1), { attempt: 0 }), blockNumber: '0x2328' }];
    const located = (options: Parameters<typeof node>[1]) => locate(node(10_000n, options));
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 1) })).toMatchObject({ kind: 'other', depth: 1_001n, detail: { txHash: tx(1), filledAttempt: 0, deliveryKey: KEY } });
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 0) })).toMatchObject({ kind: 'unseen', why: 'the Filled of another attempt, delivery key or filler names a reverted transaction' });
    expect(await located({ logs: theirs, receipt: receiptOf(tx(1), 1), canonical: false })).toMatchObject({ kind: 'unseen', why: 'the fill receipt is not canonical yet' });
    expect(await located({ logs: theirs })).toMatchObject({ kind: 'unseen', why: 'the router holds the fill, its receipt is not visible yet', detail: { txHash: tx(1) } });
    expect(await located({ logs: [filled(tx(2))], receipt: receiptOf(tx(2), 1) })).toMatchObject({ kind: 'own', txHash: tx(2), depth: 1_001n });
    expect(await located({ logs: [filled(tx(2))], receipt: receiptOf(tx(2), 1), canonical: false })).toMatchObject({ kind: 'unseen', why: 'the fill receipt is not canonical yet' });
  });

  test('BUG-1908-13: once the Filled of our own attempt shows, an empty log read past FILLED_LOOKBACK does not lose it while the node knows its transaction; a Filled of another fill read later still counts; a reorg that dropped it ends the wait', async () => {
    const track: FillTrack = {};
    expect(await locate(node(10_000n, { logs: [filled(tx(2))] }), track)).toMatchObject({ kind: 'unseen', detail: { txHash: tx(2) } });
    expect(track.ownFill).toBe(tx(2));
    expect(await locate(node(40_000n, { known: [tx(2)] }), track)).toMatchObject({ kind: 'unseen', detail: { txHash: tx(2) } });
    expect(await locate(node(40_000n, { known: [tx(2)], receipt: receiptOf(tx(2), 1) }), track)).toMatchObject({ kind: 'own', txHash: tx(2), depth: 31_001n });
    expect(await locate(node(40_000n, { logs: [filled(tx(1), { attempt: 0 })], receipt: receiptOf(tx(1), 1) }), track)).toMatchObject({ kind: 'other', detail: { txHash: tx(1) } });
    expect(track.ownFill).toBe(tx(2));
    expect(await locate(node(40_000n), track)).toMatchObject({ kind: 'lost' });
    expect(track.ownFill).toBeUndefined();
  });

  test('BUG-1908-18: a reorg that replaces the block the window was found from moves the window at once: its own Filled in the block the window now takes is found on the same track, FILLED_LOOKBACK still running', async () => {
    const track: FillTrack = {};
    const late = (n: bigint) => (n >= 9_500n ? n + 1n : n);
    expect(await locate(node(10_000n, { stamp: late }), track)).toMatchObject({ kind: 'unseen' });
    expect(track).toMatchObject({ fillFrom: 5_000n, fillUntil: 9_499n, windowEdge: { block: 9_500n } });
    const reorged = node(10_000n, { logs: [filled(tx(2))], logBlock: 9_500n, receipt: receiptOf(tx(2), 1) });
    expect(await locate(reorged, track)).toMatchObject({ kind: 'own', txHash: tx(2) });
    expect(track).toMatchObject({ fillUntil: 9_500n, windowEdge: { block: 9_501n }, ownFill: tx(2) });
    expect(reorged.ranges).toContain('9000-9500');
  });

  test('BUG-1908-19: bounds found while a reorg replaced the blocks they were searched over are not kept: the next read finds them on the new chain and its own Filled in them', async () => {
    let moved = false;
    const options = { stamp: (n: bigint) => (!moved && n === 5_000n ? 4_999n : n), onBlock: (n: bigint) => void (n === 10_000n && (moved = true)), logs: [filled(tx(2))], logBlock: 5_000n, receipt: receiptOf(tx(2), 1) };
    const track: FillTrack = {};
    const reorging = node(10_000n, options);
    expect(await locate(reorging, track)).toMatchObject({ kind: 'unseen' });
    expect(track).toEqual({});
    expect(reorging.ranges).toEqual([]);
    expect(await locate(node(10_000n, options), track)).toMatchObject({ kind: 'own', txHash: tx(2) });
    expect(track).toMatchObject({ fillFrom: 5_000n, fillUntil: 9_500n, windowEdge: { block: 9_501n, hash: '9501@9501' } });
  });
});

describe('BUG-1908: provenOwnFill takes a stored fill for ours only by its canonical receipt', () => {
  const ROUTER: Hex = `0x${'0e'.repeat(20)}`;
  test('BUG-1908-AUD-01: a receipt holding its own Filled is proof only while canonical', async () => {
    const log = filled(tx(1));
    const receipt = { hash: tx(1), status: 1, blockNumber: 1n, logs: [{ address: ROUTER, topics: log.topics, data: log.data }] } as unknown as TransactionReceipt;
    const driver = (canonical: boolean) => ({ receipt: async () => receipt, isCanonical: async () => canonical });
    expect(await provenOwnFill(driver(true), ROUTER, own, tx(1))).toBe(true);
    expect(await provenOwnFill(driver(false), ROUTER, own, tx(1))).toBe(false);
  });
});
