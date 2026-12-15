/**
 * Router events (`IntentOpened`, `Filled`, `Settled`, `Refunded`) that survive
 * reorganisations. The watcher polls `eth_getLogs` — `EvmRpc` is a plain
 * request interface, so no node subscription is assumed — and reports a log
 * only once its block has `confirmations` confirmations, so a shallow reorg never
 * produces an event at all.
 *
 * A deeper reorg is caught by re-reading block hashes: the last scanned block
 * and every block that held a reported log. A log whose block was replaced is
 * reported `removed`, the scan rewinds, and whatever the new chain holds is
 * reported `added` again. Every router event happens at most once per order,
 * so an event's identity is `(name, orderHash)`: between two `added` reports of
 * one identity there is always a `removed` — never a duplicate.
 *
 * The watcher keeps its cursor in memory; a caller that must resume after a
 * restart persists `cursor` and passes it back as `fromBlock` (a rescan
 * reports the logs of the rescanned range again).
 */
import { CANCORE_ROUTER_ABI, type Hex } from '@cancore/contracts';
import type { Logger } from '../runtime';
import { AbiDecodeError, decodeEventLog, entryOf, topicOf, type AbiEntry } from './abi';
import { ChainReadError, confirmedBlock, quantity, type BlockHeader, type ChainClient } from './client';

export const ROUTER_EVENTS = ['IntentOpened', 'Filled', 'Settled', 'Refunded'] as const;
export type RouterEventName = (typeof ROUTER_EVENTS)[number];

export interface RouterLog {
  name: RouterEventName;
  orderHash: Hex;
  /** Decoded arguments by name (the order tuple of `IntentOpened` as an object). */
  args: Readonly<Record<string, unknown>>;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
}

export type RouterEventUpdate = { kind: 'added'; log: RouterLog } | { kind: 'removed'; log: RouterLog };

export interface RouterEventWatcherOptions {
  client: ChainClient;
  /** The pinned router, from config. */
  router: Hex;
  /** A log is reported once its block has this many confirmations (`head − block + 1`; 0 and 1: at the head). */
  confirmations: number;
  /** First block to scan. */
  fromBlock: bigint;
  /** Called in chain order; awaited before the next update. */
  onUpdate: (update: RouterEventUpdate) => void | Promise<void>;
  logger: Logger;
  /** Blocks per `eth_getLogs` request. Default 2 000. */
  maxRange?: bigint;
  /** How far back reported logs are remembered for reorg checks. Default 1 024 blocks. */
  retentionBlocks?: bigint;
}

const ROUTER_ABI = CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[];
const ENTRIES = new Map<Hex, AbiEntry>(ROUTER_EVENTS.map((name) => {
  const entry = entryOf(ROUTER_ABI, 'event', name);
  return [topicOf(entry), entry];
}));

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
/** Rounds in a row a poll may stop on non-canonical logs before it fails. */
const MAX_STALLED_ROUNDS = 5;

const identity = (log: RouterLog): string => `${log.name}:${log.orderHash}`;

export class RouterEventWatcher {
  private next: bigint;
  private lastScanned: { number: bigint; hash: Hex } | undefined;
  /** Reported and not removed, by identity. */
  private readonly reported = new Map<string, RouterLog>();
  private polling: Promise<void> | undefined;
  /** Rounds in a row that stopped on a log from a non-canonical block. */
  private stalled = 0;

  constructor(private readonly options: RouterEventWatcherOptions) {
    if (!Number.isSafeInteger(options.confirmations) || options.confirmations < 0) throw new TypeError('confirmations must be a non-negative integer');
    if (options.maxRange !== undefined && options.maxRange < 1n) throw new TypeError('maxRange must be at least 1');
    this.next = options.fromBlock;
  }

  /** The next block the watcher will scan. */
  get cursor(): bigint {
    return this.next;
  }

