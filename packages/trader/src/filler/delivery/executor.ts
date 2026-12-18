/**
 * `Executor` — delivery on an EVM destination (fillers.md §4.6, T-25…T-30;
 * filler-node N-9, N-15, N-34).
 *
 * ```
 * receipted ──► pending ──► sent ──► included ──► confirmed   (ticket → filled, `filled` event)
 *                  │          │  ▲        │
 *                  │          │  └─reorg──┘ (resent while the ticket is live)
 *                  └──────────┴──► failed (reverted; nonce spent elsewhere; cancelled or proved unfilled after validUntil)
 * ```
 *
 * - **No fill without a receipt** (T-22): `deliver` starts only from a ticket
 *   the desk reports receipted, re-checks that the issued ticket names this
 *   filler, this delivery key and this payee (S13), and sends `amount ≥
 *   minReceived` from the delivery key the ticket names (T-25).
 * - **sendGuard** (T-29): nothing is broadcast when less than `sendGuardSec`
 *   remains to `validUntil`, by the process clock. A replacement (replace-by-fee)
 *   of a stuck fill goes out only while `validUntil` has not passed. Once the
 *   chain's own time is past `validUntil`, the fill can never succeed: its
 *   nonce is freed with a zero-value transfer to self instead.
 * - **Reorgs** (T-30): a fill counts as done only `fillConfirmations` deep. An
 *   inclusion that disappears is resent while the ticket is live; the header
 *   and receipt of the last inclusion seen are kept as evidence either way.
 * - **One writer per nonce** (N-9, N-34): transactions go out only on nonces
 *   this replica leases from the store, recorded before they are broadcast.
 *   Expired leases of a dead replica are claimed and driven from the chain.
 * - **Restart** (N-15): the store (the fill record and the nonce journal) and
 *   `filled(orderHash)` decide whether anything is sent again; a fill already
 *   recorded is driven, never sent a second time.
 *
 * A Canton-form ticket (a Canton destination) is delivered by the party
 * through `delivery.fill` instead (`canton.ts`, CAN-1867).
 *
 * Allowance: the router is approved for the output asset up to the configured
 * limit (never unlimited by default), when it no longer covers a fill or,
 * with a limit configured, when it has fallen below half of it.
 */
import {
  IBURN_MINT_ERC20_ABI,
  type DecString,
  type Hex,
  type OrderJson,
  type TicketIssuedEvm,
} from '@cancore/contracts';
import { encodeFunctionCall, entryOf, type AbiEntry } from '../chain/abi';
import { recoverRecordedSettle } from '../settlement/send-settle';
import { ChainReadError, toQuantity } from '../chain/client';
import { erc20Allowance } from '../chain/erc20';
import { fillDepth, type ChainReaders, type FillerChains } from '../chain';
import type { EvmChainId } from '../chains';
import type { EventSink, FillerEvent, FillerStage } from '../events';
import type { Cancel, Clock, Logger } from '../runtime';
import type { CantonOperations } from '../canton/operations';
import type { FillSigner } from '../signer';
import type { FillRecord, FillerStore, InFlightTransaction, NonceLease, TicketRecord } from '../store';
import { chainsOf, fillTicketOf, identityFor, orderOf, ticketMismatch } from '../tickets/terms';
import { CantonDelivery, isSignedClaim } from './canton';
import { FILL, FILLED_TOPIC, fillRecordOf, provedUnfilledAfter, receivedOf } from './fillOutcome';
import { GasReporter, lateReceipt } from './gas';
import { FeeCeilingError, inclusionDepth, LeaseLostError, ReplacementCapError, TransactionDriver, TRANSFER_GAS, type TransactionCall, type TransactionReceipt } from './transactions';
import { finalApproveFailure, reasonOf, retryableEstimateFailure, revertName } from './reverts';
import type { FillRefusal } from './refusal';
import { awaitValidFrom } from './validFrom';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** What to send for an attempt: at least `order.minReceived`. Default: the `amountOut` of the offer. */
export type FillAmountHook = (input: FillAmountInput) => bigint | DecString | Promise<bigint | DecString>;

export interface FillAmountInput {
  orderHash: Hex;
  attempt: number;
  chain: EvmChainId;
  order: OrderJson;
  /** What the filler committed to (`ticket.offer.amountOut`). */
  amountOut: bigint;
}

/** Delivery tuning (`FillerConfig.delivery`). The defaults suit production; tests shorten the timings. */
export interface DeliveryOptions {
  /** How often an in-flight transaction is checked. Default 2 s. */
  pollIntervalMs?: number;
  /** A transaction still pending after this long is replaced with higher fees. Default 30 s. */
  replaceAfterMs?: number;
  /** Raise of both fees per replacement, percent; at least 10. Default 15. */
  feeBumpPercent?: number;
  /** Margin over `eth_estimateGas`, percent. Default 20. */
  gasLimitMarginPercent?: number;
  /** Lease of a nonce (filler-node `ops.nonceLeaseTtlSec`): longer than the longest send. Default 60 s. */
  nonceLeaseTtlMs?: number;
  /**
   * Allowance limit per destination chain and output token (lowercase address)
   * the router is approved for. A token without a limit is approved for
   * exactly the fill that needs it; nothing is ever approved unlimited by default.
   */
  approvals?: { readonly [chain: EvmChainId]: { readonly [token: Hex]: bigint } };
  /** Over-send for a fee-on-transfer output (the router measures what the recipient got, T-26). */
  fillAmount?: FillAmountHook;
}

export const DEFAULT_DELIVERY = {
  pollIntervalMs: 2_000,
  replaceAfterMs: 30_000,
  feeBumpPercent: 15,
  gasLimitMarginPercent: 20,
  nonceLeaseTtlMs: 60_000,
} as const;

export type { FillRefusal } from './refusal';

export interface DeliveryResult {
  /** `sent`: broadcast now; `tracking`: already under way (here or on another replica); `waiting`: retried later; `refused`: never sent. */
  status: 'sent' | 'tracking' | 'waiting' | 'refused';
  reason?: FillRefusal;
  detail?: string;
  txHash?: Hex;
}

export interface ExecutorOptions {
  store: FillerStore;
  chains: FillerChains;
  fillSigners: { readonly [chain: EvmChainId]: FillSigner };
  fillerId: string;
  cantonParty?: string;
  /** The ticket of an attempt the filler is bound to deliver; undefined otherwise (`TicketDesk.receipted`). */
  receipted: (orderHash: Hex, attempt: number) => Promise<TicketRecord | undefined>;
  /** This replica, the owner of its nonce leases. */
  instanceId: string;
  clock: Clock;
  logger: Logger;
  events: EventSink;
  delivery?: DeliveryOptions;
  /** Called once a fill is confirmed (settlement pulls its attestations at once). */
  onFilled?: (orderHash: Hex, attempt: number) => void;
  /**
   * A pending `settle` this close to `refundAfter`, ms, is replaced at
   * `maxFeePerGasWei` at once (R-14; `settlement.alertBeforeRefundMs`).
   * Default 1 h.
   */
  settleUrgencyMs?: number;
  /** Delivery of a Canton-form ticket (CAN-1867): the party's operations and `canton.destination.sendGuardSec`. */
  canton?: { operations: Pick<CantonOperations, 'fill'>; sendGuardSec: number };
}

/** Default of `ExecutorOptions.settleUrgencyMs`: the settlement's refund alert margin. */
export const DEFAULT_SETTLE_URGENCY_MS = 3_600_000;

/** A `settle` of this replica's, `fillConfirmations` deep: success or revert (`receipt.status`). */
export type SettleIncludedListener = (chain: EvmChainId, tx: InFlightTransaction, receipt: TransactionReceipt) => Promise<void>;

