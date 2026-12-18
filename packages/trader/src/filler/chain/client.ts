/**
 * One EVM chain behind several injected endpoints (`EvmRpc`), used in the
 * configured order (filler-node.md `rpc.<caip2>`: «the first healthy one is
 * used»):
 *
 * - **Chain id.** Every endpoint answers `eth_chainId` before its first use;
 *   one that names another chain than the configured CAIP-2 id is never used
 *   again (filler-node C-1).
 * - **Failover.** A transport or node error moves the request to the next
 *   endpoint. A revert is the chain's answer, not an endpoint failure: it is
 *   not retried elsewhere.
 * - **Head lag.** Reads at a depth start from the head; an endpoint whose head
 *   trails the best head seen by more than `maxHeadLagBlocks` is passed over
 *   while a fresher one answers (`ops.maxHeadLagBlocks`).
 * - **Depth and one block.** A read names where it reads (`ReadAt`): `latest`,
 *   `safe`, `finalized`, the deepest block with `confirmations` confirmations,
 *   a block number or a block hash. A block has N confirmations when
 *   `head − block + 1 ≥ N` (its own block counts): the rule of Cancore's
 *   router indexer and of the delivery's fill depth, so an escrow the indexer
 *   reports open at N is open here at N. The tag is resolved to one block header first, and the
 *   call is sent with that header's hash (EIP-1898 `{blockHash,
 *   requireCanonical}`), not its number: whichever endpoint serves it reads
 *   that exact block, and an endpoint on another fork fails the call instead
 *   of answering from its own block at the same height. `pin()` gives the
 *   hash once for several calls of one check.
 *
 * - **A block not there yet** (CAN-2776). Behind a load balancer the node
 *   that answers may not have the block the depth points at, or the block
 *   hash a read is pinned to, although another node does. That is
 *   `unavailable` with `blockMissing`, never `malformed`: the block is asked
 *   of every endpoint in turn, and a depth-pinned read (`call`, `balance`,
 *   `pin`, `resolve`, `block`) is tried again from the head after a pause, a
 *   few times (`missingBlockRetry`), before it fails.
 *
 * Every failure is a `ChainReadError` naming the chain and the reason. The
 * SDK never reads a chain it could not verify: a caller that gets one refuses
 * whatever depended on the read (fillers.md N-12: unverifiable → decline).
 */
import type { Hex } from '@cancore/contracts';
import { evmChainNumber, type EvmChainId } from '../chains';
import type { Logger } from '../runtime';
import type { EvmRpc } from '../rpc';

/**
 * The deepest block with `confirmations` confirmations at `head`: a block has N
 * when `head − block + 1 ≥ N`, so `head − (N − 1)`; 0 and 1 are the head, and
 * a chain shorter than that gives the genesis block.
 */
export function confirmedBlock(head: bigint, confirmations: number): bigint {
  const target = head - BigInt(Math.max(confirmations - 1, 0));
  return target < 0n ? 0n : target;
}

export type ReadAt =
  | 'latest'
  | 'safe'
  | 'finalized'
  /** `head − (confirmations − 1)`: the block an escrow must already be open at (V-E2, `openConfirmations`); 0 and 1 read the head. */
  | { confirmations: number }
  | { blockNumber: bigint }
  /** One exact block, as `pin()` returns it. */
  | { blockHash: Hex };

/** How deep an escrow must already be open (`ChainConfig.openConfirmations`): N confirmations, or a finality tag of the chain. */
export type OpenDepth = number | 'safe' | 'finalized';

/** Where a V-E2 read at `depth` reads: a tag stays the tag, a number is `{ confirmations }`. */
export function readAtDepth(depth: OpenDepth): ReadAt {
  return typeof depth === 'number' ? { confirmations: depth } : depth;
}

export function describeDepth(depth: OpenDepth): string {
  return typeof depth === 'number' ? `${depth} confirmations` : `the ${depth} block`;
}

