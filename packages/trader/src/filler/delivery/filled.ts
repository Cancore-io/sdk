import { CANCORE_ROUTER_ABI, fillerIdHash, type Hex } from '@cancore/contracts';
import { decodeEventLog, entryOf, topicOf, type AbiEntry } from '../chain/abi';
import type { ChainClient } from '../chain/client';
import { inclusionDepth, type TransactionDriver, type TransactionReceipt } from './transactions';

export const FILLED = entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'event', 'Filled');
export const FILLED_TOPIC = topicOf(FILLED);
/**
 * Blocks below the block the router was first read to hold a fill that its `Filled` log is looked in, and blocks after
 * that block the log may take to show before the fill is taken for none of this attempt.
 */
export const FILLED_LOOKBACK = 5_000n;
/** Blocks per `eth_getLogs`, as `RouterEventWatcher` reads: providers refuse wider ranges. */
const FILLED_CHUNK = 2_000n;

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
export function filledSeen(logs: readonly Record<string, unknown>[], own: OwnFill): FilledSeen | undefined {
  const lower = (value: unknown) => String(value).toLowerCase();
  const fillerId = fillerIdHash(own.fillerId);
  let other: FilledSeen | undefined;
  for (const log of logs) {
    if (typeof log.transactionHash !== 'string' || !Array.isArray(log.topics) || typeof log.data !== 'string') continue;
    let args: Record<string, unknown>;
    try {
      args = decodeEventLog(FILLED, { topics: log.topics as Hex[], data: log.data as Hex });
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

/** The `Filled` logs of `router` for `orderHash` in `[from, to]`, read `FILLED_CHUNK` blocks at a time. */
async function filledLogs(client: Pick<ChainClient, 'logs'>, router: Hex, orderHash: Hex, from: bigint, to: bigint): Promise<Record<string, unknown>[]> {
  const logs: Record<string, unknown>[] = [];
  for (let lo = from; lo <= to; lo += FILLED_CHUNK) {
    const hi = lo + FILLED_CHUNK - 1n < to ? lo + FILLED_CHUNK - 1n : to;
    logs.push(...(await client.logs({ address: router, topics: [FILLED_TOPIC, orderHash] }, lo, hi)).logs);
  }
  return logs;
}

type Logged = { why: string; detail: Record<string, unknown> };

/** Which fill the router holds for `own.orderHash`, as its `Filled` log and the receipt of that log's transaction show. */
export type LocatedFill =
  | { kind: 'own'; txHash: Hex; receipt: TransactionReceipt; depth: bigint }
  /** Another attempt, delivery key or filler filled, in a canonical block `depth` deep: `own` never fills. */
  | ({ kind: 'other'; receipt: TransactionReceipt; depth: bigint } & Logged)
  /** No `Filled` of `own` showed in the `FILLED_LOOKBACK` blocks after the fill was first read: none of `own`. */
  | ({ kind: 'lost' } & Logged)
  /** The log or its receipt is not visible yet, or not canonical: look again next tick. */
  | ({ kind: 'unseen' } & Logged);

/**
 * The router held a fill for `own.orderHash` in block `at`; `track.filledBy` keeps the block it was first read in. The
 * logs are read from `FILLED_LOOKBACK` blocks below that block up to `at`, at most `FILLED_LOOKBACK` above it, so a log
 * that lags the state stays in reach for as long as it is waited for. Once the log of `own` shows, the fill is never
 * given up: its receipt and depth are waited for however long they take (a `safe` depth can lag past the lookback).
 */
export async function locateFill(driver: Pick<TransactionDriver, 'client' | 'receipt' | 'isCanonical'>, router: Hex, own: OwnFill, at: { blockHash: Hex }, track: { filledBy?: bigint }): Promise<LocatedFill> {
  const to = await driver.client.resolve(at);
  const filledBy = (track.filledBy ??= to);
  const until = filledBy + FILLED_LOOKBACK;
  const seen = filledSeen(await filledLogs(driver.client, router, own.orderHash, filledBy > FILLED_LOOKBACK ? filledBy - FILLED_LOOKBACK : 0n, to < until ? to : until), own);
  // shortcut: a fill of `own` mined more than FILLED_LOOKBACK blocks before it was first read is taken for none of it, redo with a lower bound from the attempt's first send if replicas stay down that long.
  if (!seen?.own && to > until) return { kind: 'lost', why: 'the router holds a fill whose Filled log is past the lookback', detail: { filledBy: filledBy.toString() } };
  const receipt = seen && (await driver.receipt(seen.txHash));
  if (!seen || !receipt) return { kind: 'unseen', why: 'the router holds the fill, its receipt is not visible yet', detail: { txHash: seen?.txHash } };
  if (!(await driver.isCanonical(receipt))) return { kind: 'unseen', why: 'the fill receipt is not canonical yet', detail: { txHash: seen.txHash, block: receipt.blockNumber.toString() } };
  const depth = inclusionDepth(await driver.client.head(), receipt);
  if (seen.own) return { kind: 'own', txHash: seen.txHash, receipt, depth };
  // A reverted transaction filled nothing: its log came from another fork.
  if (receipt.status !== 1) return { kind: 'unseen', why: 'the Filled of another attempt, delivery key or filler names a reverted transaction', detail: { txHash: seen.txHash } };
  return { kind: 'other', receipt, depth, why: 'the router holds a fill of another attempt, delivery key or filler', detail: { txHash: seen.txHash, filledAttempt: seen.attempt, deliveryKey: seen.deliveryKey } };
}
