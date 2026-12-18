/**
 * `SettlementTracker` — getting paid for a delivery on an EVM source
 * (fillers.md §4.7 T-33, T-34, R-4, R-12; protocol §10 D-N, T-7; sdk.md S14).
 *
 * The filler settles its own fills; Cancore does not.
 *
 * - **Two channels, one set.** The attestor signatures arrive only from
 *   filler-gateway: pushed as `settle.attestations` on the session, and pulled
 *   from `GET /v1/filler/attestations/{orderHash}` for every confirmed fill
 *   without a settlement — after the fill, after every login and every
 *   `pullIntervalMs`, until `refundAfter`. Whichever arrives first is kept
 *   (deduplicated by `orderHash` + `attempt`); the node never polls attestors.
 * - **Verify before sending.** The proof must be the filler's own: its fill
 *   (`fillRef`, `amountDelivered`, `recipient`, `outputAsset`, `attempt`), its
 *   `fillerId`, the `repayTo` of its ticket, and `setId =
 *   attestationSetFor(orderHash)` on the source router — never `currentSetId`.
 *   Every signature must recover to a non-revoked member of that set over that
 *   one digest; the lowest `threshold` signers go, strictly ascending. A proof
 *   that differs from the filler's own is a divergence: an alert, nothing sent.
 * - **`eth_call` first.** `settle(order, proof, sigs)` is simulated on the source
 *   router; a revert is named and nothing is sent. `IntentNotOpen` on an
 *   intent someone else settled is a success, not an error (L7).
 * - **Alerts** (R-4): a confirmed fill not settled by half its proof window,
 *   and one still unsettled `alertBeforeRefundMs` before `refundAfter`
 *   (filler-node `settle.alertBeforeRefundSec`); a refund that won the race;
 *   an escrow gone from the source after the delivery (`escrow-gone`).
 * - **Reorgs** (CAN-2810). A refund or a settlement closes the record only once
 *   it reads `fillConfirmations` deep (or at the `openConfirmations` tag); seen at the head alone it stays pending.
 *   An escrow the source no longer has (its open reorged out) is re-read every
 *   sweep: a reorg may bring it back, and then it settles as before.
 * - **Canton source** (T-35…T-37, CAN-2321): the same two channels and the
 *   same own-proof check, then `intent.settle` — `SwapIntent_SettleWithProof`
 *   prepared by Cancore with the signatures filler-gateway holds, checked
 *   (`checkIntentSettle`) and signed with the party key — strictly before
 *   `refundAfter`. The k-of-n check against the `AttestorRegistry` is Daml's.
 */
import { CANCORE_ROUTER_ABI, PROOF_KIND_ATTESTATION, fillerIdHash, inclusiveFeeSplit, settleAttestationsErrors, type AttestationEvm, type FillProofJson, type Hex, type OrderJson, type OrderSettled, type SettleAttestationsPayload, type TicketIssued, isCantonSource } from '@cancore/contracts';
import { CantonRefusal } from '../canton/legs';
import type { CantonOperations } from '../canton/operations';
import { checkIntentSettle } from '../canton/settle-check';
import { GatewayError } from '../errors';
import { intentOrder } from '../tickets/canton-source';
import { encodeFunctionCall, entryOf, type AbiEntry } from '../chain/abi';
import { ChainReadError, readAtDepth } from '../chain/client';
import { fillDepth, INTENT_STATUS, type ChainConfig, type ChainReaders, type FillerChains } from '../chain';
import { evmChainNumber, type EvmChainId } from '../chains';
import type { Executor } from '../delivery/executor';
import { FeeCeilingError, LeaseLostError, type TransactionCall, type TransactionReceipt } from '../delivery/transactions';
import type { EventSink, FillerEvent, FillerStage } from '../events';
import type { Delivery, FillerProtocolClient } from '../protocol/client';
import type { Cancel, Clock, Logger } from '../runtime';
import { type FillRecord, type FillerStore, type InFlightTransaction, isCantonUnknown, type NonceLease, PROOF_AFTER_REFUND_MS, type SettlementRecord, type TicketRecord } from '../store';
import { cantonFillRef } from '../delivery/canton';
import { CANTON_ORIGIN_FLOOR, chainsOf, orderOf } from '../tickets/terms';
import { collectAttestations, fillProofOf } from './attestations';
import { cantonRefundAfter, closeCantonSettlement } from './canton-refund-after';
import { confirmedIntentRead, settleConfirmed } from './confirmed-read';
import { sendSettle } from './send-settle';
import { type CantonClosed, cantonClosure, isTerminal, payloadFrom, payloadOf, refuseClosed, refuseFinal, revertName, SettleError, type Settleable, type SettleCheck, type SettleRefusal, type VerifyEffects } from './refusals';

export { SettleError } from './refusals';
export type { SettleCheck, SettleRefusal } from './refusals';

export interface SettlementOptions {
  /** How often confirmed fills without a settlement pull their attestations (filler-node `settle.pullIntervalSec`). Default 15 s. */
  pullIntervalMs?: number;
  /** An unsettled fill this close to `refundAfter` raises an alert (filler-node `settle.alertBeforeRefundSec`). Default 1 h. */
  alertBeforeRefundMs?: number;
}

export const DEFAULT_SETTLEMENT = { pullIntervalMs: 15_000, alertBeforeRefundMs: 3_600_000 } as const;

export interface SettlerOptions {
  store: FillerStore;
  chains: FillerChains;
  executor: Executor;
  protocol: FillerProtocolClient;
  fillerId: string;
  instanceId: string;
  clock: Clock;
  logger: Logger;
  events: EventSink;
  settlement?: SettlementOptions;
  /** The Canton operations of the filler's party: a Canton source settles through them. */
  canton?: Pick<CantonOperations, 'run' | 'intent' | 'party' | 'publicKey' | 'registries'>;
  /** The filler's Canton party: the payee of a Canton source. */
  cantonParty?: string;
}