export type ChainReadFailure =
  /** `eth_chainId` of every endpoint that answered names another chain. */
  | 'wrong-chain'
  /** No endpoint answered (transport errors, node errors, no fresh head). */
  | 'unavailable'
  /** The call reverted. */
  | 'reverted'
  /** An answer that is not what the method returns (bad hex, bad ABI encoding). A block that is missing is `unavailable`. */
  | 'malformed';

export class ChainReadError extends Error {
  override readonly name = 'ChainReadError';
  /** `unavailable` because no endpoint had the block the read needed (yet): transient, tried again. */
  readonly blockMissing: boolean;
  constructor(
    readonly chain: EvmChainId,
    readonly reason: ChainReadFailure,
    message: string,
    options?: { cause?: unknown; blockMissing?: boolean },
  ) {
    super(`${chain}: ${message}`, options);
    this.blockMissing = options?.blockMissing === true;
  }
}

/** How a read that met a missing block is tried again: `attempts` in all, waiting `delayMs`, doubled each time. */
export interface MissingBlockRetry {
  attempts: number;
  delayMs: number;
}

export const DEFAULT_MISSING_BLOCK_RETRY: MissingBlockRetry = { attempts: 4, delayMs: 250 };

export interface ChainClientOptions {
  chain: EvmChainId;
  /** In order of preference; at least one. */
  endpoints: readonly EvmRpc[];
  maxHeadLagBlocks: number;
  logger: Logger;
  /** Default `DEFAULT_MISSING_BLOCK_RETRY` (~1.75 s in all). */
  missingBlockRetry?: MissingBlockRetry;
  /** Waits between tries; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** What `health()` reports per endpoint, for the node's `check` (C-1). */
export interface EndpointHealth {
  label: string;
  /** False when `eth_chainId` named another chain; undefined when it did not answer. */
  chainIdOk?: boolean;
  head?: bigint;
  /** Blocks behind the best head of this round. */
  lag?: bigint;
  error?: string;
}

export interface BlockHeader {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
}

interface Endpoint {
  readonly rpc: EvmRpc;
  /** undefined until `eth_chainId` answered; then whether it matched. */
  chainOk?: boolean;
  /** Passed over by plain requests until the next head round finds it fresh again. */
  lagging: boolean;
}

const HEX_QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/i;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
/** A `eth_getBlockBy*` answer that is a block at all; `null` is the node not having it. */
const isBlock = (raw: unknown): boolean => typeof raw === 'object' && raw !== null;
/** `eth_getLogs` entries, each an object of a block in `[from, to]`: a log above `to` lacks its confirmations, below `from` it was read already. */
function logsOf(chain: EvmChainId, raw: unknown, from: bigint, to: bigint): Array<Record<string, unknown>> {
  const malformed = (message: string) => new ChainReadError(chain, 'malformed', message);
  if (!Array.isArray(raw)) throw malformed('eth_getLogs did not return an array');
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) throw malformed('eth_getLogs returned an entry that is not a log');
    let block: bigint;
    try {
      block = quantity((item as Record<string, unknown>).blockNumber, 'log.blockNumber');
    } catch (error) {
      throw malformed(describeError(error));
    }
    if (block < from || block > to) throw malformed(`eth_getLogs ${from}..${to} returned a log of block ${block}`);
  }
  return raw as Array<Record<string, unknown>>;
}
/** A read answer meaning "this endpoint cannot serve the read from one block": it does not have the block yet, or the block moved under the read. */
const NO_BLOCK = Symbol('no block');

export function quantity(value: unknown, what: string): bigint {
  if (typeof value !== 'string' || !HEX_QUANTITY.test(value)) throw new TypeError(`${what}: expected a hex quantity, got ${String(value)}`);
  return BigInt(value);
}

export const toQuantity = (n: bigint): string => `0x${n.toString(16)}`;

/** JSON-RPC answers that mean "the call reverted" rather than "this endpoint failed". */
function isRevert(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 3 || (typeof message === 'string' && /revert/i.test(message));
}

