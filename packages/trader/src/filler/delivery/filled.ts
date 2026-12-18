import { fillerIdHash, type Hex } from '@cancore/contracts';
import { decodeEventLog, decodeParams, selectorOf } from '../chain/abi';
import type { ChainClient } from '../chain/client';
import { FILL, FILLED, FILLED_TOPIC } from './fillOutcome';
import { inclusionDepth, type TransactionDriver, type TransactionReceipt } from './transactions';

/**
 * Blocks after the last block of the ticket window that the `Filled` log may take to show (a log index lags the state)
 * before the fill the router holds is taken for none of this attempt.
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

/** The ticket window of the attempt, unix s: the router fills only in a block whose timestamp is in it (`TicketNotYetValid`, `TicketExpired`). */
export interface TicketWindow {
  validFrom: bigint;
  validUntil: bigint;
}

/** The window of the ticket a `fill` call carries, the one the router checks it against; undefined for other calldata. */
export function ticketWindowOf(data: Hex): TicketWindow | undefined {
  if (!data.startsWith(selectorOf(FILL))) return undefined;
  try {
    const ticket = decodeParams(FILL.inputs ?? [], `0x${data.slice(10)}`)[2] as Record<string, unknown>;
    return { validFrom: BigInt(String(ticket.validFrom)), validUntil: BigInt(String(ticket.validUntil)) };
  } catch {
    return undefined;
  }
}

/** What `locateFill` keeps on a tracked nonce between ticks: none of it depends on when the nonce was first read. */
export interface FillTrack {
  /** The first block whose timestamp is at or after `validFrom`. */
  fillFrom?: bigint;
  /** The last block whose timestamp is at or before `validUntil`, once the chain is past it. */
  fillUntil?: bigint;
  /** The highest block the kept window was found from, with its hash: a reorg that replaces it may move the window. */
  windowEdge?: { block: bigint; hash: string };
  /** The transaction the `Filled` of our own attempt, key and filler named, or the record's inclusion after a restart: an empty log read later does not undo it. */
  ownFill?: Hex;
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
    if (log.removed === true || typeof log.transactionHash !== 'string' || !Array.isArray(log.topics) || typeof log.data !== 'string') continue;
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
  /** No `Filled` of `own` in the ticket window, `FILLED_LOOKBACK` blocks past it, and no transaction of the nonce known: none of `own`. */
  | ({ kind: 'lost' } & Logged)
  /** The log or its receipt is not visible yet, or not canonical: look again next tick. */
  | ({ kind: 'unseen' } & Logged);

type Located = Pick<TransactionDriver, 'client' | 'receipt' | 'isCanonical' | 'rawBlock' | 'known'>;

const timestampOf = async (driver: Pick<TransactionDriver, 'rawBlock'>, block: bigint) => BigInt(String((await driver.rawBlock(block)).timestamp));

/** The first block in `[0, to]` whose timestamp is at least `time`, `to + 1` when none: block timestamps never decrease. */
async function firstBlockAt(driver: Pick<TransactionDriver, 'rawBlock'>, time: bigint, to: bigint): Promise<bigint> {
  let lo = 0n;
  let hi = to + 1n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await timestampOf(driver, mid)) >= time) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

const blockHashOf = async (driver: Pick<TransactionDriver, 'rawBlock'>, block: bigint) => String((await driver.rawBlock(block)).hash);

/** Whether `fillFrom` is the first block at or after `validFrom` and `fillUntil` the last at or before `validUntil`, as the chain reads now. */
async function boundsHold(driver: Pick<TransactionDriver, 'rawBlock'>, ticket: TicketWindow, fillFrom: bigint, fillUntil: bigint | undefined): Promise<boolean> {
  if (fillFrom > 0n && (await timestampOf(driver, fillFrom - 1n)) >= ticket.validFrom) return false;
  if ((await timestampOf(driver, fillFrom)) < ticket.validFrom) return false;
  return fillUntil === undefined || ((await timestampOf(driver, fillUntil)) <= ticket.validUntil && (await timestampOf(driver, fillUntil + 1n)) > ticket.validUntil);
}

/**
 * The bounds of the ticket window up to `to`, with the hash of the highest block they were found from; none while the
 * window is not open. The searches read blocks by number, so a reorg during them may mix two chains: the bounds are
 * returned only when they hold again between two equal reads of that hash, else none, to be found on a later read.
 */
async function foundWindow(driver: Pick<TransactionDriver, 'rawBlock'>, ticket: TicketWindow, to: bigint): Promise<FillTrack> {
  const fillFrom = await firstBlockAt(driver, ticket.validFrom, to);
  if (fillFrom > to) return {};
  const fillUntil = (await timestampOf(driver, to)) > ticket.validUntil ? (await firstBlockAt(driver, ticket.validUntil + 1n, to)) - 1n : undefined;
  const edge = fillUntil === undefined ? fillFrom : fillUntil + 1n;
  const hash = await blockHashOf(driver, edge);
  if (!(await boundsHold(driver, ticket, fillFrom, fillUntil)) || (await blockHashOf(driver, edge)) !== hash) return {};
  return { fillFrom, fillUntil, windowEdge: { block: edge, hash } };
}

