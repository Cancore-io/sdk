/** What the chain says about an own EVM fill: its amount, what the recipient received, and a proved no-show (BUG-1710). */
import { CANCORE_ROUTER_ABI, type Hex } from '@cancore/contracts';
import { decodeEventLog, decodeParams, entryOf, topicOf, type AbiEntry } from '../chain/abi';
import type { ChainReaders } from '../chain';
import type { EvmChainId } from '../chains';
import type { FillRecord, InFlightTransaction } from '../store';
import type { TransactionDriver, TransactionReceipt } from './transactions';

const ROUTER_ABI = CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[];
export const FILL = entryOf(ROUTER_ABI, 'function', 'fill');
const FILLED = entryOf(ROUTER_ABI, 'event', 'Filled');
export const FILLED_TOPIC = topicOf(FILLED);

/** A fill record rebuilt from the fill on a nonce: the amount is the call's own argument. */
export function fillRecordOf(chain: EvmChainId, tx: InFlightTransaction, now: number): FillRecord {
  const [, amount] = decodeParams(FILL.inputs ?? [], `0x${tx.data.slice(10)}`) as [unknown, bigint];
  return { orderHash: tx.orderHash!, attempt: tx.attempt!, chain, txRef: tx.hash, amount: amount.toString(), state: 'sent', sentAtMs: tx.sentAtMs, updatedAtMs: now };
}

/** `Filled.received` of this order emitted by `router`, when the pinned ABI decodes it: another contract the fill calls may log the same topic. */
export function receivedOf(receipt: TransactionReceipt, orderHash: Hex, router: Hex): bigint | undefined {
  const emitter = router.toLowerCase();
  for (const log of receipt.logs) {
    if (log.address !== emitter || log.topics[0] !== FILLED_TOPIC) continue;
    try {
      const args = decodeEventLog(FILLED, { topics: [...log.topics], data: log.data });
      if (String(args.orderHash).toLowerCase() !== orderHash) continue;
      const value = args.received ?? args.amount;
      return typeof value === 'bigint' ? value : undefined;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * The router refuses a fill stamped after `validUntil` (`TicketExpired`). The block `required` deep (as final as a
 * fill confirmation), when stamped after `validUntil` with no fill of `orderHash` in the router, proves the order's
 * fill never executed and never will: its number, else undefined.
 */
export async function provedUnfilledAfter(driver: TransactionDriver, router: ChainReaders['router'], required: bigint | 'safe' | 'finalized', orderHash: Hex, validUntil: bigint): Promise<bigint | undefined> {
  // A tag is read once: a second read by its number may answer another block at that height (EIP-1898).
  const header = await driver.rawBlock(typeof required === 'bigint' ? (await driver.client.head()) - required + 1n : required);
  if (BigInt(String(header.timestamp)) <= validUntil) return undefined;
  return (await router.filled(orderHash, { blockHash: header.hash as Hex })) ? undefined : BigInt(String(header.number));
}