/** An endpoint error that means it does not have the block a call is pinned to (geth, erigon, reth, anvil, provider wordings). */
const MISSING_BLOCK = /header not found|header for hash not found|unknown block|block not found|could not find block|no block|missing trie node|block .* not found/i;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'object' && error !== null && 'message' in error ? String((error as { message: unknown }).message) : String(error));

/** anvil answers an unknown block hash with -32001 "Resource not found"; the wording alone is too generic to count without the code. */
const ANVIL_RESOURCE_NOT_FOUND = -32001;

const codeOf = (error: unknown): unknown => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);

/** The JSON-RPC code, also where an adapter keeps the raw answer nested (ethers v6 `provider.send`: `.error`). */
const rpcCodes = (error: unknown): unknown[] => [codeOf(error), codeOf(typeof error === 'object' && error !== null ? (error as { error?: unknown }).error : undefined)];

function isMissingBlock(error: unknown): boolean {
  const text = describeError(error);
  if (MISSING_BLOCK.test(text)) return true;
  return rpcCodes(error).includes(ANVIL_RESOURCE_NOT_FOUND) && /resource not found/i.test(text);
}

type FailureCounts = { missing: number; malformed: number; unverified: number };

export class ChainClient {
  readonly chain: EvmChainId;
  private readonly endpoints: Endpoint[];
  private readonly expectedChainId: bigint;

  constructor(private readonly options: ChainClientOptions) {
    if (options.endpoints.length === 0) throw new TypeError(`${options.chain}: at least one RPC endpoint is required`);
    if (!Number.isSafeInteger(options.maxHeadLagBlocks) || options.maxHeadLagBlocks < 0) throw new TypeError(`${options.chain}: maxHeadLagBlocks must be a non-negative integer`);
    this.chain = options.chain;
    this.expectedChainId = evmChainNumber(options.chain);
    this.endpoints = options.endpoints.map((rpc) => ({ rpc, lagging: false }));
  }

  /**
   * One JSON-RPC request with failover: fresh endpoints in order, then the
   * lagging ones. A revert is thrown as `reverted` at once.
   */
  async request<T>(method: string, params: readonly unknown[] = []): Promise<T> {
    return this.ask<T>(method, params);
  }

  /**
   * `request`, where an answer `has` refuses (a `null` block) counts as this
   * endpoint lacking the block: the next endpoint is asked. When every
   * endpoint failed, one of them lacked the block and none answered
   * malformed, the error is `unavailable` with `blockMissing`.
   */
  private ask<T>(method: string, params: readonly unknown[], has?: (result: T) => boolean): Promise<T> {
    return this.onEndpoint(method, async (rpc) => {
      const result = await rpc.request<T>({ method, params });
      return !has || has(result) ? result : NO_BLOCK;
    });
  }

  /** `ask` for reads of several requests that must all be answered by one endpoint; `NO_BLOCK` moves to the next. */
  private async onEndpoint<T>(method: string, read: (rpc: EvmRpc) => Promise<T | typeof NO_BLOCK>): Promise<T> {
    const ordered = [...this.endpoints.filter((e) => !e.lagging), ...this.endpoints.filter((e) => e.lagging)];
    const errors: string[] = [];
    const counts: FailureCounts = { missing: 0, malformed: 0, unverified: 0 };
    for (const endpoint of ordered) {
      if (!(await this.verified(endpoint, errors))) {
        counts.unverified += 1;
        continue;
      }
      try {
        const result = await read(endpoint.rpc);
        if (result !== NO_BLOCK) return result;
        counts.missing += 1;
        errors.push(`${endpoint.rpc.label}: no such block`);
        this.options.logger.warn('chain: endpoint has no such block, trying the next', { chain: this.chain, endpoint: endpoint.rpc.label, method });
      } catch (error) {
        this.endpointFailed(method, endpoint.rpc.label, error, errors, counts);
      }
    }
    throw this.failedOnEvery(method, errors, counts);
  }

