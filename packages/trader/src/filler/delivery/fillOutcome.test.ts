import { CANCORE_ROUTER_ABI, type Hex } from '@cancore/contracts';
import { encodeEventLog, entryOf, type AbiEntry } from '../chain/abi';
import { FILLED_TOPIC, receivedOf } from './fillOutcome';
import type { TransactionReceipt } from './transactions';

const FILLED = entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'event', 'Filled');
const ORDER: Hex = `0x${'ab'.repeat(32)}`;
const ROUTER: Hex = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const CALLBACK: Hex = `0x${'0c'.repeat(20)}`;

const zeroOf = (type: string): unknown => (type === 'address' ? `0x${'00'.repeat(20)}` : type.startsWith('bytes') ? `0x${'00'.repeat(32)}` : 0n);
const filledLog = (address: Hex, received: bigint) => {
  const args = Object.fromEntries((FILLED.inputs ?? []).map((p) => [p.name, zeroOf(p.type)]));
  return { address: address.toLowerCase() as Hex, ...encodeEventLog(FILLED, { ...args, orderHash: ORDER, received }) };
};
const receiptWith = (logs: TransactionReceipt['logs']): TransactionReceipt => ({ hash: `0x${'f1'.repeat(32)}`, status: 1, blockNumber: 1n, blockHash: `0x${'b0'.repeat(32)}`, gasUsed: 1n, effectiveGasPrice: 1n, logs, raw: {} });

describe('BUG-1951: receivedOf reads Filled of the router the fill was sent to', () => {
  test('BUG-1951-01: a Filled of the same order logged by another contract inside the fill does not stand for the router one', () => {
    const receipt = receiptWith([filledLog(CALLBACK, 1n), filledLog(ROUTER, 100n)]);
    expect(receivedOf(receipt, ORDER, ROUTER)).toBe(100n);
    expect(receivedOf(receiptWith([filledLog(CALLBACK, 1n)]), ORDER, ROUTER)).toBeUndefined();
  });

  test('BUG-1951-02: a log with the Filled topic that does not decode is skipped, the router Filled after it is read', () => {
    const garbled = { address: ROUTER.toLowerCase() as Hex, topics: [FILLED_TOPIC], data: '0x' as Hex };
    expect(receivedOf(receiptWith([garbled, filledLog(ROUTER, 100n)]), ORDER, ROUTER)).toBe(100n);
  });
});
