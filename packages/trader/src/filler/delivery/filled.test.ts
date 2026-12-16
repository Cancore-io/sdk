import { fillerIdHash, type Hex } from '@cancore/contracts';
import { encodeEventLog } from '../chain/abi';
import { FILLED, filledSeen, type OwnFill } from './filled';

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