  /** Records one endpoint's failure; a revert is the chain's answer and is thrown at once. */
  private endpointFailed(method: string, label: string, error: unknown, errors: string[], counts: FailureCounts): void {
    if (isRevert(error)) throw new ChainReadError(this.chain, 'reverted', `${method} reverted: ${describeError(error)}`, { cause: error });
    if (isMissingBlock(error)) counts.missing += 1;
    if (error instanceof ChainReadError && error.reason === 'malformed') counts.malformed += 1;
    errors.push(`${label}: ${describeError(error)}`);
    this.options.logger.warn('chain: endpoint failed, trying the next', { chain: this.chain, endpoint: label, method, error: describeError(error) });
  }

  /**
   * Every endpoint failed: `malformed` when every endpoint that passed the
   * chain check (this time or before) answered so; a missing block when one of them lacked the block
   * and none answered malformed (a spare that is down is no proof the block is
   * not coming: the bounded retry is cheaper than a declined fill); else `exhausted`.
   */
  private failedOnEvery(method: string, errors: string[], counts: FailureCounts): ChainReadError {
    const onChain = errors.length - counts.unverified;
    if (counts.malformed > 0 && counts.malformed === onChain) return new ChainReadError(this.chain, 'malformed', `${method}: every endpoint on this chain answered malformed (${errors.join('; ')})`);
    const error = this.exhausted(method, errors);
    if (error.reason === 'unavailable' && counts.missing > 0 && counts.malformed === 0) {
      return new ChainReadError(this.chain, 'unavailable', `${method}: an endpoint lacks the block and none answered (${errors.join('; ')})`, { blockMissing: true });
    }
    return error;
  }

