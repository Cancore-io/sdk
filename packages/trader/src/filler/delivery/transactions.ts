/**
 * The transactions of one delivery key on one EVM chain — `fill`, `approve`,
 * `settle`, `cancel` — on nonces leased from the store (sdk.md S16;
 * filler-node N-9, N-34). One writer per nonce: the lease owner.
 *
 * - **Write ahead.** A signed transaction is recorded on its nonce
 *   (`NonceLeases.recordTransaction`, which re-checks the lease) before it is
 *   broadcast. A lease lost in between means nothing goes out; a crash after
 *   it leaves the raw bytes for whoever drives the nonce next.
 * - **One nonce, many transactions.** A replacement (replace-by-fee) goes out
 *   on the same nonce with both fees raised by at least `feeBumpPercent`
 *   (nodes refuse less than +10 %), never above `maxFeePerGasWei`. A `fill`,
 *   `approve` or `cancel` is also never replaced above
 *   `REPLACEMENT_FEE_CAP_MULTIPLE` × the first fee of its kind on its nonce (F-3); a
 *   `settle` is held to `maxFeePerGasWei` only, and close to `refundAfter` is
 *   priced at it at once (R-14): a capped `settle` loses the filler its payout.
 * - **No gaps.** A held nonce with nothing recorded on it is reused before a
 *   new one is allocated, so a send abandoned after the nonce was taken never
 *   strands the transactions behind it.
 * - **No jumps.** The store never lowers its counter, so one inflated
 *   `pending` count would push every later nonce out of reach. A `pending`
 *   above `latest` + the open nonces of the key is not believed: the
 *   allocation takes that bound instead and the jump is reported.
 *
 * The signer only signs; this module picks the nonce, prices the
 * transaction and broadcasts it. Nothing here logs a raw transaction (S8).
 */
import type { Hex } from '@cancore/contracts';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { evmChainNumber, type EvmChainId } from '../chains';
import { ChainReadError, quantity, toQuantity, type ChainClient } from '../chain/client';
import { FillerStoppedError } from '../errors';
import type { Logger } from '../runtime';
import type { TransactionSigner } from '../signer';
import type { FillerStore, InFlightKind, InFlightTransaction, NonceLease, NonceRecord } from '../store';

/** Below this a node refuses a replacement (geth `txpool.pricebump`). */
export const MIN_FEE_BUMP_PERCENT = 10;
/** Gas of a plain transfer: the cancel transaction. */
export const TRANSFER_GAS = 21_000n;
/** A replacement of a `fill`, `approve` or `cancel` costs at most this many times the first `maxFeePerGas` on its nonce (F-3). */
export const REPLACEMENT_FEE_CAP_MULTIPLE = 3n;
/** The kinds held to the relative cap; `settle` is not (R-14). */
const RELATIVE_CAP_KINDS: ReadonlySet<InFlightKind> = new Set<InFlightKind>(['fill', 'approve', 'cancel']);

export interface FeePolicy {
  /** Both fees of a replacement are at least this much above the replaced one. */
  feeBumpPercent: number;
  /** Added on top of `eth_estimateGas`. */
  gasLimitMarginPercent: number;
  /** Ceiling on `maxFeePerGas`; undefined for none. */
  maxFeePerGasWei?: bigint;
}

export interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** A contract call (or a plain transfer) to send. */
export interface TransactionCall {
  to: Hex;
  data: Hex;
  value: bigint;
}

/** What a transaction is for, recorded with it. */
export interface TransactionPurpose {
  kind: InFlightKind;
  orderHash?: Hex;
  attempt?: number;
}

/** A log of a receipt, as the ABI decoder takes it. */
export interface ReceiptLog {
  address: Hex;
  topics: readonly Hex[];
  data: Hex;
}

export interface TransactionReceipt {
  hash: Hex;
  /** 1 success, 0 reverted. */
  status: 0 | 1;
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: readonly ReceiptLog[];
  /** The receipt as the RPC returned it (evidence). */
  raw: Readonly<Record<string, unknown>>;
}