/** A `settle` whose nonce was spent by a transaction this replica did not record: it will never be mined. */
export type SettleLostListener = (chain: EvmChainId, tx: InFlightTransaction) => Promise<void>;

// ---------------------------------------------------------------------------

const ERC20_ABI = IBURN_MINT_ERC20_ABI as unknown as readonly AbiEntry[];
const APPROVE = entryOf(ERC20_ABI, 'function', 'approve');
const ZERO_HASH: Hex = `0x${'00'.repeat(32)}`;
/** Ticks in a row a nonce may look spent without a receipt of ours before it is given up (receipts lag the nonce). */
const SPENT_TICKS = 3;
/** How far back a `Filled` log of an executed fill is looked for, blocks. */
const FILLED_LOOKBACK = 5_000n;

/** The address of an EVM `bytes32` asset (left-padded), or undefined. */
const tokenOf = (asset: string): Hex | undefined => (/^0x0{24}[0-9a-fA-F]{40}$/.test(asset) ? (`0x${asset.slice(26).toLowerCase()}` as Hex) : undefined);

/** One in-flight nonce this replica drives. */
interface Tracker {
  lease: NonceLease;
  driver: TransactionDriver;
  /** Block hash of the inclusion seen last tick; a later tick without it is a reorg. */
  includedIn?: Hex;
  /** Ticks the nonce looked spent with no receipt of ours. */
  spentTicks: number;
  /** `validUntil` (unix s) of the fill on this nonce, once read. */
  validUntil?: bigint;
  /** The fill on this nonce is closed (`failed` or `confirmed`): no more expiry proof to look for. */
  fillClosed?: true;
  /** The last transaction a replacement was refused for, and whether that refusal was already at urgent pricing. */
  capped?: { hash: Hex; urgent: boolean };
  cancel?: Cancel;
}

export class Executor {
  private readonly delivery: Required<Omit<DeliveryOptions, 'approvals' | 'fillAmount'>> & Pick<DeliveryOptions, 'approvals' | 'fillAmount'>;
  private readonly drivers = new Map<EvmChainId, TransactionDriver>();
  private readonly trackers = new Map<string, Tracker>();
  private readonly busy = new Map<string, Promise<DeliveryResult>>();
  private readonly approving = new Map<string, Promise<void>>();
  private sweep: Cancel | undefined;
  private settleListener: SettleIncludedListener | undefined;
  private settleLostListener: SettleLostListener | undefined;
  private started = false;
  private stopped = false;
  /** Resolves the allowance waits under way, so a stop() ends them at once: a stoppable clock drops their timers. */
  private readonly wakers = new Set<() => void>();
  private readonly canton: CantonDelivery | undefined;
  private readonly gas: GasReporter;

  constructor(private readonly options: ExecutorOptions) {
    this.gas = new GasReporter({ events: options.events, alert: (event) => this.emit(event), logger: options.logger, clock: options.clock });
    const d = options.delivery ?? {};
    this.delivery = {
      pollIntervalMs: d.pollIntervalMs ?? DEFAULT_DELIVERY.pollIntervalMs,
      replaceAfterMs: d.replaceAfterMs ?? DEFAULT_DELIVERY.replaceAfterMs,
      feeBumpPercent: d.feeBumpPercent ?? DEFAULT_DELIVERY.feeBumpPercent,
      gasLimitMarginPercent: d.gasLimitMarginPercent ?? DEFAULT_DELIVERY.gasLimitMarginPercent,
      nonceLeaseTtlMs: d.nonceLeaseTtlMs ?? DEFAULT_DELIVERY.nonceLeaseTtlMs,
      ...(d.approvals ? { approvals: d.approvals } : {}),
      ...(d.fillAmount ? { fillAmount: d.fillAmount } : {}),
    };
    this.canton = options.canton
      ? new CantonDelivery({
          store: options.store,
          operations: options.canton.operations,
          sendGuardSec: options.canton.sendGuardSec,
          fillerId: options.fillerId,
          fillSigners: options.fillSigners,
          ...(options.cantonParty ? { cantonParty: options.cantonParty } : {}),
          instanceId: options.instanceId,
          leaseMs: this.delivery.nonceLeaseTtlMs,
          retryMs: this.delivery.pollIntervalMs,
          clock: options.clock,
          logger: options.logger,
          events: options.events,
          ...(options.onFilled ? { onFilled: options.onFilled } : {}),
        })
      : undefined;
  }

  /** The transaction driver of `chain`'s delivery key; undefined without a fill key and a router for it. */
  driver(chain: EvmChainId): TransactionDriver | undefined {
    let driver = this.drivers.get(chain);
    const signer = this.options.fillSigners[chain];
    const readers = this.options.chains.get(chain);
    if (!driver && signer && readers) {
      driver = new TransactionDriver({
        chain, client: readers.client, signer,
        store: this.options.store,
        owner: this.options.instanceId,
        leaseTtlMs: this.delivery.nonceLeaseTtlMs,
        fees: {
          feeBumpPercent: this.delivery.feeBumpPercent,
          gasLimitMarginPercent: this.delivery.gasLimitMarginPercent,
          ...(readers.config.maxFeePerGasWei !== undefined ? { maxFeePerGasWei: readers.config.maxFeePerGasWei } : {}),
        },
        logger: this.options.logger,
        halted: () => this.stopped,
        onSuspectNonce: ({ pending, latest, used, ...rest }) => this.stage('nonce.suspect', undefined, undefined, { ...rest, pending: pending.toString(), latest: latest.toString(), used: used.toString() }),
      });
      this.drivers.set(chain, driver);
    }
    return driver;
  }

  /** Where a tracked `settle` goes once it is deep enough (the settlement). */
  onSettleIncluded(listener: SettleIncludedListener): void {
    this.settleListener = listener;
  }

  /** Where a tracked `settle` goes when its nonce was spent by another transaction (the settlement retries). */
  onSettleLost(listener: SettleLostListener): void {
    this.settleLostListener = listener;
  }

  // -- lifecycle ----------------------------------------------------------------

  /**
   * Resumes from the store, then every lease TTL claims the expired nonce leases
   * of dead replicas and tops up the configured allowances: V-E5 checks the
   * allowance at `ticket.issued`, before a delivery could approve it.
   */
  async start(): Promise<void> {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    this.canton?.start();
    // A sweep still running from before a stop() + start() does not loop again: only the current timer does.
    const sweep = () => {
      const timer: Cancel = this.options.clock.schedule(this.delivery.nonceLeaseTtlMs, () => void this.claim().then(() => (this.sweep === timer ? this.topUpConfigured() : undefined)).finally(() => this.stopped || this.sweep !== timer || sweep()));
      this.sweep = timer;
    };
    sweep();
    await this.resume();
  }

  /** Stops every timer. In-flight work stays in the store for this or another replica. */
  stop(): void {
    this.stopped = true;
    this.canton?.stop();
    this.sweep?.();
    for (const wake of this.wakers) wake();
    for (const tracker of this.trackers.values()) tracker.cancel?.();
    this.trackers.clear();
  }