  /** Runs a depth-pinned read again, from the head, while it fails only for a missing block. */
  private async retried<T>(read: () => Promise<T>): Promise<T> {
    const { attempts, delayMs } = this.options.missingBlockRetry ?? DEFAULT_MISSING_BLOCK_RETRY;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof ChainReadError && error.blockMissing) || attempt >= attempts) throw error;
        const wait = delayMs * 2 ** (attempt - 1);
        this.options.logger.warn('chain: block not there yet, reading again', { chain: this.chain, attempt, waitMs: wait, error: error.message });
        await sleep(wait);
      }
    }
  }

  /**
   * The head, from the first endpoint in order whose head is within
   * `maxHeadLagBlocks` of the best head the endpoints report this round (only
   * this round: one inflated answer never condemns the others for good).
   */
  async head(): Promise<bigint> {
    const errors: string[] = [];
    const heads = await Promise.all(
      this.endpoints.map(async (endpoint) => {
        if (!(await this.verified(endpoint, errors))) return undefined;
        try {
          return quantity(await endpoint.rpc.request({ method: 'eth_blockNumber', params: [] }), 'eth_blockNumber');
        } catch (error) {
          errors.push(`${endpoint.rpc.label}: ${describeError(error)}`);
          return undefined;
        }
      }),
    );
    const best = heads.reduce<bigint>((max, h) => (h !== undefined && h > max ? h : max), -1n);
    const floor = best - BigInt(this.options.maxHeadLagBlocks);
    let chosen: bigint | undefined;
    this.endpoints.forEach((endpoint, i) => {
      const h = heads[i];
      if (h === undefined) return;
      endpoint.lagging = h < floor;
      if (endpoint.lagging) {
        this.options.logger.warn('chain: endpoint head lags, passed over', { chain: this.chain, endpoint: endpoint.rpc.label, head: h.toString(), best: best.toString() });
      } else chosen ??= h;
    });
    if (chosen === undefined) throw this.exhausted('eth_blockNumber', errors);
    return chosen;
  }

  /** The block number a read at `at` reads. */
  resolve(at: ReadAt): Promise<bigint> {
    return this.retried(() => this.resolveOnce(at));
  }

  private async resolveOnce(at: ReadAt): Promise<bigint> {
    if (typeof at === 'object' && 'blockHash' in at) return (await this.blockByHashOnce(at.blockHash)).number;
    if (typeof at === 'object' && 'blockNumber' in at) return at.blockNumber;
    if (typeof at === 'object') {
      if (!Number.isSafeInteger(at.confirmations) || at.confirmations < 0) throw new TypeError('confirmations must be a non-negative integer');
      return confirmedBlock(await this.head(), at.confirmations);
    }
    if (at === 'latest') return this.head();
    return (await this.blockOnce(at)).number;
  }

  /** The one block a read at `at` reads, as `{ blockHash }` for further calls of the same check. */
  pin(at: ReadAt): Promise<{ blockHash: Hex }> {
    return this.retried(() => this.pinOnce(at));
  }

  private async pinOnce(at: ReadAt): Promise<{ blockHash: Hex }> {
    if (typeof at === 'object' && 'blockHash' in at) return { blockHash: at.blockHash };
    if (at === 'safe' || at === 'finalized') return { blockHash: (await this.blockOnce(at)).hash };
    return { blockHash: (await this.blockOnce(await this.resolveOnce(at))).hash };
  }

  /**
   * `eth_call` of `data` on `to`, in the one block `at` resolves to. A block
   * missing on every endpoint — at pinning or at the call — re-pins from the
   * head and calls again (a depth read moves with the head; a hash stays).
   */
  call(to: Hex, data: Hex, at: ReadAt = 'latest'): Promise<Hex> {
    return this.retried(async () => {
      const { blockHash } = await this.pinOnce(at);
      const result = await this.ask<unknown>('eth_call', [{ to, data }, { blockHash, requireCanonical: true }]);
      if (typeof result !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(result)) throw new ChainReadError(this.chain, 'malformed', `eth_call returned ${String(result)}`);
      return result as Hex;
    });
  }

  /** A block header by number or tag; `unavailable` (`blockMissing`) when no endpoint has it after the retries. */
  block(at: bigint | 'latest' | 'safe' | 'finalized'): Promise<BlockHeader> {
    return this.retried(() => this.blockOnce(at));
  }

  /**
   * `eth_getLogs` over `[from, to]` and the header of `to`, all from one endpoint
   * that holds `to` with the same hash before and after the logs (BUG-1907): an
   * endpoint behind `to` answers only the logs it has, and a reorg between the
   * reads would pair the logs of one fork with the header of another. Either is
   * a missing block: the next endpoint is asked, then the read is tried again.
   * An answer that is not a list of logs of `[from, to]` fails over too.
   */
  logs(filter: { address: Hex; topics: unknown[] }, from: bigint, to: bigint): Promise<{ logs: Array<Record<string, unknown>>; header: BlockHeader }> {
    const tag = toQuantity(to);
    const headerOf = async (rpc: EvmRpc) => {
      const raw = await rpc.request<unknown>({ method: 'eth_getBlockByNumber', params: [tag, false] });
      return isBlock(raw) ? this.header(raw, tag) : undefined;
    };
    return this.retried(() =>
      this.onEndpoint('eth_getLogs', async (rpc) => {
        const before = await headerOf(rpc);
        if (!before) return NO_BLOCK;
        const logs = logsOf(this.chain, await rpc.request<unknown>({ method: 'eth_getLogs', params: [{ ...filter, fromBlock: toQuantity(from), toBlock: tag }] }), from, to);
        const after = await headerOf(rpc);
        return after?.hash === before.hash ? { logs, header: after } : NO_BLOCK;
      }),
    );
  }

  private async blockOnce(at: bigint | 'latest' | 'safe' | 'finalized'): Promise<BlockHeader> {
    const tag = typeof at === 'bigint' ? toQuantity(at) : at;
    return this.header(await this.ask<unknown>('eth_getBlockByNumber', [tag, false], isBlock), tag);
  }

  private header(raw: unknown, tag: string): BlockHeader {
    if (typeof raw !== 'object' || raw === null) throw new ChainReadError(this.chain, 'unavailable', `no block ${tag}`, { blockMissing: true });
    const { number, hash, parentHash } = raw as Record<string, unknown>;
    try {
      if (typeof hash !== 'string' || !HEX32.test(hash) || typeof parentHash !== 'string' || !HEX32.test(parentHash)) throw new TypeError('bad hash');
      return { number: quantity(number, 'block.number'), hash: hash.toLowerCase() as Hex, parentHash: parentHash.toLowerCase() as Hex };
    } catch (error) {
      throw new ChainReadError(this.chain, 'malformed', `block ${tag}: ${describeError(error)}`, { cause: error });
    }
  }

  /** A block header by hash; `unavailable` (`blockMissing`) when no endpoint has it after the retries. */
  blockByHash(hash: Hex): Promise<BlockHeader> {
    return this.retried(() => this.blockByHashOnce(hash));
  }

  private async blockByHashOnce(hash: Hex): Promise<BlockHeader> {
    return this.header(await this.ask<unknown>('eth_getBlockByHash', [hash, false], isBlock), hash);
  }

  /** Native balance of `address`, in the one block `at` resolves to; a missing block is tried again as in `call`. */
  balance(address: Hex, at: ReadAt = 'latest'): Promise<bigint> {
    return this.retried(async () => {
      const { blockHash } = await this.pinOnce(at);
      const raw = await this.ask<unknown>('eth_getBalance', [address, { blockHash, requireCanonical: true }]);
      try {
        return quantity(raw, 'eth_getBalance');
      } catch (error) {
        throw new ChainReadError(this.chain, 'malformed', describeError(error), { cause: error });
      }
    });
  }

  /** Every endpoint, probed now: chain id, head, lag. Never throws. */
  async health(): Promise<EndpointHealth[]> {
    const rows = await Promise.all(
      this.endpoints.map(async (endpoint): Promise<EndpointHealth> => {
        const row: EndpointHealth = { label: endpoint.rpc.label };
        try {
          row.chainIdOk = quantity(await endpoint.rpc.request({ method: 'eth_chainId', params: [] }), 'eth_chainId') === this.expectedChainId;
          if (!row.chainIdOk) return row;
          row.head = quantity(await endpoint.rpc.request({ method: 'eth_blockNumber', params: [] }), 'eth_blockNumber');
        } catch (error) {
          row.error = describeError(error);
        }
        return row;
      }),
    );
    const best = rows.reduce((max, r) => (r.head !== undefined && r.head > max ? r.head : max), -1n);
    for (const r of rows) if (r.head !== undefined) r.lag = best - r.head;
    return rows;
  }

  /** Whether `endpoint` serves the configured chain; asks `eth_chainId` once. */
  private async verified(endpoint: Endpoint, errors: string[]): Promise<boolean> {
    if (endpoint.chainOk !== undefined) {
      if (!endpoint.chainOk) errors.push(`${endpoint.rpc.label}: wrong chain`);
      return endpoint.chainOk;
    }
    let chainId: bigint;
    try {
      chainId = quantity(await endpoint.rpc.request({ method: 'eth_chainId', params: [] }), 'eth_chainId');
    } catch (error) {
      errors.push(`${endpoint.rpc.label}: eth_chainId: ${describeError(error)}`);
      return false;
    }
    endpoint.chainOk = chainId === this.expectedChainId;
    if (!endpoint.chainOk) {
      errors.push(`${endpoint.rpc.label}: wrong chain`);
      this.options.logger.error('chain: endpoint serves another chain, never used', { chain: this.chain, endpoint: endpoint.rpc.label, chainId: chainId.toString() });
    }
    return endpoint.chainOk;
  }

  private exhausted(method: string, errors: string[]): ChainReadError {
    const allWrong = this.endpoints.every((e) => e.chainOk === false);
    return new ChainReadError(this.chain, allWrong ? 'wrong-chain' : 'unavailable', `${method}: no endpoint answered (${errors.join('; ') || 'none'})`);
  }
}