/** How deep a receipt's block is at `head`: 1 in the head block itself. */
export const inclusionDepth = (head: bigint, receipt: Pick<TransactionReceipt, 'blockNumber'>): bigint => head - receipt.blockNumber + 1n;

interface NonceTurn {
  end: () => void;
  nonce?: bigint;
}

/** The lease of a nonce is no longer held: another replica drives it now. Nothing was broadcast. */
export class LeaseLostError extends Error {
  override readonly name = 'LeaseLostError';
  constructor(readonly lease: NonceLease) {
    super(`nonce ${lease.nonce} of ${lease.address} on ${lease.chain}: the lease is no longer held`);
  }
}

/** A replacement would have to be priced above `maxFeePerGasWei`. */
export class FeeCeilingError extends Error {
  override readonly name = 'FeeCeilingError';
}

/** A `pending` transaction count above what the key can have in flight (CAN-2636). */
export interface SuspectNonce {
  chain: EvmChainId;
  address: Hex;
  pending: bigint;
  latest: bigint;
  /** Open nonces of the key in the store, every replica's. */
  open: number;
  /** What the allocation used instead: `latest` + `open`. */
  used: bigint;
}

/** A replacement would cost more than `REPLACEMENT_FEE_CAP_MULTIPLE` × the first fee on its nonce. */
export class ReplacementCapError extends Error {
  override readonly name = 'ReplacementCapError';
}

/** How a replacement is priced beyond the bump. */
export interface ReplacementOptions {
  /** Kind of the transaction that goes out; `fill`, `approve` and `cancel` are held to the relative cap. */
  kind?: InFlightKind;
  /** The first transaction on the nonce: the base of the relative cap. */
  first?: Fees;
  /** A `settle` close to `refundAfter`: `maxFeePerGas` straight to `maxFeePerGasWei` (R-14). */
  urgent?: boolean;
}

export interface TransactionDriverOptions {
  chain: EvmChainId;
  client: ChainClient;
  signer: TransactionSigner;
  store: FillerStore;
  /** This replica (`FillerConfig.instanceId`). */
  owner: string;
  leaseTtlMs: number;
  fees: FeePolicy;
  logger: Logger;
  /** Called when `pending` looks inflated; the allocation goes on with the bound. */
  onSuspectNonce?: (suspect: SuspectNonce) => void;
  /** True once the delivery is stopped: nothing is signed or broadcast after that. */
  halted?: () => boolean;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

const ceilPercent = (value: bigint, percent: number): bigint => (value * BigInt(100 + percent) + 99n) / 100n;
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const message = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'object' && error !== null && 'message' in error ? String((error as { message: unknown }).message) : String(error);

/** A broadcast the node answers this way already holds the transaction, or its nonce is spent: not a failure of the send. */
const KNOWN = /already known|\bknown transaction|already imported|nonce too low|transaction already exists/i;

export class TransactionDriver {
  readonly chain: EvmChainId;
  readonly address: Hex;
  private readonly chainId: bigint;
  private readonly nonceWork = new Map<bigint, Promise<void>>();
  private lastTurn: Promise<void> = Promise.resolve();
  private turn: NonceTurn | undefined;

  constructor(private readonly options: TransactionDriverOptions) {
    this.chain = options.chain;
    this.address = options.signer.address.toLowerCase() as Hex;
    this.chainId = evmChainNumber(options.chain);
  }

  get client(): ChainClient {
    return this.options.client;
  }

  // -- nonces -------------------------------------------------------------------

  /**
   * A nonce to send on, leased to this replica: a held one with nothing
   * recorded on it (a send abandoned after its nonce was taken), else a new
   * one from `max(pending nonce on chain, highest allocated + 1)`.
   */
  async acquire(): Promise<NonceLease> {
    const { store, owner, leaseTtlMs } = this.options;
    const now = await store.now();
    const open = await store.nonces.listOpen(this.chain, this.address);
    for (const record of open) {
      if (record.owner !== owner || record.expiresAtMs <= now || record.transactions.length > 0) continue;
      const renewed = await store.nonces.renew(record, leaseTtlMs);
      if (renewed) return renewed;
    }
    const chainNonce = await this.plausiblePending(open.length);
    return store.nonces.allocate({ chain: this.chain, address: this.address, owner, ttlMs: leaseTtlMs, chainNonce });
  }