  /**
   * After a restart (N-15): drives every nonce this replica holds or can claim,
   * tops up the configured allowances, and starts the delivery of every
   * receipted attempt with no fill under way.
   */
  async resume(): Promise<void> {
    await this.claim();
    void this.topUpConfigured();
    for (const orderHash of await this.options.store.listOpenOrders()) {
      const work = await this.options.store.withOrder(orderHash, async (tx) => {
        const attempts: number[] = [];
        for (const ticket of await tx.listTickets()) {
          const fill = await tx.getFill(ticket.attempt);
          const bound = ticket.state === 'receipted' && ticket.sentAtMs !== undefined && !ticket.unsent;
          // A signed claim may have committed whatever its ticket became since: resumed to be closed, never left pending.
          if (isSignedClaim(fill) || (bound && (!fill || fill.state === 'pending'))) attempts.push(ticket.attempt);
        }
        return attempts;
      });
      for (const attempt of work) void this.deliver(orderHash, attempt);
    }
  }

  /**
   * The sweep, every lease TTL: claims expired leases (N-34), drives every open
   * nonce this replica holds, and fills the gaps — a held nonce with nothing
   * recorded below one that carries a transaction gets a zero-value transfer to
   * self, so the transactions above it can be mined.
   */
  private async claim(): Promise<void> {
    for (const chain of Object.keys(this.options.fillSigners) as EvmChainId[]) {
      if (this.stopped) return;
      const driver = this.driver(chain);
      if (!driver) continue;
      try {
        await this.claimChain(driver);
        await this.fillGaps(driver);
      } catch (error) {
        this.options.logger.warn('delivery: nonce sweep failed', { chain, error: reasonOf(error) });
      }
    }
  }

  private async claimChainUnlessStopped(driver: TransactionDriver): Promise<void> {
    if (!this.stopped) await this.claimChain(driver);
    if (this.stopped) throw new Error('delivery: stopped, nothing is sent');
  }

  /** Claims the expired leases of `driver`'s key and drives every open nonce this replica holds with a transaction on it. */
  private async claimChain(driver: TransactionDriver): Promise<void> {
    const { store, instanceId, logger } = this.options;
    const claimed = await store.nonces.claimExpired({ chain: driver.chain, address: driver.address, owner: instanceId, ttlMs: this.delivery.nonceLeaseTtlMs });
    if (claimed.length > 0) logger.warn('delivery: took over expired nonce leases', { chain: driver.chain, nonces: claimed.map((r) => r.nonce.toString()).join(',') });
    const now = await store.now();
    for (const record of await store.nonces.listOpen(driver.chain, driver.address)) {
      if (record.owner === instanceId && record.expiresAtMs > now && record.transactions.length > 0) this.track(driver, record);
    }
  }

  /** Sends a zero-value transfer to self on every held empty nonce that lies below a nonce with a transaction. */
  private async fillGaps(driver: TransactionDriver): Promise<void> {
    const { store, instanceId, logger, clock } = this.options;
    const open = await store.nonces.listOpen(driver.chain, driver.address);
    const highest = open.filter((r) => r.transactions.length > 0).reduce<bigint>((max, r) => (r.nonce > max ? r.nonce : max), -1n);
    const now = await store.now();
    for (const record of open) {
      if (this.stopped) return;
      if (record.nonce >= highest || record.transactions.length > 0 || record.owner !== instanceId || record.expiresAtMs <= now) continue;
      try {
        const gap = await driver.withEmptyNonce(record, async (lease) => ({ lease, tx: await driver.sendKeepingRecord(lease, { to: driver.address, data: '0x', value: 0n }, TRANSFER_GAS, await driver.marketFees(), { kind: 'cancel' }, clock.now()) }));
        if (!gap) continue;
        logger.warn('delivery: filled a nonce gap with a transfer to self', { chain: driver.chain, nonce: record.nonce.toString(), txHash: gap.tx.hash });
        this.track(driver, gap.lease);
      } catch (error) {
        logger.warn('delivery: a nonce gap could not be filled yet', { chain: driver.chain, nonce: record.nonce.toString(), error: reasonOf(error) });
      }
    }
  }

  /**
   * A nonce to send on: expired leases are claimed first, so an abandoned empty
   * nonce — a send that failed after its nonce was taken — is reused, never
   * skipped (the lowest held empty nonce wins). `use` runs in a turn of
   * `TransactionDriver.withNonce`.
   */
  async acquire<T>(driver: TransactionDriver, use: (lease: NonceLease) => Promise<T>): Promise<T> {
    await this.claimChainUnlessStopped(driver);
    return driver.withNonce(use);
  }

  /** Recovers an unlinked settle before a new nonce can be allocated, fenced by the current nonce lease. */
  async recoverSettlement(driver: TransactionDriver, orderHash: Hex, attempt: number, call: TransactionCall): Promise<{ lease: NonceLease; tx: InFlightTransaction } | undefined> {
    await this.claimChainUnlessStopped(driver);
    for (const record of await this.options.store.nonces.listOpen(driver.chain, driver.address)) {
      if (!record.transactions.some((tx) => tx.kind === 'settle' && tx.orderHash === orderHash && tx.attempt === attempt)) continue;
      return driver.withNonceWork(record, () => recoverRecordedSettle(this.options, driver, record, orderHash, attempt, call));
    }
    return undefined;
  }

  // -- delivery -------------------------------------------------------------------

  /**
   * Delivers a receipted attempt: one worker per attempt in this process;
   * a fill already under way is driven, never sent again.
   */
  deliver(orderHash: Hex, attempt: number): Promise<DeliveryResult> {
    const k = `${orderHash.toLowerCase()}:${attempt}`;
    const running = this.stopped ? Promise.resolve<DeliveryResult>({ status: 'waiting', detail: 'delivery stopped' }) : this.busy.get(k);
    if (running) return running;
    const work = this.run(orderHash.toLowerCase() as Hex, attempt)
      .catch((error: unknown): DeliveryResult => {
        this.options.logger.error('delivery: failed', { orderHash, attempt, error: reasonOf(error) });
        return { status: 'waiting', detail: reasonOf(error) };
      })
      .finally(() => this.busy.delete(k));
    this.busy.set(k, work);
    return work;
  }