  /** One round: check for a reorg, then report the logs of the newly confirmed blocks. One round at a time. */
  poll(): Promise<void> {
    this.polling ??= this.round().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async round(): Promise<void> {
    const { client } = this.options;
    await this.detectReorg();
    const head = await client.head();
    const confirmed = confirmedBlock(head, this.options.confirmations);
    const maxRange = this.options.maxRange ?? 2_000n;
    while (this.next <= confirmed) {
      const to = this.next + maxRange - 1n < confirmed ? this.next + maxRange - 1n : confirmed;
      const { logs, header } = await this.fetch(this.next, to);
      // The canonical check may read another endpoint than the logs came from: a log is reported only
      // when its block is the canonical one of this round; otherwise the round stops
      // and the next poll reads the range again.
      if (!(await this.canonical(logs))) {
        this.stalledRange();
        return;
      }
      // The range may be on a new fork since the previous chunk was reported.
      if (await this.detectReorg()) return;
      this.stalled = 0;
      for (const log of logs) await this.add(log);
      this.lastScanned = { number: header.number, hash: header.hash };
      this.next = to + 1n;
      // Per chunk, not per round: with maxRange > retentionBlocks a later chunk's reorg check must see exactly the logs it can rewind to.
      this.prune();
    }
  }

  private stalledRange(): void {
    // One stalled round is a race between endpoints; several in a row are an endpoint serving another fork.
    if (++this.stalled >= MAX_STALLED_ROUNDS) {
      this.stalled = 0;
      throw new ChainReadError(this.options.client.chain, 'malformed', `router logs from non-canonical blocks ${MAX_STALLED_ROUNDS} rounds in a row at block ${this.next}`);
    }
  }

  /**
   * The last scanned block and every block that holds a reported log, re-read:
   * a replaced block removes its logs and rewinds the scan to it.
   */
  private async detectReorg(): Promise<boolean> {
    const { client } = this.options;
    if (!this.lastScanned) return false;
    if ((await client.block(this.lastScanned.number)).hash === this.lastScanned.hash) return false;

    // The floor matches prune(): a log below it is no longer remembered, so it is not rescanned either.
    let rewindTo = this.lastScanned.number + 1n - (this.options.retentionBlocks ?? 1_024n);
    const byBlock = [...this.reported.values()].sort((a, b) => (a.blockNumber < b.blockNumber ? 1 : a.blockNumber > b.blockNumber ? -1 : b.logIndex - a.logIndex));
    const checked = new Map<bigint, Hex>();
    for (const log of byBlock) {
      let hash = checked.get(log.blockNumber);
      if (hash === undefined) {
        hash = (await client.block(log.blockNumber)).hash;
        checked.set(log.blockNumber, hash);
      }
      if (hash === log.blockHash) {
        // The newest block that is still canonical: everything above it is rescanned.
        rewindTo = log.blockNumber + 1n;
        break;
      }
      if (log.blockNumber < rewindTo) rewindTo = log.blockNumber;
      this.reported.delete(identity(log));
      this.options.logger.warn('chain: router log removed by a reorg', { chain: client.chain, event: log.name, orderHash: log.orderHash, block: log.blockNumber.toString() });
      await this.options.onUpdate({ kind: 'removed', log });
    }
    if (rewindTo < this.options.fromBlock) rewindTo = this.options.fromBlock;
    this.next = rewindTo;
    this.lastScanned = undefined;
    return true;
  }

  /** Whether every log's block hash is the hash of that block as the chain reads now. */
  private async canonical(logs: readonly RouterLog[]): Promise<boolean> {
    const hashes = new Map<bigint, Hex>();
    for (const log of logs) {
      let hash = hashes.get(log.blockNumber);
      if (hash === undefined) {
        hash = (await this.options.client.block(log.blockNumber)).hash;
        hashes.set(log.blockNumber, hash);
      }
      if (hash !== log.blockHash) {
        this.options.logger.warn('chain: router log from a block that is not canonical, range read again later', { chain: this.options.client.chain, block: log.blockNumber.toString() });
        return false;
      }
    }
    return true;
  }

  private async add(log: RouterLog): Promise<void> {
    const key = identity(log);
    const known = this.reported.get(key);
    if (known && known.blockHash === log.blockHash && known.logIndex === log.logIndex) return; // rescanned, still canonical
    if (known) {
      // The same event in another block without a reorg we saw: report the move, never two live copies.
      this.reported.delete(key);
      await this.options.onUpdate({ kind: 'removed', log: known });
    }
    this.reported.set(key, log);
    await this.options.onUpdate({ kind: 'added', log });
  }

  private async fetch(from: bigint, to: bigint): Promise<{ logs: RouterLog[]; header: BlockHeader }> {
    const { client, router } = this.options;
    const { logs: raw, header } = await client.logs({ address: router, topics: [[...ENTRIES.keys()]] }, from, to);
    if (!Array.isArray(raw)) throw new ChainReadError(client.chain, 'malformed', 'eth_getLogs did not return an array');
    const logs: RouterLog[] = [];
    for (const item of raw as unknown[]) {
      const log = this.routerLog(item, from, to);
      if (log) logs.push(log);
    }
    return { logs: logs.sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex)), header };
  }

  /** The router log of one `eth_getLogs` entry over `[from, to]`; undefined for a removed log or another address. */
  private routerLog(item: unknown, from: bigint, to: bigint): RouterLog | undefined {
    const { client, router } = this.options;
    if (typeof item !== 'object' || item === null) throw new ChainReadError(client.chain, 'malformed', 'eth_getLogs returned an entry that is not a log');
    const entry = item as Record<string, unknown>;
    if (entry.removed === true) return undefined;
    if (typeof entry.address !== 'string' || entry.address.toLowerCase() !== router.toLowerCase()) return undefined;
    const log = this.parse(entry);
    // A log above `to` has not got its confirmations yet; below `from` it was scanned already.
    if (log.blockNumber < from || log.blockNumber > to) throw new ChainReadError(client.chain, 'malformed', `eth_getLogs ${from}..${to} returned a log of block ${log.blockNumber}`);
    return log;
  }

  private parse(item: Record<string, unknown>): RouterLog {
    const { client } = this.options;
    try {
      const topics = item.topics as Hex[];
      if (!Array.isArray(topics) || typeof topics[0] !== 'string') throw new AbiDecodeError('no topics');
      const entry = ENTRIES.get(topics[0].toLowerCase() as Hex);
      if (!entry) throw new AbiDecodeError(`unknown topic ${topics[0]}`);
      const args = decodeEventLog(entry, { topics, data: item.data as Hex });
      if (typeof item.blockHash !== 'string' || !HEX32.test(item.blockHash) || typeof item.transactionHash !== 'string' || !HEX32.test(item.transactionHash)) {
        throw new AbiDecodeError('log without a block hash or transaction hash');
      }
      return {
        name: entry.name as RouterEventName,
        orderHash: args.orderHash as Hex,
        args,
        blockNumber: quantity(item.blockNumber, 'log.blockNumber'),
        blockHash: item.blockHash.toLowerCase() as Hex,
        transactionHash: item.transactionHash.toLowerCase() as Hex,
        logIndex: Number(quantity(item.logIndex, 'log.logIndex')),
      };
    } catch (error) {
      throw new ChainReadError(client.chain, 'malformed', `router log: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private prune(): void {
    const floor = this.next - (this.options.retentionBlocks ?? 1_024n);
    for (const [key, log] of this.reported) if (log.blockNumber < floor) this.reported.delete(key);
  }
}