  /**
   * Runs `use` on a nonce from `acquire`, one turn at a time per driver: the
   * next turn starts once `use` has recorded a transaction on that nonce or
   * ended. Concurrent sends of this replica never share a nonce taken empty
   * (`acquire` alone cannot tell a nonce another send is about to record on
   * from one a failed send abandoned).
   */
  async withNonce<T>(use: (lease: NonceLease) => Promise<T>): Promise<T> {
    const turn = await this.nextTurn();
    try {
      const lease = this.holdTurn(turn, await this.acquire());
      this.refuseHalted();
      return await use(lease);
    } finally {
      this.endTurn(turn);
    }
  }

  /** `use` on `record`'s nonce in a turn of `withNonce`; undefined when the nonce is no longer held or no longer empty. */
  async withEmptyNonce<T>(record: NonceLease, use: (lease: NonceLease) => Promise<T>): Promise<T | undefined> {
    const turn = await this.nextTurn();
    try {
      if ((await this.record(record))?.transactions.length !== 0) return undefined;
      const lease = await this.renew(record);
      return lease ? await use(this.holdTurn(turn, lease)) : undefined;
    } finally {
      this.endTurn(turn);
    }
  }

  private async nextTurn(): Promise<NonceTurn> {
    const previous = this.lastTurn;
    let end!: () => void;
    this.lastTurn = new Promise<void>((resolve) => {
      end = resolve;
    });
    await previous;
    return { end };
  }

  private holdTurn(turn: NonceTurn, lease: NonceLease): NonceLease {
    turn.nonce = lease.nonce;
    this.turn = turn;
    return lease;
  }

  private endTurn(turn: NonceTurn): void {
    if (this.turn === turn) this.turn = undefined;
    turn.end();
  }

  /**
   * `pending`, unless it is above `latest` + `open`: every transaction of this
   * key not yet in a block is on an open nonce of the store (N-9: one key, one
   * writer), so more than that pending is an RPC answer not to trust — once in
   * the store's counter it would never come down. The bound is used instead.
   */
  private async plausiblePending(open: number): Promise<bigint> {
    const pending = await this.transactionCount('pending');
    const latest = await this.transactionCount('latest');
    const bound = latest + BigInt(open);
    if (pending <= bound) return pending;
    const suspect: SuspectNonce = { chain: this.chain, address: this.address, pending, latest, open, used: bound };
    this.options.logger.error('tx: the pending nonce is above latest + open nonces; not taken', {
      chain: this.chain,
      address: this.address,
      pending: pending.toString(),
      latest: latest.toString(),
      open,
    });
    this.options.onSuspectNonce?.(suspect);
    return bound;
  }

  /** Serializes reads and writes of an open nonce with its tracker. The lease still fences other replicas. */
  async withNonceWork<T>({ nonce }: NonceLease, work: () => Promise<T>): Promise<T> {
    const result = (this.nonceWork.get(nonce) ?? Promise.resolve()).then(work);
    const barrier = result.then(() => undefined, () => undefined);
    this.nonceWork.set(nonce, barrier);
    try {
      return await result;
    } finally {
      if (this.nonceWork.get(nonce) === barrier) this.nonceWork.delete(nonce);
    }
  }

  /** Extends a held lease; null when it is no longer held. */
  renew(lease: NonceLease): Promise<NonceLease | null> {
    return this.options.store.nonces.renew(lease, this.options.leaseTtlMs);
  }

  /** The store's record of `lease`'s nonce, while it is open. */
  async record(lease: NonceLease): Promise<NonceRecord | undefined> {
    return (await this.options.store.nonces.listOpen(this.chain, this.address)).find((r) => r.nonce === lease.nonce);
  }