/**
 * The blocks of the ticket window up to `to`, kept on `track` once found. A block hash commits to every block below it,
 * so while the highest block they were found from is still canonical, so are the kept bounds; once a reorg replaced it
 * they are found again before the logs are read. No block while the bounds are not found.
 */
async function windowBlocks(driver: Located, ticket: TicketWindow, to: bigint, track: FillTrack): Promise<{ from: bigint; to: bigint }> {
  if (track.windowEdge && (track.windowEdge.block > to || (await blockHashOf(driver, track.windowEdge.block)) !== track.windowEdge.hash)) track.fillFrom = track.fillUntil = track.windowEdge = undefined;
  if (track.fillFrom === undefined || (track.fillUntil === undefined && (await timestampOf(driver, to)) > ticket.validUntil)) Object.assign(track, await foundWindow(driver, ticket, to));
  if (track.fillFrom === undefined) return { from: to + 1n, to };
  return { from: track.fillFrom, to: track.fillUntil !== undefined && track.fillUntil < to ? track.fillUntil : to };
}

/** Whether no `Filled` of `own` can show any more: the window closed `FILLED_LOOKBACK` blocks ago and the node knows no transaction of the nonce. */
async function givenUp(driver: Located, track: FillTrack, to: bigint, journaled: readonly Hex[]): Promise<boolean> {
  if (track.fillUntil === undefined || to <= track.fillUntil + FILLED_LOOKBACK) return false;
  for (const hash of journaled) if (await driver.known(hash)) return false;
  return true;
}

/** Whether the canonical receipt of `hash` holds the `Filled` of `own` from `router`: a record kept before BUG-1908 may name the fill of another attempt. */
export async function provenOwnFill(driver: Pick<TransactionDriver, 'receipt' | 'isCanonical'>, router: Hex, own: OwnFill, hash: Hex): Promise<boolean> {
  const receipt = await driver.receipt(hash);
  if (!receipt || !(await driver.isCanonical(receipt))) return false;
  const logs = receipt.logs.filter((log) => log.address === router.toLowerCase()).map((log) => ({ ...log, transactionHash: hash }));
  return filledSeen(logs, own)?.own === true;
}

/** Our own fill seen before, while the node knows its transaction: a reorg that dropped it ends the wait for it. */
async function remembered(driver: Located, track: FillTrack, own: OwnFill): Promise<FilledSeen | undefined> {
  if (!track.ownFill) return undefined;
  if (await driver.known(track.ownFill)) return { txHash: track.ownFill, own: true, attempt: own.attempt, deliveryKey: own.deliveryKey.toLowerCase() };
  track.ownFill = undefined;
  return undefined;
}

/**
 * The router held a fill for `own.orderHash` in block `at`. A fill of `own` is mined inside its ticket window, so the
 * logs are read over the blocks of that window, whenever the nonce is first read and across restarts. The attempt is
 * given up only when no log of `own` showed in the window, the window closed `FILLED_LOOKBACK` blocks ago, and the node
 * knows none of the `journaled` transactions of the nonce, whose receipts could still show. Once the log of `own`
 * shows, its transaction is kept on `track`: its receipt and depth are waited for however long they take.
 */
export async function locateFill(driver: Located, router: Hex, own: OwnFill, at: { blockHash: Hex }, track: FillTrack, ticket: TicketWindow | undefined, journaled: readonly Hex[]): Promise<LocatedFill> {
  if (!ticket) return { kind: 'unseen', why: 'the router holds the fill, the journaled fill carries no ticket to bound its Filled log by', detail: {} };
  const to = await driver.client.resolve(at);
  const window = await windowBlocks(driver, ticket, to, track);
  const logged = filledSeen(await filledLogs(driver.client, router, own.orderHash, window.from, window.to), own);
  const seen = logged ?? (await remembered(driver, track, own));
  if (seen?.own) track.ownFill = seen.txHash;
  else if (!track.ownFill && (await givenUp(driver, track, to, journaled))) return { kind: 'lost', why: 'the router holds a fill with no Filled of this attempt in its ticket window', detail: { fillFrom: window.from.toString(), fillUntil: track.fillUntil?.toString() } };
  const receipt = seen && (await driver.receipt(seen.txHash));
  if (!seen || !receipt) return { kind: 'unseen', why: 'the router holds the fill, its receipt is not visible yet', detail: { txHash: seen?.txHash } };
  if (!(await driver.isCanonical(receipt))) return { kind: 'unseen', why: 'the fill receipt is not canonical yet', detail: { txHash: seen.txHash, block: receipt.blockNumber.toString() } };
  const depth = inclusionDepth(await driver.client.head(), receipt);
  if (seen.own) return { kind: 'own', txHash: seen.txHash, receipt, depth };
  // A reverted transaction filled nothing: its log came from another fork.
  if (receipt.status !== 1) return { kind: 'unseen', why: 'the Filled of another attempt, delivery key or filler names a reverted transaction', detail: { txHash: seen.txHash } };
  return { kind: 'other', receipt, depth, why: 'the router holds a fill of another attempt, delivery key or filler', detail: { txHash: seen.txHash, filledAttempt: seen.attempt, deliveryKey: seen.deliveryKey } };
}