const ROUTER_ABI = CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[];
const SETTLE = entryOf(ROUTER_ABI, 'function', 'settle');
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const REFUNDED = 'refunded: the maker refunded before settle (R-5)';
const decoder = new TextDecoder();

const lower = (value: unknown): string => String(value).toLowerCase();
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The payee the ticket names: `ticket.repayTo` (EVM form) or `repayTo` of a Canton-form ticket. */
const ticketRepayTo = (issued: TicketIssued | undefined): string => String(issued?.form === 'evm' ? issued.ticket.repayTo : issued?.repayTo);

/**
 * The `fillRef` of the filler's own fill: the transaction hash (EVM), or
 * `keccak256(utf8(updateId))` of a Canton delivery; undefined for a Canton
 * fill whose update id was never learnt (its outcome is adopted from a proof
 * that is otherwise exactly its own — `delivery/canton.ts`).
 */
function ownFillRef(s: { fill: FillRecord; ticket: TicketRecord }): string | undefined {
  if (s.ticket.issued?.form !== 'canton') return lower(s.fill.txRef);
  return s.fill.txRef ? cantonFillRef(s.fill.txRef) : undefined;
}

export class Settler {
  private readonly settings: Required<SettlementOptions>;
  private readonly busy = new Map<string, Promise<Hex>>();
  /** Alerts raised in this process, `${orderHash}:${kind}`: once each. */
  private readonly alerted = new Set<string>();
  /** `attested` emitted in this process, by `${orderHash}:${attempt}`. */
  private readonly attested = new Set<string>();
  private readonly refundAfters = new Map<Hex, bigint>();
  private timer: Cancel | undefined;
  private stopped = false;

  constructor(private readonly options: SettlerOptions) {
    this.settings = { ...DEFAULT_SETTLEMENT, ...options.settlement };
  }

  register(): void {
    const { protocol, executor } = this.options;
    protocol.on('settle.attestations', (d) => this.onAttestations(d));
    protocol.on('order.settled', async (d) => this.onOrderSettled(d));
    protocol.onLogin(() => void this.sweep());
    executor.onSettleIncluded((chain, tx, receipt) => this.onIncluded(chain, tx, receipt));
    executor.onSettleLost((chain, tx) => this.onLost(chain, tx));
  }

  /** Sweeps now and then every `pullIntervalMs`. */
  start(): void {
    if (this.timer && !this.stopped) return;
    this.stopped = false;
    // A sweep still running from before a stop() + start() does not loop again: only the current timer does.
    const loop = () => {
      const timer: Cancel = this.options.clock.schedule(this.settings.pullIntervalMs, () => void this.sweep().finally(() => this.stopped || this.timer !== timer || loop()));
      this.timer = timer;
    };
    void this.sweep();
    loop();
  }

  stop(): void {
    this.stopped = true;
    this.timer?.();
  }

  /** A fill was confirmed: its attestations are pulled at once. */
  onFilled(orderHash: Hex): void {
    void this.pull(orderHash).then((got) => (got ? undefined : this.options.logger.debug('settle: attestations not ready yet', { orderHash })));
  }

  // -- frames --------------------------------------------------------------------

  /** A `settle.attestations` from either channel: kept once per attempt, then settled. */
  async onAttestations(delivery: Delivery): Promise<void> {
    const frame = delivery.frame as Record<string, unknown>;
    if (!HEX32.test(String(frame.orderHash)) || !Number.isSafeInteger(frame.attempt)) {
      this.options.logger.warn('settle: malformed settle.attestations ignored');
      return;
    }
    const orderHash = lower(frame.orderHash) as Hex;
    const attempt = frame.attempt as number;
    const kept = await this.options.store.withOrder(orderHash, async (tx) => {
      const existing = await tx.getAttestations(attempt);
      // The first set wins; a later one only replaces a set that failed verification.
      if (existing && existing.verified) return false;
      if (existing && !existing.reason) return false;
      await tx.putAttestations({ orderHash, attempt, channel: delivery.channel, raw: delivery.raw, verified: false, receivedAtMs: this.options.clock.now() });
      return true;
    });
    if (!kept) return;
    this.stage('attestations.received', orderHash, attempt, { channel: delivery.channel });
    try {
      await this.settle(orderHash);
    } catch (error) {
      if (!(error instanceof SettleError)) this.options.logger.error('settle: failed', { orderHash, error: reasonOf(error) });
    }
  }