  /** `eth_getTransactionCount` of the delivery key. */
  async transactionCount(tag: 'latest' | 'pending' | { blockHash: Hex }): Promise<bigint> {
    const block = typeof tag === 'string' ? tag : { blockHash: tag.blockHash, requireCanonical: true };
    return this.num(await this.options.client.request('eth_getTransactionCount', [this.address, block]), 'eth_getTransactionCount');
  }

  // -- pricing ------------------------------------------------------------------

  /** `eth_estimateGas` from the delivery key plus the margin. A revert is a `ChainReadError` `reverted` with the revert data in `cause.data`. */
  async estimateGas(call: TransactionCall): Promise<bigint> {
    const estimate = this.num(
      await this.options.client.request('eth_estimateGas', [{ from: this.address, to: call.to, data: call.data, value: toQuantity(call.value) }]),
      'eth_estimateGas',
    );
    return ceilPercent(estimate, this.options.fees.gasLimitMarginPercent);
  }

  /** Market fees now: tip from `eth_maxPriorityFeePerGas`, `maxFeePerGas` = 2 × base fee + tip, capped. */
  async marketFees(): Promise<Fees> {
    const block = (await this.options.client.request<Record<string, unknown> | null>('eth_getBlockByNumber', ['latest', false])) ?? {};
    const baseFee = block.baseFeePerGas === undefined ? 0n : this.num(block.baseFeePerGas, 'baseFeePerGas');
    const tip = this.num(await this.options.client.request('eth_maxPriorityFeePerGas', []), 'eth_maxPriorityFeePerGas');
    const fees = { maxFeePerGas: 2n * baseFee + tip, maxPriorityFeePerGas: tip };
    const ceiling = this.options.fees.maxFeePerGasWei;
    if (ceiling !== undefined && fees.maxFeePerGas > ceiling) {
      if (ceiling < baseFee + tip) throw new FeeCeilingError(`${this.chain}: base fee ${baseFee} + tip ${tip} is above the ceiling ${ceiling}`);
      fees.maxFeePerGas = ceiling;
    }
    return fees;
  }

  /**
   * Fees for a replacement of `last`: the market or `last` raised by
   * `feeBumpPercent`, whichever is higher — or the ceiling itself when
   * `urgent`. `ReplacementCapError` above `REPLACEMENT_FEE_CAP_MULTIPLE` ×
   * `first` for a kind held to it; `FeeCeilingError` above the ceiling.
   */
  async replacementFees(last: Fees, options: ReplacementOptions = {}): Promise<Fees> {
    const bump = Math.max(this.options.fees.feeBumpPercent, MIN_FEE_BUMP_PERCENT);
    let market: Fees;
    try {
      market = await this.marketFees();
    } catch (error) {
      if (!(error instanceof FeeCeilingError)) throw error;
      market = { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n };
    }
    const raised = (previous: bigint) => previous === 0n ? 1n : ceilPercent(previous, bump);
    const fees = {
      maxFeePerGas: max(market.maxFeePerGas, raised(last.maxFeePerGas)),
      maxPriorityFeePerGas: max(market.maxPriorityFeePerGas, raised(last.maxPriorityFeePerGas)),
    };
    if (fees.maxPriorityFeePerGas > fees.maxFeePerGas) fees.maxFeePerGas = fees.maxPriorityFeePerGas;
    const ceiling = this.options.fees.maxFeePerGasWei;
    // Urgent pricing comes first and the relative cap after it: today only settle is urgent, and
    // settle is not in RELATIVE_CAP_KINDS. A kind both urgent and capped would be refused here.
    if (options.urgent && ceiling !== undefined && fees.maxFeePerGas < ceiling) fees.maxFeePerGas = ceiling;
    if (options.first && options.kind && RELATIVE_CAP_KINDS.has(options.kind)) {
      const cap = max(1n, options.first.maxFeePerGas) * REPLACEMENT_FEE_CAP_MULTIPLE;
      if (fees.maxFeePerGas > cap) {
        throw new ReplacementCapError(`${this.chain}: a replacement needs maxFeePerGas ${fees.maxFeePerGas}, above ${REPLACEMENT_FEE_CAP_MULTIPLE}× the first fee ${options.first.maxFeePerGas}`);
      }
    }
    if (ceiling !== undefined && fees.maxFeePerGas > ceiling) throw new FeeCeilingError(`${this.chain}: a replacement needs maxFeePerGas ${fees.maxFeePerGas}, above the ceiling ${ceiling}`);
    return fees;
  }