  private async run(orderHash: Hex, attempt: number): Promise<DeliveryResult> {
    const { store, clock, instanceId } = this.options;
    const ticket = await this.options.receipted(orderHash, attempt);
    if (!ticket) return (await this.canton?.closeSigned(orderHash, attempt, () => void this.deliver(orderHash, attempt))) ?? this.refuse(orderHash, attempt, 'no-receipt', 'no ticket.receipt went out for this attempt');
    if (ticket.issued?.form === 'canton') {
      if (!this.canton) return this.refuse(orderHash, attempt, 'not-deliverable', 'a Canton-form ticket, and no Canton party configured');
      return this.canton.deliver(ticket, () => void this.deliver(orderHash, attempt));
    }
    const issued = ticket.issued as TicketIssuedEvm | undefined;
    const offer = ticket.offer;
    const chain = offer ? chainsOf(offer.order)?.destination : undefined;
    const driver = chain ? this.driver(chain) : undefined;
    const readers = chain ? this.options.chains.get(chain) : undefined;
    if (!offer || issued?.form !== 'evm' || !chain || !driver || !readers) return this.refuse(orderHash, attempt, 'not-deliverable', 'not an EVM ticket this filler holds a fill key and a router for');

    const identity = identityFor(offer.order, this.options);
    const mismatch = identity ? ticketMismatch(issued.ticket, { orderHash, attempt, validFrom: offer.validFrom, validUntil: offer.validUntil }, identity) : 'identity';
    if (mismatch || identity?.deliveryKey !== driver.address) return this.refuse(orderHash, attempt, 'ticket-mismatch', `the issued ticket differs in ${mismatch ?? 'deliveryKey'}`);

    // A fill already recorded is driven from its nonce, never sent again (N-15).
    const existing = await store.withOrder(orderHash, (tx) => tx.getFill(attempt));
    if (existing && existing.state !== 'pending') return { status: 'tracking', ...(existing.txRef ? { txHash: existing.txRef as Hex } : {}) };
    if (existing && existing.owner !== instanceId && (existing.leaseUntilMs ?? 0) > (await store.now())) return { status: 'tracking', detail: 'another replica is sending it' };

    const validUntilMs = Number(issued.ticket.validUntil) * 1000;
    const guard = () => clock.now() + readers.config.sendGuardSec * 1000 > validUntilMs;
    if (guard()) return this.refuse(orderHash, attempt, 'send-guard', `less than sendGuard (${readers.config.sendGuardSec} s) left to validUntil`);
    const notYetValid = await awaitValidFrom({
      clock,
      driver,
      validFrom: issued.ticket.validFrom,
      pollMs: this.delivery.pollIntervalMs,
      wake: () => {
        if (!this.stopped) void this.deliver(orderHash, attempt);
      },
      onChainLag: (detail) => this.options.logger.warn('delivery: not sent yet, the latest block is short of validFrom', { orderHash, attempt, detail }),
    });
    if (notYetValid) return notYetValid;

    const minReceived = BigInt(offer.order.minReceived);
    const amount = await this.amountFor({ orderHash, attempt, chain, order: offer.order, amountOut: BigInt(offer.amountOut) });
    if (amount < minReceived) return this.refuse(orderHash, attempt, 'below-min-received', `${amount} < minReceived ${minReceived}`);
    const token = tokenOf(String(offer.order.outputAsset));
    if (!token) return this.refuse(orderHash, attempt, 'not-deliverable', 'the output asset is not an EVM token');

    // A fill recorded on a nonce but not yet in the fill record (a crash, a store error) is driven, not sent again.
    const recorded = await driver.recordOf({ kind: 'fill', orderHash, attempt });
    if (recorded?.owner === instanceId) this.track(driver, recorded);
    if (recorded) return { status: 'tracking', txHash: recorded.transactions.at(-1)!.hash };

    try {
      if (await readers.router.filled(orderHash)) return this.refuse(orderHash, attempt, 'already-filled', 'the destination router has a fill for this order');
    } catch (error) {
      return this.retry(driver, orderHash, attempt, validUntilMs, readers, `filled(orderHash) unreadable: ${reasonOf(error)}`);
    }

    // Claim the attempt: one sender across replicas while the claim lasts.
    const claimed = await store.withOrder(orderHash, async (tx) => {
      const fill = await tx.getFill(attempt);
      const now = await store.now();
      if (fill && !(fill.state === 'pending' && (fill.owner === instanceId || (fill.leaseUntilMs ?? 0) <= now))) return false;
      await tx.putFill({ orderHash, attempt, chain, txRef: '', amount: amount.toString(), state: 'pending', owner: instanceId, leaseUntilMs: now + this.delivery.nonceLeaseTtlMs, updatedAtMs: now });
      return true;
    });
    if (!claimed) return { status: 'tracking' };

    const allowance = await this.ensureAllowance(driver, readers, token, amount, guard, () => this.holdClaim(orderHash, attempt));
    if (allowance === 'lost') return { status: 'tracking', detail: 'another replica took the attempt over' };
    if (allowance !== true) return allowance === 'retry' ? this.retry(driver, orderHash, attempt, validUntilMs, readers, 'allowance not ready') : this.refuse(orderHash, attempt, 'allowance', allowance, true);

    const call: TransactionCall = {
      to: readers.router.address,
      data: encodeFunctionCall(FILL, [orderOf(offer.order), amount, fillTicketOf(issued.ticket), issued.ticketSig]),
      value: 0n,
    };
    let gasLimit: bigint;
    try {
      gasLimit = await driver.estimateGas(call);
    } catch (error) {
      if (retryableEstimateFailure(error)) return this.retry(driver, orderHash, attempt, validUntilMs, readers, `eth_estimateGas: ${revertName(error)}`);
      const name = revertName(error);
      return this.refuse(orderHash, attempt, name.startsWith('AlreadyFilled') ? 'already-filled' : 'reverted', name, true);
    }
    if (guard()) return this.refuse(orderHash, attempt, 'send-guard', `less than sendGuard (${readers.config.sendGuardSec} s) left to validUntil`, true);

    let lease: NonceLease;
    let tx: InFlightTransaction;
    try {
      if (!(await this.holdClaim(orderHash, attempt))) return { status: 'tracking', detail: 'another replica took the attempt over' };
      ({ lease, tx } = await this.acquire(driver, async (taken) => ({ lease: taken, tx: await this.sendRecorded(driver, taken, call, gasLimit, await driver.marketFees(), orderHash, attempt) })));
    } catch (error) {
      if (error instanceof FeeCeilingError) return this.refuse(orderHash, attempt, 'fee-ceiling', error.message, true);
      // Nothing was recorded on a nonce, or what is on it is another operation's (the lease was taken over): the attempt is tried again (a held empty nonce is reused).
      return this.retry(driver, orderHash, attempt, validUntilMs, readers, reasonOf(error));
    }
    this.stage('fill.sent', orderHash, attempt, {
      chain, txHash: tx.hash, nonce: lease.nonce.toString(),
      gasLimit: gasLimit.toString(),
      maxFeePerGas: tx.maxFeePerGas.toString(), maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(),
    });
    this.options.logger.info('delivery: fill sent', { orderHash, attempt, chain, txHash: tx.hash, nonce: lease.nonce.toString() });
    this.track(driver, lease);
    return { status: 'sent', txHash: tx.hash };
  }

  /**
   * Records the fill on its nonce, marks the attempt `sent`, then broadcasts.
   * A broadcast the node refuses leaves the transaction recorded: the tracker
   * rebroadcasts or replaces it.
   */
  private async sendRecorded(driver: TransactionDriver, lease: NonceLease, call: TransactionCall, gasLimit: bigint, fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, orderHash: Hex, attempt: number): Promise<InFlightTransaction> {
    const { store, clock } = this.options;
    const sentAtMs = clock.now();
    const sending = driver.send(lease, call, gasLimit, fees, { kind: 'fill', orderHash, attempt }, sentAtMs);
    // The record on the nonce is written before the broadcast; the fill record follows it, whatever the broadcast answered.
    let tx: InFlightTransaction | undefined;
    let broadcastError: unknown;
    try {
      tx = await sending;
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      broadcastError = error;
      tx = await driver.recordedSend(lease, call, { kind: 'fill', orderHash, attempt });
      if (!tx) throw error;
    }
    const sent = tx;
    await store.withOrder(orderHash, async (otx) => {
      const fill = await otx.getFill(attempt);
      const { owner: _o, leaseUntilMs: _l, ...rest } = fill ?? ({} as FillRecord);
      await otx.putFill({ ...rest, orderHash, attempt, chain: driver.chain, amount: fill?.amount ?? '0', txRef: sent.hash, nonce: lease.nonce.toString(), sentAtMs, state: 'sent', updatedAtMs: await store.now() });
    });
    if (broadcastError) this.options.logger.warn('delivery: broadcast refused, the tracker retries it', { orderHash, attempt, txHash: sent.hash, error: reasonOf(broadcastError) });
    return sent;
  }

  /**
   * Extends this replica's claim on a `pending` attempt; false when the claim
   * is no longer this replica's (another one took it over after it expired).
   */
  private async holdClaim(orderHash: Hex, attempt: number): Promise<boolean> {
    const { store, instanceId } = this.options;
    return store.withOrder(orderHash, async (tx) => {
      const fill = await tx.getFill(attempt);
      if (fill?.state !== 'pending' || fill.owner !== instanceId) return false;
      const now = await store.now();
      await tx.putFill({ ...fill, leaseUntilMs: now + this.delivery.nonceLeaseTtlMs, updatedAtMs: now });
      return true;
    });
  }