  /** `order.settled`, after the chain event is final: the settlement is done; the `settled` event. */
  async onOrderSettled(delivery: Delivery): Promise<void> {
    const s = delivery.frame as unknown as OrderSettled;
    if (!HEX32.test(String(s.orderHash))) return;
    const orderHash = lower(s.orderHash) as Hex;
    await this.options.store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      if (current?.orderSettled) return;
      const attempt = current?.attempt ?? (await tx.listTickets()).find((t) => t.state === 'filled')?.attempt ?? 0;
      await tx.putSettlement({ ...current, orderHash, attempt, state: 'settled', orderSettled: s, updatedAtMs: await this.options.store.now() });
    });
    if (delivery.firstSeen) this.emit({ type: 'settled', orderHash, payout: s.payout, penaltyWithheld: s.penaltyWithheld, txRef: s.txRef });
  }

  // -- the sweep -----------------------------------------------------------------------

  /** Every confirmed fill without a settlement: pull, settle, alert. */
  async sweep(): Promise<void> {
    let orders: readonly Hex[];
    try {
      orders = await this.options.store.listOpenOrders();
    } catch (error) {
      this.options.logger.warn('settle: sweep failed', { error: reasonOf(error) });
      return;
    }
    for (const hash of this.refundAfters.keys()) if (!orders.includes(hash)) this.refundAfters.delete(hash);
    for (const orderHash of orders) {
      if (this.stopped) return;
      try {
        const s = await this.load(orderHash);
        if (!s) continue;
        if (isTerminal(s.settlement)) {
          await (s.settlement?.state === 'confirmed' ? this.closeConfirmed(s) : this.proveAfterRefund(s));
          continue;
        }
        const source = chainsOf(s.order)?.source;
        if (!source) {
          if (!this.isCantonOrigin(s.order) || (await this.cantonWindowClosed(s))) continue;
          if (s.payload) await this.settle(orderHash).catch((error: unknown) => this.quiet(orderHash, error));
          else await this.pull(orderHash);
          continue;
        }
        // The alerts run for a settle in flight or one that failed, too.
        const { status, refundAfter } = await this.checkWindow(s, source);
        if (status !== INTENT_STATUS.Opened || s.settlement?.state === 'sent') continue;
        if (BigInt(Math.floor(this.options.clock.now() / 1000)) >= refundAfter) continue;
        if (s.payload) await this.settle(orderHash).catch((error: unknown) => this.quiet(orderHash, error));
        else await this.pull(orderHash);
      } catch (error) {
        this.options.logger.warn('settle: sweep of an order failed', { orderHash, error: reasonOf(error) });
      }
    }
  }

  /** Reads the intent; raises the window alerts; closes a refunded or settled intent once final. Returns its status and `refundAfter`. */
  private async checkWindow(s: Settleable, source: EvmChainId): Promise<{ status: number; refundAfter: bigint }> {
    const readers = this.options.chains.get(source);
    if (!readers) return { status: INTENT_STATUS.None, refundAfter: 0n };
    const intent = await readers.router.intents(s.orderHash);
    if (intent.status === INTENT_STATUS.Refunded || intent.status === INTENT_STATUS.Settled) {
      await this.closeIfFinal(s.orderHash, s.fill.attempt, readers, 'the intent is settled');
      return intent;
    }
    if (intent.status === INTENT_STATUS.None) {
      // The filler's output is delivered against an escrow the source no longer has; refundAfter reads 0 there and means nothing.
      this.alert(s.orderHash, s.fill.attempt, 'escrow-gone', { chain: source, ...(s.fill.txRef ? { fillTx: s.fill.txRef } : {}) });
      return intent;
    }
    this.rearmAlert(s.orderHash, 'escrow-gone');
    await this.windowAlerts(s, intent.refundAfter, () => readers.router.proofWindow(s.order.destination));
    return intent;
  }

  /** R-4: an unsettled fill past half its proof window, or within `alertBeforeRefundMs` of `refundAfter`. */
  private async windowAlerts(s: Settleable, refundAfter: bigint, proofWindow: () => Promise<bigint>): Promise<void> {
    const nowS = BigInt(Math.floor(this.options.clock.now() / 1000));
    const filledAt = s.fill.inclusion ? BigInt(String(s.fill.inclusion.header.timestamp ?? '0')) : 0n;
    const window = filledAt > 0n ? await proofWindow() : 0n;
    if (window > 0n && nowS >= filledAt + window / 2n) this.alert(s.orderHash, s.fill.attempt, 'half-window', { filledAt: filledAt.toString(), proofWindow: window.toString() });
    if (nowS * 1000n + BigInt(this.settings.alertBeforeRefundMs) >= refundAfter * 1000n) this.alert(s.orderHash, s.fill.attempt, 'refund-near', { refundAfter: refundAfter.toString() });
  }

  /** A Canton source's window alerts; true from `refundAfter` on, when SwapIntent_SettleWithProof (ledger time < refundAfter) can no longer succeed, and once the intent is gone (CAN-3131). Unknown, it neither alerts nor stops. */
  private async cantonWindowClosed(s: Settleable): Promise<boolean> {
    const window = await cantonRefundAfter(s, BigInt(Math.floor(this.options.clock.now() / 1000)), this.refundAfters, this.options.canton, this.options.logger);
    if (window.kind === 'closed') return this.closeCanton(s.orderHash, s.fill.attempt, window.closed).then(() => true);
    const { refundAfter } = window;
    if (refundAfter === undefined) return false;
    await this.windowAlerts(s, refundAfter, async () => refundAfter - BigInt(s.order.fillDeadline));
    return BigInt(Math.floor(this.options.clock.now() / 1000)) >= refundAfter;
  }

  /** `GET /v1/filler/attestations/{orderHash}`; false while not ready or filler-gateway is unreachable. */
  private async pull(orderHash: Hex): Promise<boolean> {
    try {
      return await this.options.protocol.pullAttestations(orderHash);
    } catch (error) {
      this.options.logger.warn('settle: attestation pull failed', { orderHash, error: reasonOf(error) });
      return false;
    }
  }

  // -- settling --------------------------------------------------------------------------

  /**
   * Settles `orderHash` now from the set held for it, pulling one when there
   * is none. Resolves the `settle` transaction hash; throws `SettleError`.
   */
  async selfSettle(orderHash: Hex): Promise<{ txHash: Hex }> {
    const hash = lower(orderHash) as Hex;
    const s = await this.load(hash);
    if (s && !s.payload && !isTerminal(s.settlement) && s.settlement?.state !== 'sent') await this.pull(hash);
    return { txHash: await this.settle(hash) };
  }

  /**
   * The checks and the `eth_call` of `selfSettle`, then a gas estimate; nothing
   * is signed, sent, leased or written to the settlement record. A missing set
   * is pulled as `selfSettle` pulls it. Throws the `SettleError` `selfSettle`
   * would throw; a Canton source is `canton-source`.
   */
  async checkSettle(orderHash: Hex): Promise<SettleCheck> {
    const hash = lower(orderHash) as Hex;
    const loaded = await this.load(hash, 'check');
    if (!loaded) throw new SettleError('no-fill', 'no confirmed fill of this filler for the order');
    refuseClosed(loaded.settlement);
    const s = loaded.payload || loaded.settlement?.state === 'sent' ? loaded : { ...loaded, ...(await this.peek(loaded)) };
    if (s.settlement?.txHash && (s.settlement.state === 'sent' || s.settlement.state === 'confirmed')) throw new SettleError('unavailable', `settle ${s.settlement.txHash} is already ${s.settlement.state}`);
    const { source, readers, driver } = this.evmSource(s, 'the source is not an EVM chain: no dry run of SwapIntent_SettleWithProof');
    const payload = payloadOf(s);
    const sigs = await this.verify(s, source, readers, 'check');
    const call = await this.simulateSettle(s, payload, sigs, readers, 'check');
    const gas = await driver.estimateGas(call).catch((error: unknown) => Promise.reject(new SettleError('unavailable', reasonOf(error))));
    return { gas, repayTo: lower(ticketRepayTo(s.ticket.issued)) as Hex, payout: inclusiveFeeSplit(s.order.inputAmount, s.order.feeBps).payout };
  }

  /**
   * The `eth_call` of `settle` with this set: one copy for both paths, so `checkSettle` refuses as `selfSettle` does.
   * `IntentNotOpen` is explained by the intent's status — `settle` also closes the record and alerts, `check` only reads.
   */
  private async simulateSettle(s: Settleable, payload: SettleAttestationsPayload, sigs: AttestationEvm[], readers: ChainReaders, effects: VerifyEffects): Promise<TransactionCall> {
    const call: TransactionCall = { to: readers.router.address, data: encodeFunctionCall(SETTLE, [orderOf(s.order), fillProofOf(payload.proof), sigs.map((x) => x.signature)]), value: 0n };
    try {
      await readers.client.call(call.to, call.data);
      return call;
    } catch (error) {
      if (!(error instanceof ChainReadError) || error.reason !== 'reverted') throw new SettleError('unavailable', reasonOf(error));
      const name = revertName(error);
      const { orderHash, fill } = s;
      if (name.startsWith('IntentNotOpen')) {
        refuseFinal(effects === 'settle' ? await this.closeIfFinal(orderHash, fill.attempt, readers, 'settled by another transaction') : (await readers.router.intents(orderHash, readAtDepth(fillDepth(readers.config)))).status);
      }
      if (effects === 'settle') this.stage('settle.refused', orderHash, fill.attempt, { reason: 'reverted', error: name });
      throw new SettleError('reverted', name);
    }
  }

  /**
   * The set filler-gateway holds now for this fill, read without keeping it: keeping it would settle (`onAttestations`).
   * A set of another order or attempt is no set for this fill, as `selfSettle` would not use it either.
   */
  private async peek(s: Settleable): Promise<{ payload?: SettleAttestationsPayload }> {
    const { orderHash } = s;
    try {
      const verified = await this.options.protocol.peekAttestations(orderHash);
      const payload = verified ? payloadFrom(verified.frame as object) : undefined;
      return payload && lower(payload.orderHash) === orderHash && payload.attempt === s.fill.attempt ? { payload } : {};
    } catch (error) {
      this.options.logger.warn('settle: attestation read failed', { orderHash, error: reasonOf(error) });
      return {};
    }
  }

  /** The source chain's readers and fill-key driver; a Canton source is `canton-source`. */
  private evmSource(s: Settleable, cantonDetail: string): { source: EvmChainId; readers: ChainReaders; driver: NonNullable<ReturnType<Executor['driver']>> } {
    const source = chainsOf(s.order)?.source;
    if (!source) throw new SettleError('canton-source', cantonDetail);
    const readers = this.options.chains.get(source);
    const driver = this.options.executor.driver(source);
    if (!readers || !driver) throw new SettleError('no-delivery-key', `no fill key or router for the source ${source}`);
    return { source, readers, driver };
  }

  /** One worker per order in this process. */
  private settle(orderHash: Hex): Promise<Hex> {
    const running = this.busy.get(orderHash);
    if (running) return running;
    const work = this.run(orderHash).finally(() => this.busy.delete(orderHash));
    this.busy.set(orderHash, work);
    return work;
  }

  private async run(orderHash: Hex): Promise<Hex> {
    const { store, instanceId, executor } = this.options;
    const s = await this.load(orderHash);
    if (!s) throw new SettleError('no-fill', 'no confirmed fill of this filler for the order');
    const attempt = s.fill.attempt;
    const settled = s.settlement;
    if (settled?.txHash && (settled.state === 'sent' || settled.state === 'confirmed')) return settled.txHash;
    if (isTerminal(settled) && settled?.state === 'failed' && s.payload && isCantonUnknown(s.ticket, s.fill)) await this.proveRefunded(s);
    refuseClosed(settled);

    if (!chainsOf(s.order)?.source && this.isCantonOrigin(s.order) && this.options.canton && this.options.cantonParty) return this.runCanton(s);
    const { source, readers, driver } = this.evmSource(s, 'the source is not an EVM chain, and this node has no Canton party: SwapIntent_SettleWithProof');
    const payload = payloadOf(s);

    const sigs = await this.verify(s, source, readers);
    // eth_call first: a revert is named and nothing is sent (T-34).
    const call = await this.simulateSettle(s, payload, sigs, readers, 'settle');

    // Claim the settlement: one sender across replicas while the claim lasts.
    const claimed = await store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      const now = await store.now();
      if (current && (isTerminal(current) || current.state === 'sent')) return false;
      if (current?.state === 'pending' && current.owner !== instanceId && (current.leaseUntilMs ?? 0) > now) return false;
      await tx.putSettlement({ orderHash, attempt, state: 'pending', chain: source, owner: instanceId, leaseUntilMs: now + 60_000, updatedAtMs: now });
      return true;
    });
    if (!claimed) {
      const current = await store.withOrder(orderHash, (tx) => tx.getSettlement());
      // Only a settle in flight or confirmed answers with its hash; never one that failed.
      if (current?.txHash && (current.state === 'sent' || current.state === 'confirmed')) return current.txHash;
      if (current?.state === 'settled') throw new SettleError('already-settled', 'the intent is settled');
      if (current?.state === 'failed' && current.reason?.startsWith('refunded')) throw new SettleError('refunded', current.reason);
      throw new SettleError('unavailable', 'another replica is settling the order');
    }

    let sent: InFlightTransaction;
    try {
      const recovered = await executor.recoverSettlement(driver, orderHash, attempt, call);
      let lease: NonceLease;
      if (recovered) {
        lease = recovered.lease;
        sent = recovered.tx;
      } else {
        const gasLimit = await driver.estimateGas(call);
        ({ lease, sent } = await executor.acquire(driver, async (taken) => ({ lease: taken, sent: await sendSettle(this.options, driver, taken, call, gasLimit, orderHash, attempt) })));
      }
      if (!(await driver.renew(lease))) throw new LeaseLostError(lease);
      await store.withOrder(orderHash, async (tx) => {
        const current = await tx.getSettlement();
        // A receipt or a newer replica's claim may have arrived while the RPC was pending.
        if (current && (isTerminal(current) || current.state === 'sent')) return;
        const now = await store.now();
        if (current?.state !== 'pending' || current.attempt !== attempt || current.owner !== instanceId || (current.leaseUntilMs ?? 0) <= now) throw new SettleError('unavailable', 'the settlement claim was lost');
        await tx.putSettlement({ orderHash, attempt, state: 'sent', chain: source, txHash: sent.hash, updatedAtMs: now, ...(current.orderSettled ? { orderSettled: current.orderSettled } : {}) });
      });
      executor.watch(driver, lease);
    } catch (error) {
      await this.release(orderHash);
      if (error instanceof FeeCeilingError) throw new SettleError('fee-ceiling', error.message);
      if (error instanceof ChainReadError && error.reason === 'reverted') throw new SettleError('reverted', revertName(error));
      throw new SettleError('unavailable', reasonOf(error));
    }
    this.stage('settle.sent', orderHash, attempt, { chain: source, txHash: sent.hash, signers: sigs.map((x) => x.signer).join(','), maxFeePerGas: sent.maxFeePerGas.toString() });
    this.options.logger.info('settle: sent', { orderHash, attempt, chain: source, txHash: sent.hash });
    return sent.hash;
  }

  /**
   * `order.settled` may never come (a dropped session, a restart): an intent read settled closes a confirmed settle as that frame would.
   * A read that contradicts it (a reorg deeper than `fillConfirmations`, a refund reported over it) is not trusted to close it: an alert.
   */
  private async closeConfirmed(s: Settleable): Promise<void> {
    const source = chainsOf(s.order)?.source;
    const read = await confirmedIntentRead(s.orderHash, source && this.options.chains.get(source), !source && this.isCantonOrigin(s.order) ? this.options.canton : undefined);
    const { orderHash, fill } = s;
    const close = async () => { this.rearmAlert(orderHash, 'settle-contradicted'); await this.close(orderHash, fill.attempt, 'settled', 'the intent is settled'); };
    await settleConfirmed(read, close, (intent) => this.alert(orderHash, fill.attempt, 'settle-contradicted', { intent }));
  }

  /** The node's risk accounting counts a refunded delivery as a loss only once its set is proved; `run` refuses `refunded` after the check. */
  private async proveAfterRefund(s: Settleable): Promise<void> {
    if (s.settlement?.state === 'failed' && isCantonUnknown(s.ticket, s.fill) && this.options.clock.now() - s.settlement.updatedAtMs < PROOF_AFTER_REFUND_MS) await (s.payload ? this.settle(s.orderHash).catch((e: unknown) => this.quiet(s.orderHash, e)) : this.pull(s.orderHash));
  }

  private async proveRefunded(s: Settleable): Promise<void> {
    const source = chainsOf(s.order)?.source;
    const readers = source && this.options.chains.get(source);
    if (source && readers) await this.verify(s, source, readers, 'refunded').catch((error: unknown) => this.quiet(s.orderHash, error));
  }

  private isCantonOrigin(order: OrderJson): boolean {
    const origin = chainsOf(order)?.origin;
    return origin !== undefined && origin >= CANTON_ORIGIN_FLOOR;
  }

  /**
   * Canton source: the payload is held to the filler's own fill and ticket,
   * then `intent.settle` is prepared, checked against the intent read afresh
   * and the node's own proof, signed and submitted. Resolves the update id as
   * the settlement's reference.
   */
  private async runCanton(s: Settleable): Promise<Hex> {
    const { store, instanceId } = this.options;
    const canton = this.options.canton!;
    const party = this.options.cantonParty!;
    const { orderHash } = s;
    const attempt = s.fill.attempt;
    const payload = payloadOf(s);
    const fail = async (reason: SettleRefusal, detail: string): Promise<never> => {
      await store.withOrder(orderHash, async (tx) => {
        const record = await tx.getAttestations(attempt);
        if (record) await tx.putAttestations({ ...record, verified: false, reason: `${reason}: ${detail}` });
      });
      this.stage('settle.refused', orderHash, attempt, { reason, detail: detail.slice(0, 256) });
      if (reason === 'divergent' || reason === 'mismatch') this.alert(orderHash, attempt, reason, { detail: detail.slice(0, 256) });
      throw new SettleError(reason, detail);
    };
    const errors = settleAttestationsErrors(payload);
    if (errors.length > 0) return fail('mismatch', errors.join('; '));
    if (!isCantonSource(payload.sourceChainId)) return fail('mismatch', `sourceChainId ${payload.sourceChainId} is not a Canton network`);
    if (payload.signatures.some((x) => !('pubKey' in x))) return fail('mismatch', 'not Canton signature entries');
    const own = this.ownMismatch(s, payload.proof);
    if (own) return fail('divergent', own);
    if (BigInt(Math.floor(this.options.clock.now() / 1000)) >= BigInt(payload.refundAfter)) throw new SettleError('deadline-passed', `refundAfter ${payload.refundAfter} has come`);
    const expected = this.expectedProof(s, payload.proof.setId);

    // Claim the settlement: one submitter across replicas while the claim lasts.
    const claimed = await store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      const now = await store.now();
      if (current && isTerminal(current)) return false;
      if (current?.state === 'pending' && current.owner !== instanceId && (current.leaseUntilMs ?? 0) > now) return false;
      await tx.putSettlement({ orderHash, attempt, state: 'pending', chain: payload.sourceChainId as SettlementRecord['chain'], owner: instanceId, leaseUntilMs: now + 120_000, updatedAtMs: now });
      return true;
    });
    if (!claimed) {
      const current = await store.withOrder(orderHash, (tx) => tx.getSettlement());
      if (current?.state === 'settled') throw new SettleError('already-settled', 'the intent is settled');
      if (current?.state === 'confirmed' && current.updateId) return current.updateId as Hex;
      throw new SettleError('unavailable', 'another replica is settling the order');
    }

    let updateId: string;
    try {
      const [intent, registered] = await Promise.all([canton.intent(orderHash), canton.party()]);
      const built = intentOrder(intent, s.order.originChainId);
      if (built.orderHash.toLowerCase() !== orderHash) throw new CantonRefusal('-', 'the intent read does not hash to the order delivered for');
      if (registered.party !== party || registered.registry.state !== 'ACTIVE' || !registered.registry.entryCid) {
        throw new SettleError('not-ready', `the registry entry of the party is ${registered.registry.state}`);
      }
      const submitted = await canton.run(
        'intent.settle',
        { orderHash },
        checkIntentSettle({ publicKey: canton.publicKey, party, intent, feeBps: BigInt(built.order.feeBps as string), proof: expected, entryCid: registered.registry.entryCid, factories: canton.registries }), { halted: () => this.stopped });
      updateId = submitted.updateId ?? submitted.operationId;
    } catch (error) {
      await this.release(orderHash);
      if (error instanceof SettleError) throw error;
      if (error instanceof CantonRefusal) return fail('mismatch', error.message);
      if (error instanceof GatewayError && error.code === 'TICKET_CLOSED') throw new SettleError('deadline-passed', error.message);
      const closed = cantonClosure(error);
      if (closed) throw await this.closeCanton(orderHash, attempt, closed);
      if (error instanceof GatewayError && error.code === 'UNKNOWN_TICKET') throw new SettleError('unavailable', `no intent of the order names the party: ${error.message}`);
      if (error instanceof GatewayError && error.code === 'CANTON_NOT_READY') throw new SettleError('not-ready', error.message);
      throw new SettleError('unavailable', reasonOf(error));
    }
    await store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      if (current?.state === 'settled') return current.updateId ? undefined : tx.putSettlement({ ...current, updateId, updatedAtMs: await store.now() });
      await tx.putSettlement({ orderHash, attempt, state: 'confirmed', chain: payload.sourceChainId as SettlementRecord['chain'], updateId, updatedAtMs: await store.now(), ...(current?.orderSettled ? { orderSettled: current.orderSettled } : {}) });
    });
    this.refundAfters.delete(orderHash);
    const k = `${orderHash}:${attempt}`;
    if (!this.attested.has(k)) {
      this.attested.add(k);
      this.emit({ type: 'attested', orderHash, attempt, setId: payload.setId, threshold: payload.threshold, signers: payload.signatures.map((x) => x.signer), refundAfter: payload.refundAfter });
    }
    this.stage('settle.confirmed', orderHash, attempt, { chain: payload.sourceChainId, updateId });
    this.options.logger.info('settle: SwapIntent_SettleWithProof submitted', { orderHash, attempt, updateId });
    return updateId as Hex;
  }

  /**
   * Holds the payload to the filler's own fill, ticket and set, and keeps the
   * signatures `settle` accepts. Records the verdict on the attestation record;
   * `attested` the first time a set passes.
   */
  private async verify(s: Settleable, source: EvmChainId, readers: NonNullable<ReturnType<FillerChains['get']>>, effects: VerifyEffects = 'settle'): Promise<AttestationEvm[]> {
    const payload = s.payload!;
    const attempt = s.fill.attempt;
    const fail = async (reason: SettleRefusal, detail: string): Promise<never> => {
      if (effects === 'check') throw new SettleError(reason, detail);
      await this.options.store.withOrder(s.orderHash, async (tx) => {
        const record = await tx.getAttestations(attempt);
        if (record) await tx.putAttestations({ ...record, verified: false, reason: `${reason}: ${detail}` });
      });
      this.stage('settle.refused', s.orderHash, attempt, { reason, detail: detail.slice(0, 256) });
      if (reason === 'divergent' || reason === 'set-not-active' || reason === 'insufficient-signatures' || reason === 'mismatch') this.alert(s.orderHash, attempt, reason, { detail: detail.slice(0, 256) });
      throw new SettleError(reason, detail);
    };

    const errors = settleAttestationsErrors(payload);
    if (errors.length > 0) return fail('mismatch', errors.join('; '));
    if (payload.sourceChainId !== source) return fail('mismatch', `sourceChainId ${payload.sourceChainId} is not the order's source ${source}`);
    if (payload.signatures.some((x) => !('signature' in x) || 'pubKey' in x)) return fail('mismatch', 'not EVM signatures');

    let setId: number;
    let set: Awaited<ReturnType<typeof readers.router.getAttestorSet>>;
    let revoked: Hex[];
    let activeAt: bigint;
    try {
      setId = await readers.router.attestationSetFor(s.orderHash);
      set = await readers.router.getAttestorSet(setId);
      revoked = (await Promise.all(set.members.map(async (m) => ((await readers.router.revokedAttestors(m)) ? m : undefined)))).filter((m): m is Hex => m !== undefined);
      activeAt = effects === 'refunded' ? BigInt(payload.proof.filledAt) : await this.options.executor.driver(source)!.chainTime();
    } catch (error) {
      throw new SettleError('unavailable', reasonOf(error));
    }
    if (payload.setId !== setId) return fail('mismatch', `setId ${payload.setId} is not attestationSetFor(orderHash) = ${setId}`);
    if (activeAt < set.activeFrom || (set.retiredAt !== 0n && activeAt >= set.retiredAt)) return fail('set-not-active', `set ${setId} verifies from ${set.activeFrom} to ${set.retiredAt || '∞'}, ${effects === 'refunded' ? 'filledAt' : 'chain time'} ${activeAt}`);

    const expected = this.expectedProof(s, setId);
    const own = this.ownMismatch(s, payload.proof);
    if (own) return fail('divergent', own);
    const collected = collectAttestations({
      answers: [{ proof: payload.proof, signatures: payload.signatures as AttestationEvm[] }],
      source: { chainId: evmChainNumber(source), router: readers.router.address },
      set: { setId, members: set.members, threshold: set.threshold, revoked },
      expected,
    });
    if (collected.divergent) return fail('divergent', `the attested proof is not this filler's own (digests ${collected.digests.join(', ')})`);
    if (!collected.enough) {
      return fail('insufficient-signatures', `${collected.valid.length} valid of threshold ${set.threshold}; rejected ${collected.rejected.map((r) => `${r.signer}:${r.reason}`).join(', ') || 'none'}`);
    }
    if (effects === 'check') return collected.selected;
    await this.options.store.withOrder(s.orderHash, async (tx) => {
      const record = await tx.getAttestations(attempt);
      if (record && !record.verified) await tx.putAttestations({ ...record, verified: true });
    });
    const k = `${s.orderHash}:${attempt}`;
    if (!this.attested.has(k)) {
      this.attested.add(k);
      this.emit({ type: 'attested', orderHash: s.orderHash, attempt, setId, threshold: set.threshold, signers: collected.selected.map((x) => x.signer), refundAfter: payload.refundAfter });
    }
    if (collected.rejected.length > 0) this.options.logger.warn('settle: signatures dropped', { orderHash: s.orderHash, rejected: collected.rejected.map((r) => `${r.signer}:${r.reason}`).join(',') });
    return collected.selected;
  }

  /**
   * The proof of this filler's own fill (sdk.md §3.6): what the attestors
   * should have signed. `amountDelivered` and `filledAt` are taken from the
   * payload where the fill record does not know them; `ownMismatch` bounds them.
   */
  private expectedProof(s: Settleable, setId: number): FillProofJson {
    const header = s.fill.inclusion?.header;
    return {
      kind: PROOF_KIND_ATTESTATION,
      orderHash: s.orderHash,
      destination: lower(s.order.destination) as Hex,
      fillRef: (ownFillRef(s) ?? lower(s.payload!.proof.fillRef)) as Hex,
      recipient: lower(s.order.recipient) as Hex,
      outputAsset: lower(s.order.outputAsset) as Hex,
      amountDelivered: s.fill.received ?? s.payload!.proof.amountDelivered,
      filledAt: header?.timestamp !== undefined ? BigInt(String(header.timestamp)).toString() : s.payload!.proof.filledAt,
      fillerId: fillerIdHash(this.options.fillerId),
      repayTo: lower(ticketRepayTo(s.ticket.issued)) as Hex,
      attempt: s.fill.attempt,
      setId,
    };
  }

  /** The first field of `proof` that is not this filler's own fill, ticket or identity; undefined when it is. */
  private ownMismatch(s: Settleable, proof: FillProofJson): string | undefined {
    const repayTo = ticketRepayTo(s.ticket.issued);
    const fillRef = ownFillRef(s);
    if (proof.kind !== PROOF_KIND_ATTESTATION) return `kind ${proof.kind}`;
    if (lower(proof.orderHash) !== s.orderHash) return 'orderHash';
    if (proof.attempt !== s.fill.attempt) return `attempt ${proof.attempt}, filled ${s.fill.attempt}`;
    if (fillRef !== undefined && lower(proof.fillRef) !== fillRef) return `fillRef ${proof.fillRef}, own fill ${s.fill.txRef}`;
    if (lower(proof.fillerId) !== fillerIdHash(this.options.fillerId)) return 'fillerId';
    if (lower(proof.repayTo) !== lower(repayTo)) return `repayTo ${proof.repayTo}, ticket ${repayTo}`;
    // A Canton delivery is legal through validUntil inclusive (T-28): a proof of a later one is not this ticket's.
    if (s.ticket.issued?.form === 'canton' && BigInt(proof.filledAt) > BigInt(s.ticket.issued.validUntil)) return `filledAt ${proof.filledAt} after validUntil ${s.ticket.issued.validUntil}`;
    const delivered = BigInt(proof.amountDelivered);
    if (s.fill.received !== undefined ? delivered !== BigInt(s.fill.received) : delivered > BigInt(s.fill.amount)) return `amountDelivered ${proof.amountDelivered}`;
    if (delivered < BigInt(s.order.minReceived)) return `amountDelivered ${proof.amountDelivered} below minReceived`;
    return undefined;
  }

  // -- the settle transaction ---------------------------------------------------------------

  /** A `settle` of this replica's is deep enough. */
  private async onIncluded(chain: EvmChainId, tx: InFlightTransaction, receipt: TransactionReceipt): Promise<void> {
    if (!tx.orderHash) return;
    const orderHash = tx.orderHash;
    const attempt = tx.attempt ?? 0;
    if (receipt.status === 1) {
      await this.close(orderHash, attempt, 'confirmed', undefined, tx.hash);
      this.stage('settle.confirmed', orderHash, attempt, { chain, txHash: tx.hash, block: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString() });
      return;
    }
    // Reverted: someone settled or refunded first, or the set stopped verifying.
    const readers = this.options.chains.get(chain);
    const status = readers ? await this.closeIfFinal(orderHash, attempt, readers, 'settled by another transaction') : INTENT_STATUS.None;
    if (status !== INTENT_STATUS.Settled && status !== INTENT_STATUS.Refunded) {
      // Still open: not terminal — the sweep settles again (verified afresh, eth_call first) until refundAfter.
      await this.close(orderHash, attempt, 'failed', `reverted in block ${receipt.blockNumber}`);
      this.alert(orderHash, attempt, 'settle-reverted', { txHash: tx.hash });
    }
    this.stage('settle.reverted', orderHash, attempt, { chain, txHash: tx.hash, block: receipt.blockNumber.toString() });
  }

  /** The nonce of a `settle` of this replica's went to another transaction: it will never be mined; the sweep settles again. */
  private async onLost(chain: EvmChainId, tx: InFlightTransaction): Promise<void> {
    if (!tx.orderHash) return;
    await this.close(tx.orderHash, tx.attempt ?? 0, 'failed', 'its nonce was spent by another transaction');
    this.stage('settle.reverted', tx.orderHash, tx.attempt ?? 0, { chain, txHash: tx.hash, lost: true });
  }

  // -- store --------------------------------------------------------------------------------

  /** The order's confirmed fill with its ticket and the attestation set held for it. */
  private async load(orderHash: Hex, effects: VerifyEffects = 'settle'): Promise<Settleable | undefined> {
    return this.options.store.withOrder(orderHash, async (tx) => {
      for (const ticket of [...(await tx.listTickets())].reverse()) {
        const fill = await tx.getFill(ticket.attempt);
        // A Canton delivery whose outcome is unknown (`sent`, no update id) settles once its proof arrives.
        if ((fill?.state !== 'confirmed' && !isCantonUnknown(ticket, fill)) || !fill || !ticket.offer || (ticket.issued?.form !== 'evm' && ticket.issued?.form !== 'canton')) continue;
        const record = await tx.getAttestations(ticket.attempt);
        const settlement = await tx.getSettlement();
        let payload: SettleAttestationsPayload | undefined;
        let unreadable: string | undefined;
        if (record && (record.verified || !record.reason)) {
          try {
            payload = payloadFrom(JSON.parse(decoder.decode(record.raw)) as object);
          } catch (error) {
            // A stored frame that does not parse is a failed set: the reason lets the next frame on either channel replace it.
            unreadable = `mismatch: the stored settle.attestations does not parse (${reasonOf(error)})`;
            if (effects === 'settle') await tx.putAttestations({ ...record, verified: false, reason: unreadable });
          }
        }
        return {
          orderHash,
          fill,
          ticket,
          order: ticket.offer.order,
          ...(settlement ? { settlement } : {}),
          ...(payload ? { payload, channel: record!.channel } : {}),
          ...(unreadable ? { rejected: unreadable } : record?.reason && !record.verified ? { rejected: record.reason } : {}),
        };
      }
      return undefined;
    });
  }

  private async close(orderHash: Hex, attempt: number, state: SettlementRecord['state'], reason?: string, txHash?: Hex): Promise<boolean> {
    return this.options.store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      if (current?.state === 'settled' || (current?.state === state && current.reason === reason && state !== 'confirmed')) return false;
      const { owner: _o, leaseUntilMs: _l, ...rest } = current ?? ({} as Partial<SettlementRecord>);
      await tx.putSettlement({ ...rest, orderHash, attempt, state, ...(txHash ? { txHash } : {}), ...(reason ? { reason } : {}), updatedAtMs: await this.options.store.now() });
      return true;
    });
  }

  /** The depth an outcome must read at before it is final: the same as the filler's own transactions (executor). */
  /** Reads the intent `fillConfirmations` deep and closes the settlement when it is settled or refunded there. Returns that status. */
  private async closeIfFinal(orderHash: Hex, attempt: number, readers: ChainReaders, settledReason: string): Promise<number> {
    const { status } = await readers.router.intents(orderHash, readAtDepth(fillDepth(readers.config)));
    if (status === INTENT_STATUS.Settled) await this.close(orderHash, attempt, 'settled', settledReason);
    if (status === INTENT_STATUS.Refunded) {
      await this.close(orderHash, attempt, 'failed', REFUNDED);
      this.alert(orderHash, attempt, 'refunded', {});
    }
    return status;
  }

  private closeCanton(orderHash: Hex, attempt: number, closed: CantonClosed): Promise<SettleError> {
    const close = (state: 'settled' | 'failed', reason: string) => this.close(orderHash, attempt, state, reason);
    return closeCantonSettlement(closed, close, (detail) => this.alert(orderHash, attempt, 'refunded', { detail }));
  }

  private async release(orderHash: Hex): Promise<void> {
    await this.options.store.withOrder(orderHash, async (tx) => {
      const current = await tx.getSettlement();
      if (current?.state === 'pending' && current.owner === this.options.instanceId) await tx.putSettlement({ ...current, leaseUntilMs: 0, updatedAtMs: await this.options.store.now() });
    });
  }

  private quiet(orderHash: Hex, error: unknown): void {
    if (error instanceof SettleError) this.options.logger.info('settle: not sent', { orderHash, reason: error.reason, detail: error.detail });
    else this.options.logger.warn('settle: failed', { orderHash, error: reasonOf(error) });
  }

  // -- events -------------------------------------------------------------------------------

  /** An operator alert, once per order and kind in this process: stage `settle.alert` and an error log. */
  private alert(orderHash: Hex, attempt: number, kind: string, detail: Readonly<Record<string, string>>): void {
    const k = `${orderHash}:${kind}`;
    if (this.alerted.has(k)) return;
    this.alerted.add(k);
    this.options.logger.error('settle: alert', { orderHash, attempt, kind, ...detail });
    this.stage('settle.alert', orderHash, attempt, { kind, ...detail });
  }

  /** The next `alert` of `kind` for the order is raised again: the condition it reported has cleared. */
  private rearmAlert(orderHash: Hex, kind: string): void {
    this.alerted.delete(`${orderHash}:${kind}`);
  }

  private stage(stage: FillerStage, orderHash: Hex, attempt: number, detail: Readonly<Record<string, string | number | boolean>>): void {
    this.emit({ type: 'stage', stage, atMs: this.options.clock.now(), orderHash, attempt, detail });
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
