import { CANCORE_ROUTER_ABI, fillerIdHash, type Hex } from '@cancore/contracts';
import { decodeEventLog, entryOf, topicOf, type AbiEntry, type RawLog } from '../chain/abi';
import { toQuantity, type ChainClient } from '../chain/client';

export const FILLED = entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'event', 'Filled');
export const FILLED_TOPIC = topicOf(FILLED);
/** How far back a `Filled` log of an executed fill is looked for, blocks. */
export const FILLED_LOOKBACK = 5_000n;

/** A log as `eth_getLogs` answers it: nothing in it is trusted before it decodes. */
type LogAnswer = Partial<RawLog> & { transactionHash?: unknown };

/** What a `Filled` of this filler's own attempt names: the ticket's order and attempt, the delivery key that paid, the filler. */
export interface OwnFill {
  orderHash: Hex;
  attempt: number;
  deliveryKey: Hex;
  fillerId: string;
}

export interface FilledSeen {
  txHash: Hex;
  /** Whether the log names the attempt, delivery key and filler of `OwnFill`. */
  own: boolean;
  attempt: number;
  deliveryKey: string;
}

/**
 * The `Filled` of `own` among the router's logs, or one of the same order that names another attempt, delivery key or
 * filler (`own: false`): the router fills an order once (`AlreadyFilled`), so then `own` never fills. A log that does
 * not decode or names another order is passed over; undefined when none is left.
 */
export function filledSeen(logs: readonly LogAnswer[], own: OwnFill): FilledSeen | undefined {
  const lower = (value: unknown) => String(value).toLowerCase();
  const fillerId = fillerIdHash(own.fillerId);
  let other: FilledSeen | undefined;
  for (const log of logs) {
    if (typeof log?.transactionHash !== 'string') continue;
    let args: Record<string, unknown>;
    try {
      args = decodeEventLog(FILLED, { topics: [...log.topics!], data: log.data! });
    } catch {
      continue;
    }
    if (lower(args.orderHash) !== lower(own.orderHash)) continue;
    const seen = { txHash: lower(log.transactionHash) as Hex, attempt: Number(args.attempt), deliveryKey: lower(args.deliveryKey) };
    if (seen.attempt === own.attempt && seen.deliveryKey === lower(own.deliveryKey) && lower(args.fillerId) === fillerId) return { ...seen, own: true };
    other ??= { ...seen, own: false };
  }
  return other;
}

/** `filledSeen` over the `Filled` logs of `router` for `own.orderHash` in the last `FILLED_LOOKBACK` blocks; `from` is the first block read. */
export async function lookupFilled(client: Pick<ChainClient, 'head' | 'request'>, router: Hex, own: OwnFill): Promise<{ head: bigint; from: bigint; seen: FilledSeen | undefined }> {
  const head = await client.head();
  const from = head > FILLED_LOOKBACK ? head - FILLED_LOOKBACK : 0n;
  const logs = await client.request<LogAnswer[]>('eth_getLogs', [{ address: router, topics: [FILLED_TOPIC, own.orderHash], fromBlock: toQuantity(from), toBlock: 'latest' }]);
  return { head, from, seen: filledSeen(logs, own) };
}