  /** The amount to send: the hook's, or the offer's `amountOut`. */
  private async amountFor(input: Parameters<FillAmountHook>[0]): Promise<bigint> {
    const hook = this.delivery.fillAmount;
    if (!hook) return input.amountOut;
    const value = await hook(input);
    return typeof value === 'bigint' ? value : BigInt(value);
  }

  // -- allowance --------------------------------------------------------------------

  /**
   * Waits until the router may move `amount` of `token` from the delivery key,
   * approving it when it cannot. `true` when it may; `'retry'` on a failure
   * that may pass or once stopped; `'lost'` when `hold` reports the attempt's claim gone; else
   * why it never will (a reverted approve, the fee ceiling, the guard). The claim is renewed on every round.
   */
  private async ensureAllowance(driver: TransactionDriver, readers: ChainReaders, token: Hex, amount: bigint, guard: () => boolean, hold: () => Promise<boolean>): Promise<true | 'retry' | 'lost' | string> {
    for (;;) {
      if (this.stopped) return 'retry';
      if (!(await hold())) return 'lost';
      if (this.stopped) return 'retry';
      const allowance = await erc20Allowance(readers.client, token, driver.address, readers.router.address).catch(() => undefined);
      // A stop during the claim renewal or the read: nothing is decided or sent for the stopped replica.
      if (allowance === undefined || this.stopped) return 'retry';
      if (allowance >= amount) return true;
      if (guard()) return `allowance ${allowance} < ${amount} and no time left to approve`;
      try {
        await this.approve(driver, readers, token, amount, allowance);
      } catch (error) {
        return this.stopped ? 'retry' : (finalApproveFailure(error) ?? 'retry');
      }
      await new Promise<void>((resolve) => {
        if (this.stopped) return resolve();
        const wake = () => (this.wakers.delete(wake), cancel(), resolve());
        this.wakers.add(wake);
        const cancel = this.options.clock.schedule(this.delivery.pollIntervalMs, wake);
      });
    }
  }

  /**
   * Tops up every configured allowance that has fallen below half of its
   * limit, one token at a time so two approvals never race for one empty
   * nonce of the key. Never rejects.
   */
  private async topUpConfigured(): Promise<void> {
    for (const [chain, tokens] of Object.entries(this.delivery.approvals ?? {}) as Array<[EvmChainId, Record<Hex, bigint>]>) {
      for (const token of Object.keys(tokens)) {
        if (this.stopped) return;
        await this.topUp(chain, token.toLowerCase() as Hex);
      }
    }
  }

  /** Tops up the configured allowance of `token` on `chain` when it has fallen below half of its limit. */
  private async topUp(chain: EvmChainId, token: Hex): Promise<void> {
    const driver = this.driver(chain);
    const readers = this.options.chains.get(chain);
    const limit = this.limitOf(chain, token);
    if (!driver || !readers || limit === undefined) return;
    try {
      const allowance = await erc20Allowance(readers.client, token, driver.address, readers.router.address);
      if (allowance * 2n < limit && !this.stopped) await this.approve(driver, readers, token, 0n, allowance);
    } catch (error) {
      this.options.logger.warn('delivery: allowance top-up failed', { chain, token, error: reasonOf(error) });
    }
  }

  private limitOf(chain: EvmChainId, token: Hex): bigint | undefined {
    const limits = this.delivery.approvals?.[chain];
    if (!limits) return undefined;
    const hit = Object.entries(limits).find(([t]) => t.toLowerCase() === token);
    return hit?.[1];
  }

  /**
   * Sends `approve(router, max(limit, needed))` — once per token at a time:
   * while an approve of this token is in flight on any nonce of the key, no
   * second one is sent. A token that refuses to change a non-zero allowance
   * (USDT) is first approved to zero.
   */
  private approve(driver: TransactionDriver, readers: ChainReaders, token: Hex, needed: bigint, current: bigint): Promise<void> {
    const k = `${driver.chain}:${token}`;
    const running = this.approving.get(k);
    if (running) return running;
    const work = (async () => {
      const open = await this.options.store.nonces.listOpen(driver.chain, driver.address);
      if (open.some((r) => r.transactions.some((t) => t.kind === 'approve' && t.to === token))) return;
      const limit = this.limitOf(driver.chain, token);
      const target = limit !== undefined && limit > needed ? limit : needed;
      const call = (value: bigint): TransactionCall => ({ to: token, data: encodeFunctionCall(APPROVE, [readers.router.address, value]), value: 0n });
      let gasLimit: bigint;
      try {
        gasLimit = await driver.estimateGas(call(target));
      } catch (error) {
        if (!(error instanceof ChainReadError) || error.reason !== 'reverted' || current === 0n) throw error;
        await this.sendApprove(driver, call(0n), await driver.estimateGas(call(0n)), token, 0n);
        return;
      }
      await this.sendApprove(driver, call(target), gasLimit, token, target);
    })().finally(() => this.approving.delete(k));
    this.approving.set(k, work);
    return work;
  }

  private async sendApprove(driver: TransactionDriver, call: TransactionCall, gasLimit: bigint, token: Hex, amount: bigint): Promise<void> {
    const { lease, tx } = await this.acquire(driver, async (taken) => ({ lease: taken, tx: await driver.sendKeepingRecord(taken, call, gasLimit, await driver.marketFees(), { kind: 'approve' }, this.options.clock.now()) }));
    this.stage('approve.sent', undefined, undefined, { chain: driver.chain, token, amount: amount.toString(), txHash: tx.hash, nonce: lease.nonce.toString() });
    this.track(driver, lease);
  }

  // -- tracking -----------------------------------------------------------------------

  /** Drives the nonce of `lease` until it is done: confirmed, reverted, cancelled — or the lease is lost. */
  watch(driver: TransactionDriver, lease: NonceLease): void {
    this.track(driver, lease);
  }

  private track(driver: TransactionDriver, lease: NonceLease): void {
    const k = `${driver.chain}:${lease.nonce}`;
    if (this.stopped || this.trackers.has(k)) return;
    const tracker: Tracker = { lease, driver, spentTicks: 0 };
    this.trackers.set(k, tracker);
    const next = () => {
      if (this.stopped || this.trackers.get(k) !== tracker) return;
      tracker.cancel = this.options.clock.schedule(this.delivery.pollIntervalMs, () => {
        void driver.withNonceWork(tracker.lease, async () => this.stopped || this.tick(tracker))
          .catch((error: unknown) => {
            this.options.logger.warn('delivery: tick failed, retrying', { chain: driver.chain, nonce: tracker.lease.nonce.toString(), error: reasonOf(error) });
            return false;
          })
          .then((done) => (done ? this.trackers.delete(k) : next()));
      });
    };
    next();
  }

  /** One look at a tracked nonce; resolves `true` when there is nothing more to do for it. */
  private async tick(t: Tracker): Promise<boolean> {
    const renewed = await t.driver.renew(t.lease);
    if (!renewed) {
      this.options.logger.warn('delivery: nonce lease lost, another replica drives it', { chain: t.driver.chain, nonce: t.lease.nonce.toString() });
      return true;
    }
    t.lease = renewed;
    const record = await t.driver.record(renewed);
    if (!record || record.transactions.length === 0) return true;
    const txs = record.transactions;
    for (const tx of [...txs].reverse()) {
      const receipt = await t.driver.receipt(tx.hash);
      if (!receipt) continue;
      if (!(await t.driver.isCanonical(receipt))) break; // a reorg is under way: look again next tick
      const depth = inclusionDepth(await t.driver.client.head(), receipt);
      return this.included(t, tx, receipt, depth, txs);
    }
    return this.pending(t, txs);
  }