  // -- sending ------------------------------------------------------------------

  /**
   * Signs `call` on `lease`'s nonce, records it (re-checking the lease), then
   * broadcasts it. `LeaseLostError` when the lease is gone — then nothing was
   * recorded or sent. A broadcast the node refuses is thrown after the record:
   * the transaction stays on the nonce and is rebroadcast or replaced later.
   */
  async send(lease: NonceLease, call: TransactionCall, gasLimit: bigint, fees: Fees, purpose: TransactionPurpose, sentAtMs: number): Promise<InFlightTransaction> {
    this.refuseHalted();
    const raw = await this.options.signer.signTransaction({ chainId: this.chainId, nonce: lease.nonce, to: call.to, data: call.data, value: call.value, gasLimit, ...fees });
    if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(raw)) throw new TypeError(`${this.chain}: the signer returned no raw transaction`);
    // A stop during a slow (remote) signature: the raw is dropped, the nonce stays empty and is reused.
    this.refuseHalted();
    const tx: InFlightTransaction = {
      hash: `0x${bytesToHex(keccak_256(hexToBytes(raw.slice(2))))}`,
      raw: raw.toLowerCase() as Hex,
      kind: purpose.kind,
      ...(purpose.orderHash ? { orderHash: purpose.orderHash } : {}),
      ...(purpose.attempt !== undefined ? { attempt: purpose.attempt } : {}),
      to: call.to.toLowerCase() as Hex,
      data: call.data,
      value: call.value,
      gasLimit,
      ...fees,
      sentAtMs,
    };
    const recorded = await this.options.store.nonces.recordTransaction(lease, tx);
    // Only a definite answer ends the turn: after a store error the nonce may still be empty.
    if (this.turn?.nonce === lease.nonce) this.endTurn(this.turn);
    if (!recorded) throw new LeaseLostError(lease);
    await this.broadcast(tx);
    return tx;
  }

  /** The open nonce of this key that carries a transaction for `purpose`, whoever holds it. */
  async recordOf(purpose: TransactionPurpose): Promise<NonceRecord | undefined> {
    return (await this.options.store.nonces.listOpen(this.chain, this.address)).find((r) => r.transactions.some((t) => t.kind === purpose.kind && t.orderHash === purpose.orderHash && t.attempt === purpose.attempt));
  }

  /** The transaction a thrown `send` of `call` for `purpose` left on `lease`'s nonce; undefined when absent or the nonce is another replica's now (its new owner drives those bytes). */
  async recordedSend(lease: NonceLease, call: TransactionCall, purpose: TransactionPurpose): Promise<InFlightTransaction | undefined> {
    const record = await this.record(lease);
    const last = record?.transactions.at(-1);
    if (record?.owner !== this.options.owner || !last || last.kind !== purpose.kind || last.orderHash !== purpose.orderHash || last.attempt !== purpose.attempt) return undefined;
    return last.to === call.to.toLowerCase() && last.data === call.data && last.value === call.value ? last : undefined;
  }

  /**
   * `send`, where a broadcast the node refused after the record still counts as
   * sent: the transaction stays on the nonce, and the tracker of the nonce
   * rebroadcasts it. Thrown: `LeaseLostError`, a failure before the record, and
   * a nonce no longer this owner's or whose last transaction is not this call.
   */
  async sendKeepingRecord(lease: NonceLease, call: TransactionCall, gasLimit: bigint, fees: Fees, purpose: TransactionPurpose, sentAtMs: number): Promise<InFlightTransaction> {
    try {
      return await this.send(lease, call, gasLimit, fees, purpose, sentAtMs);
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      const recorded = await this.recordedSend(lease, call, purpose);
      if (!recorded) throw error;
      this.options.logger.warn('tx: broadcast refused, the tracker retries it', { chain: this.chain, nonce: lease.nonce.toString(), ...purpose, txHash: recorded.hash, error: message(error) });
      return recorded;
    }
  }