  private requiredFillDepth(chain: EvmChainId): bigint | 'safe' | 'finalized' {
    const config = this.options.chains.get(chain)?.config;
    const depth = config ? fillDepth(config) : 1;
    return typeof depth === 'number' ? BigInt(depth) : depth;
  }

  /** Whether a canonical inclusion `depth` deep (`head − block + 1`) is as final as the chain's `fillConfirmations` asks. */
  private async deepEnough(t: Tracker, receipt: TransactionReceipt, depth: bigint): Promise<boolean> {
    const required = this.requiredFillDepth(t.driver.chain);
    if (typeof required === 'bigint') return depth >= required;
    return receipt.blockNumber <= (await t.driver.client.block(required)).number;
  }

  /** A transaction of the nonce is in a block, `depth` deep. */
  private async included(t: Tracker, tx: InFlightTransaction, receipt: TransactionReceipt, depth: bigint, txs: readonly InFlightTransaction[]): Promise<boolean> {
    const { store } = this.options;
    const chain = t.driver.chain;
    if (tx.kind !== 'fill' || !tx.orderHash || tx.attempt === undefined) {
      if (!(await this.deepEnough(t, receipt, depth))) return false;
      await this.gas.report(t, tx, receipt, txs);
      if (tx.kind === 'settle') await this.settleListener?.(chain, tx, receipt);
      else if (tx.kind === 'cancel') await this.cancelled(chain, tx, txs, receipt);
      else this.stage(tx.kind === 'approve' ? 'approve.confirmed' : 'tx.confirmed', tx.orderHash, tx.attempt, { chain, kind: tx.kind, txHash: tx.hash, status: receipt.status, gasUsed: receipt.gasUsed.toString() });
      await store.nonces.complete(t.lease, tx.hash);
      return true;
    }
    const orderHash = tx.orderHash;
    const attempt = tx.attempt;
    if (t.includedIn !== receipt.blockHash) {
      const header = await t.driver.rawBlock(receipt.blockNumber);
      // A node on another fork answers the same number with another block: that header would not prove this receipt.
      if (String(header.hash).toLowerCase() !== receipt.blockHash.toLowerCase()) throw new ChainReadError(chain, 'unavailable', `block ${receipt.blockNumber} is ${String(header.hash)}, the receipt names ${receipt.blockHash}`);
      const received = receivedOf(receipt, orderHash);
      await store.withOrder(orderHash, async (otx) => {
        // No fill record: the replica that sent it died between the nonce journal and the record (N-15).
        const fill = (await otx.getFill(attempt)) ?? fillRecordOf(chain, tx, await store.now());
        if (fill.state === 'confirmed' || fill.state === 'failed') return;
        await otx.putFill({
          ...fill,
          txRef: tx.hash,
          state: 'included',
          ...(received !== undefined ? { received: received.toString() } : {}),
          inclusion: { blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash, header, receipt: receipt.raw, seenAtMs: this.options.clock.now() },
          updatedAtMs: await store.now(),
        });
      });
      t.includedIn = receipt.blockHash; // only once the proof is stored: a failed read or write is retried next tick
      this.stage('fill.included', orderHash, attempt, { chain, txHash: tx.hash, block: receipt.blockNumber.toString(), status: receipt.status });
    }
    if (!(await this.deepEnough(t, receipt, depth))) return false;
    await this.gas.report(t, tx, receipt, txs);
    if (receipt.status === 0) {
      if (await this.fail(orderHash, attempt, `reverted in block ${receipt.blockNumber}`)) this.stage('fill.reverted', orderHash, attempt, { chain, txHash: tx.hash, block: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString() });
      await store.nonces.complete(t.lease, tx.hash);
      return true;
    }
    const confirmed = await store.withOrder(orderHash, async (otx) => {
      const fill = await otx.getFill(attempt);
      if (!fill || fill.state === 'confirmed') return undefined;
      const now = await store.now();
      await otx.putFill({ ...fill, txRef: tx.hash, state: 'confirmed', updatedAtMs: now });
      const ticket = await otx.getTicket(attempt);
      if (ticket?.state === 'receipted') await otx.putTicket({ ...ticket, state: 'filled', updatedAtMs: now });
      return fill;
    });
    if (confirmed) {
      const first = txs[0]!;
      this.emit({ type: 'filled', orderHash, attempt, txHash: tx.hash, amount: confirmed.amount });
      this.stage('fill.confirmed', orderHash, attempt, {
        chain,
        txHash: tx.hash,
        block: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(),
        effectiveGasPrice: receipt.effectiveGasPrice.toString(),
        replacements: txs.filter((x) => x.kind === 'fill').length - 1,
        latencyMs: (confirmed.inclusion?.seenAtMs ?? this.options.clock.now()) - first.sentAtMs,
      });
      this.options.logger.info('delivery: fill confirmed', { orderHash, attempt, chain, txHash: tx.hash });
      this.options.onFilled?.(orderHash, attempt);
    }
    await store.nonces.complete(t.lease, tx.hash);
    return true;
  }

  /** The cancel of an expired fill is in: the fill never happened. */
  private async cancelled(chain: EvmChainId, tx: InFlightTransaction, txs: readonly InFlightTransaction[], receipt: TransactionReceipt): Promise<void> {
    const fill = txs.find((x) => x.kind === 'fill' && x.orderHash);
    if (!fill?.orderHash || fill.attempt === undefined) return;
    if (await this.fail(fill.orderHash, fill.attempt, 'cancelled: validUntil passed before the fill was included')) this.stage('fill.cancelled', fill.orderHash, fill.attempt, { chain, txHash: tx.hash, block: receipt.blockNumber.toString() });
  }

  /** No transaction of the nonce is in a block: resend, replace or cancel. */
  private async pending(t: Tracker, txs: readonly InFlightTransaction[]): Promise<boolean> {
    const { clock, logger, store } = this.options;
    const driver = t.driver;
    const last = txs.at(-1)!;
    const fill = txs.find((x) => x.kind === 'fill' && x.orderHash && x.attempt !== undefined);

    if (t.includedIn) {
      t.includedIn = undefined;
      if (fill?.orderHash && fill.attempt !== undefined) {
        const { orderHash, attempt } = fill;
        await store.withOrder(orderHash, async (otx) => {
          const record = await otx.getFill(attempt);
          // The proof of the last inclusion stays: past validUntil it is what shows the fill happened (R-3).
          if (record?.state === 'included') await otx.putFill({ ...record, state: 'sent', updatedAtMs: await store.now() });
        });
        this.stage('fill.reorged', orderHash, attempt, { chain: driver.chain, txHash: last.hash });
        logger.warn('delivery: the fill was reorged out', { orderHash, attempt, chain: driver.chain });
      }
    }

    if ((await driver.transactionCount('latest')) > t.lease.nonce) {
      // Spent, with no receipt of ours: receipts may lag; past that, another transaction took the nonce.
      if (++t.spentTicks < SPENT_TICKS) return false;
      const late = await lateReceipt(driver, txs);
      if (late) return this.included(t, late.tx, late.receipt, late.depth, txs);
      // The count and the router are read in one block: a count from a fresh node beside a block from a lagging one would fail a fill that executed.
      const at = await driver.client.pin('latest');
      if ((await driver.transactionCount(at)) <= t.lease.nonce) {
        logger.warn('delivery: the nonce looks spent, not yet in the block read', { chain: driver.chain, nonce: t.lease.nonce.toString(), block: at.blockHash });
        return false;
      }
      if (fill?.orderHash && fill.attempt !== undefined) {
        // Only this delivery key can fill the order: filled(orderHash) means one of its fills executed, whatever an endpoint's receipts say.
        const executed = await this.executedFill(t, fill, txs, at);
        if (executed !== 'not-filled') return executed;
      }
      logger.error('delivery: the nonce was spent by a transaction this replica did not record', { chain: driver.chain, nonce: t.lease.nonce.toString() });
      if (fill?.orderHash && fill.attempt !== undefined) await this.fail(fill.orderHash, fill.attempt, 'its nonce was spent by another transaction');
      const settle = txs.find((x) => x.kind === 'settle' && x.orderHash);
      if (settle) await this.settleLostListener?.(driver.chain, settle);
      this.gas.unpriced(driver.chain, t.lease, txs);
      await store.nonces.complete(t.lease, ZERO_HASH);
      return true;
    }
    t.spentTicks = 0;

    const stale = clock.now() - last.sentAtMs >= this.delivery.replaceAfterMs;
    // Only once nothing newer can free the nonce: a cancel that keeps up with the fee closes the fill as `cancelled`.
    if (fill && !t.fillClosed && (t.capped?.hash === last.hash || (last.kind === 'cancel' && stale))) await this.failIfExpired(t, fill).catch((error: unknown) => logger.warn('delivery: expiry proof failed, the nonce is driven on', { chain: driver.chain, error: reasonOf(error) }));
    if (fill && last.kind !== 'cancel') {
      const validUntil = (t.validUntil ??= await this.validUntilOf(fill));
      if (validUntil !== undefined && (await driver.chainTime()) > validUntil) {
        if (await this.cancel(t, txs, fill)) return false;
      } else if (stale && validUntil !== undefined && clock.now() <= Number(validUntil) * 1000) {
        if (await this.replace(t, txs, fill)) return false;
      }
    } else if (stale) {
      if (await this.replace(t, txs, fill)) return false;
    }
    // Nothing replaced it (not stale yet, or capped): the same bytes stay, resent if the node lost them.
    if (!(await driver.known(last.hash))) {
      // Dropped from the mempool or reorged out: the same bytes again (T-30: resend while the ticket is live).
      await driver.broadcast(last);
      logger.info('delivery: rebroadcast', { chain: driver.chain, nonce: t.lease.nonce.toString(), kind: last.kind, txHash: last.hash });
    }
    return false;
  }

  /**
   * The nonce of a fill looks spent with no receipt of ours. When the router
   * holds a fill for the order, its `Filled` log names the transaction: that
   * receipt goes through the inclusion path; without a log or a receipt yet
   * the nonce stays tracked (an endpoint lagging, a reorg under way) — never
   * failed. `'not-filled'` when the router holds no fill in block `at`, where the spent count was read.
   */
  private async executedFill(t: Tracker, fill: InFlightTransaction, txs: readonly InFlightTransaction[], at: { blockHash: Hex }): Promise<boolean | 'not-filled'> {
    const readers = this.options.chains.get(t.driver.chain);
    if (!readers || !(await readers.router.filled(fill.orderHash!, at))) return 'not-filled';
    t.spentTicks = 0;
    const head = await t.driver.client.head();
    const logs = await t.driver.client.request<Array<{ transactionHash?: string }>>('eth_getLogs', [
      { address: readers.router.address, topics: [FILLED_TOPIC, fill.orderHash], fromBlock: toQuantity(head > FILLED_LOOKBACK ? head - FILLED_LOOKBACK : 0n), toBlock: 'latest' },
    ]);
    const hash = logs.find((l) => typeof l.transactionHash === 'string')?.transactionHash?.toLowerCase() as Hex | undefined;
    const receipt = hash ? await t.driver.receipt(hash) : undefined;
    if (!hash || !receipt) {
      this.options.logger.warn('delivery: the router holds the fill, its receipt is not visible yet', { orderHash: fill.orderHash, chain: t.driver.chain, txHash: hash });
      return false;
    }
    if (!(await t.driver.isCanonical(receipt))) {
      this.options.logger.warn('delivery: the fill receipt is not canonical yet', { orderHash: fill.orderHash, chain: t.driver.chain, txHash: hash, block: receipt.blockNumber.toString() });
      return false;
    }
    const ours = txs.find((x) => x.hash === hash) ?? { ...fill, hash };
    return this.included(t, ours, receipt, inclusionDepth(head, receipt), txs);
  }

  /** BUG-1710: past `validUntil` and proved unfilled (`provedUnfilledAfter`), the fill closes `failed`; its nonce stays tracked. */
  private async failIfExpired(t: Tracker, fill: InFlightTransaction): Promise<void> {
    const orderHash = fill.orderHash!;
    const attempt = fill.attempt!;
    const chain = t.driver.chain;
    const validUntil = (t.validUntil ??= await this.validUntilOf(fill));
    const readers = this.options.chains.get(chain);
    if (validUntil === undefined || !readers) return;
    const record = await this.options.store.withOrder(orderHash, (otx) => otx.getFill(attempt));
    if (record?.state !== 'confirmed' && record?.state !== 'failed') {
      const block = await provedUnfilledAfter(t.driver, readers.router, this.requiredFillDepth(chain), orderHash, validUntil);
      if (block === undefined) return;
      if (await this.fail(orderHash, attempt, `expired: validUntil ${validUntil} passed in block ${block} with the order unfilled`)) this.stage('fill.expired', orderHash, attempt, { chain, block: block.toString(), txHash: record?.txRef ?? fill.hash });
    }
    t.fillClosed = true;
  }

  /**
   * Replace-by-fee: the same call on the same nonce, both fees raised. False
   * when the price is capped (3× the first fee, or `maxFeePerGasWei`): the last
   * transaction stays. A capped nonce is not priced again, except a `settle`
   * that has since come close to `refundAfter`.
   */
  private async replace(t: Tracker, txs: readonly InFlightTransaction[], fill: InFlightTransaction | undefined): Promise<boolean> {
    const last = txs.at(-1)!;
    const urgent = last.kind === 'settle' && (await this.settleUrgent(t.driver.chain, last));
    if (t.capped?.hash === last.hash && (t.capped.urgent || !urgent)) return false;
    // The relative cap counts from the first transaction of the same kind on the nonce: a cancel
    // replaces a fill that may already sit at 3× its own first fee (review sdk#94).
    const first = last.kind === 'cancel' ? txs.find((x) => x.kind === 'cancel')! : txs[0]!;
    let fees;
    try {
      fees = await t.driver.replacementFees(last, { kind: last.kind, first, urgent });
    } catch (error) {
      if (!(error instanceof FeeCeilingError || error instanceof ReplacementCapError)) throw error;
      this.capped(t, last, error, urgent);
      return false;
    }
    const tx = await t.driver.send(t.lease, { to: last.to, data: last.data, value: last.value }, last.gasLimit, fees, { kind: last.kind, ...(last.orderHash ? { orderHash: last.orderHash } : {}), ...(last.attempt !== undefined ? { attempt: last.attempt } : {}) }, this.options.clock.now());
    if (tx.kind === 'fill' && tx.orderHash && tx.attempt !== undefined) await this.setTxRef(tx.orderHash, tx.attempt, tx.hash);
    this.stage(tx.kind === 'fill' ? 'fill.replaced' : 'tx.replaced', fill?.orderHash, fill?.attempt, {
      chain: t.driver.chain,
      kind: tx.kind,
      nonce: t.lease.nonce.toString(),
      from: last.hash,
      txHash: tx.hash,
      maxFeePerGas: fees.maxFeePerGas.toString(),
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
      ...(urgent ? { urgent: true } : {}),
    });
    return true;
  }