  /** `eth_sendRawTransaction`; an answer that the node already has it, or that its nonce is spent, is not an error. */
  async broadcast(tx: InFlightTransaction): Promise<void> {
    // A transaction recorded before the stop stays on its nonce: the tracker of the next start broadcasts it.
    this.refuseHalted();
    try {
      await this.options.client.request('eth_sendRawTransaction', [tx.raw]);
    } catch (error) {
      const cause = error instanceof ChainReadError ? error.cause : error;
      if (KNOWN.test(message(cause)) || KNOWN.test(message(error))) {
        this.options.logger.debug('tx: node already holds it or the nonce is spent', { chain: this.chain, hash: tx.hash, kind: tx.kind });
        return;
      }
      throw error;
    }
  }

  private refuseHalted(): void {
    if (this.options.halted?.()) throw new FillerStoppedError(`${this.chain}: delivery stopped, nothing is signed or broadcast`);
  }

  // -- reading ------------------------------------------------------------------

  /** The receipt of `hash`, or undefined while it is not in a block. */
  async receipt(hash: Hex): Promise<TransactionReceipt | undefined> {
    const raw = await this.options.client.request<Record<string, unknown> | null>('eth_getTransactionReceipt', [hash]);
    if (raw === null || raw === undefined || raw.blockHash === null || raw.blockHash === undefined) return undefined;
    try {
      const blockHash = String(raw.blockHash);
      if (!HEX32.test(blockHash)) throw new TypeError('blockHash');
      const status = quantity(raw.status, 'status');
      const logs = Array.isArray(raw.logs) ? (raw.logs as Array<Record<string, unknown>>) : [];
      return {
        hash,
        status: status === 1n ? 1 : 0,
        blockNumber: quantity(raw.blockNumber, 'blockNumber'),
        blockHash: blockHash.toLowerCase() as Hex,
        gasUsed: quantity(raw.gasUsed, 'gasUsed'),
        effectiveGasPrice: raw.effectiveGasPrice === undefined ? 0n : quantity(raw.effectiveGasPrice, 'effectiveGasPrice'),
        logs: logs.map((l) => ({ address: String(l.address).toLowerCase() as Hex, topics: (l.topics as Hex[]).map((t) => t.toLowerCase() as Hex), data: String(l.data) as Hex })),
        raw,
      };
    } catch (error) {
      throw new ChainReadError(this.chain, 'malformed', `receipt of ${hash}: ${message(error)}`, { cause: error });
    }
  }

  /** Whether `receipt`'s block is currently the canonical block at its height. */
  async isCanonical(receipt: Pick<TransactionReceipt, 'blockNumber' | 'blockHash'>): Promise<boolean> {
    const canonical = await this.options.client.block(receipt.blockNumber);
    return canonical.hash === receipt.blockHash;
  }

  /** Whether any endpoint's node knows `hash` (mempool or chain). */
  async known(hash: Hex): Promise<boolean> {
    return (await this.options.client.request<unknown>('eth_getTransactionByHash', [hash])) !== null;
  }

  /** The latest block's header fields as the RPC returned them (transaction lists dropped). */
  async rawBlock(at: bigint | 'latest'): Promise<Record<string, unknown>> {
    const raw = await this.options.client.request<Record<string, unknown> | null>('eth_getBlockByNumber', [typeof at === 'bigint' ? toQuantity(at) : at, false]);
    if (!raw) throw new ChainReadError(this.chain, 'malformed', `no block ${String(at)}`);
    const { transactions: _t, uncles: _u, withdrawals: _w, ...header } = raw;
    return header;
  }

  /** `timestamp` of the latest block: the earliest `block.timestamp` any future transaction can see. */
  async chainTime(): Promise<bigint> {
    return this.num((await this.rawBlock('latest')).timestamp, 'timestamp');
  }

  private num(value: unknown, what: string): bigint {
    try {
      return quantity(value, what);
    } catch (error) {
      throw new ChainReadError(this.chain, 'malformed', message(error), { cause: error });
    }
  }
}