  /** A replacement was refused by a cap: reported once per transaction (and once more if a `settle` turned urgent). */
  private capped(t: Tracker, last: InFlightTransaction, error: FeeCeilingError | ReplacementCapError, urgent: boolean): void {
    if (t.capped?.hash === last.hash && t.capped.urgent === urgent) return;
    t.capped = { hash: last.hash, urgent };
    const reason = error instanceof ReplacementCapError ? 'relative-cap' : 'ceiling';
    this.options.logger.warn('delivery: replacement capped, the last transaction stays', { chain: t.driver.chain, nonce: t.lease.nonce.toString(), kind: last.kind, reason, error: error.message });
    this.stage('tx.capped', last.orderHash, last.attempt, {
      chain: t.driver.chain,
      kind: last.kind,
      nonce: t.lease.nonce.toString(),
      txHash: last.hash,
      maxFeePerGas: last.maxFeePerGas.toString(),
      reason,
      ...(urgent ? { urgent: true } : {}),
    });
  }

  /** Whether `refundAfter` of the order a `settle` pays is within `settleUrgencyMs` (R-14). */
  private async settleUrgent(chain: EvmChainId, settle: InFlightTransaction): Promise<boolean> {
    const readers = this.options.chains.get(chain);
    if (!settle.orderHash || !readers) return false;
    const { refundAfter } = await readers.router.intents(settle.orderHash);
    const urgency = BigInt(this.options.settleUrgencyMs ?? DEFAULT_SETTLE_URGENCY_MS);
    return BigInt(this.options.clock.now()) + urgency >= refundAfter * 1000n;
  }

  /** The fill can no longer succeed (the chain is past `validUntil`): free its nonce with a zero-value transfer to self. False when the cancel is capped. */
  private async cancel(t: Tracker, txs: readonly InFlightTransaction[], fill: InFlightTransaction): Promise<boolean> {
    const last = txs.at(-1)!;
    // The first cancel has no relative cap — its base would be the stuck fill's first fee, and the
    // nonce could never be freed (review sdk#94); only maxFeePerGasWei holds it. A fill capped at 3×
    // is cancelled all the same, so a cap recorded for the fill does not stop it.
    let fees;
    try {
      fees = await t.driver.replacementFees(last, { kind: 'cancel' });
    } catch (error) {
      if (!(error instanceof FeeCeilingError || error instanceof ReplacementCapError)) throw error;
      this.capped(t, last, error, false);
      this.options.logger.warn('delivery: cancel capped, the expired fill stays to revert', { chain: t.driver.chain, nonce: t.lease.nonce.toString() });
      return false;
    }
    const tx = await t.driver.send(t.lease, { to: t.driver.address, data: '0x', value: 0n }, TRANSFER_GAS, fees, { kind: 'cancel' }, this.options.clock.now());
    this.options.logger.warn('delivery: validUntil passed with the fill pending, cancelling it', { orderHash: fill.orderHash, attempt: fill.attempt, chain: t.driver.chain, txHash: tx.hash });
    return true;
  }

  private async setTxRef(orderHash: Hex, attempt: number, txHash: Hex): Promise<void> {
    await this.options.store.withOrder(orderHash, async (otx) => {
      const fill = await otx.getFill(attempt);
      if (fill && (fill.state === 'sent' || fill.state === 'pending')) await otx.putFill({ ...fill, txRef: txHash, updatedAtMs: await this.options.store.now() });
    });
  }

  private async validUntilOf(fill: InFlightTransaction): Promise<bigint | undefined> {
    const ticket = await this.options.store.withOrder(fill.orderHash!, (tx) => tx.getTicket(fill.attempt!));
    const raw = ticket?.issued?.form === 'evm' ? ticket.issued.ticket.validUntil : undefined;
    return raw === undefined ? undefined : BigInt(raw);
  }

  /** Closes the attempt `failed`: true when this call closed it. With `claimOf`: false only when another replica took the claim over. */
  private async fail(orderHash: Hex, attempt: number, reason: string, claimOf?: string): Promise<boolean> {
    return this.options.store.withOrder(orderHash, async (otx) => {
      const fill = await otx.getFill(attempt);
      const takenOver = !!fill && claimOf !== undefined && (fill.state !== 'pending' || fill.owner !== claimOf);
      const open = !!fill && fill.state !== 'confirmed' && fill.state !== 'failed';
      if (open && !takenOver) await otx.putFill({ ...fill, state: 'failed', reason, updatedAtMs: await this.options.store.now() });
      return claimOf === undefined ? open : !takenOver;
    });
  }

  // -- outcomes -------------------------------------------------------------------------

  /** Not sent. `release`: the attempt was claimed, and is closed `failed` so no replica sends it later, unless another replica took the claim over (its fill may be out). */
  private async refuse(orderHash: Hex, attempt: number, reason: FillRefusal, detail: string, release = false): Promise<DeliveryResult> {
    if (release && !(await this.fail(orderHash, attempt, `${reason}: ${detail}`, this.options.instanceId))) return { status: 'tracking', detail: 'another replica took the attempt over' };
    this.options.logger.warn('delivery: not sent', { orderHash, attempt, reason, detail });
    this.stage('fill.refused', orderHash, attempt, { reason, detail: detail.slice(0, 256) });
    return { status: 'refused', reason, detail };
  }

  /** A transient failure: the claim is released and the attempt tried again while the guard allows; a fill of it already on a nonce is tracked (by whoever holds the nonce), never closed or sent again. */
  private async retry(driver: TransactionDriver, orderHash: Hex, attempt: number, validUntilMs: number, readers: ChainReaders, detail: string): Promise<DeliveryResult> {
    const { clock, store, instanceId } = this.options;
    await store.withOrder(orderHash, async (otx) => {
      const fill = await otx.getFill(attempt);
      if (fill?.state === 'pending' && fill.owner === instanceId) await otx.putFill({ ...fill, leaseUntilMs: 0, updatedAtMs: await store.now() });
    });
    const recorded = await driver.recordOf({ kind: 'fill', orderHash, attempt });
    if (recorded) { if (recorded.owner === instanceId) this.track(driver, recorded); return { status: 'tracking', txHash: recorded.transactions.at(-1)!.hash }; }
    const at = clock.now() + this.delivery.pollIntervalMs;
    if (at + readers.config.sendGuardSec * 1000 > validUntilMs && !this.stopped) return this.refuse(orderHash, attempt, 'send-guard', `no time left to try again after: ${detail}`, true);
    if (!this.stopped) clock.schedule(this.delivery.pollIntervalMs, () => void this.deliver(orderHash, attempt));
    this.options.logger.warn('delivery: not sent yet, retrying', { orderHash, attempt, detail });
    return { status: 'waiting', detail };
  }

  private stage(stage: FillerStage, orderHash: Hex | undefined, attempt: number | undefined, detail: Readonly<Record<string, string | number | boolean>>): void {
    this.emit({ type: 'stage', stage, atMs: this.options.clock.now(), ...(orderHash ? { orderHash } : {}), ...(attempt !== undefined ? { attempt } : {}), detail });
  }

  private emit(event: FillerEvent): void {
    try {
      const result = this.options.events.emit(event);
      if (result instanceof Promise) result.catch((error: unknown) => this.options.logger.warn('event sink failed', { error: String(error) }));
    } catch (error) {
      this.options.logger.warn('event sink failed', { error: String(error) });
    }
  }
}
