import type { Hex } from '@cancore/contracts';
import type { Cancel, Clock } from '../runtime';
import type { FillRecord, FillerStore, InFlightTransaction, NonceLease } from '../store';
import type { DeliveryResult } from './executor';
import { NotAdmittedError } from './transactions';

interface ClaimOptions {
  store: FillerStore;
  instanceId: string;
  clock: Clock;
}

/**
 * Extends this replica's claim on a `pending` attempt; false when the claim
 * is no longer this replica's (another one took it over after it expired).
 */
export async function holdClaim({ store, instanceId }: ClaimOptions, leaseMs: number, orderHash: Hex, attempt: number): Promise<boolean> {
  return store.withOrder(orderHash, async (tx) => {
    const fill = await tx.getFill(attempt);
    if (fill?.state !== 'pending' || fill.owner !== instanceId) return false;
    const now = await store.now();
    await tx.putFill({ ...fill, leaseUntilMs: now + leaseMs, updatedAtMs: now });
    return true;
  });
}

/** Ends this replica's claim at once, so the attempt is tried again by whichever replica comes first. */
export async function releaseClaim({ store, instanceId }: ClaimOptions, orderHash: Hex, attempt: number): Promise<void> {
  await store.withOrder(orderHash, async (tx) => {
    const fill = await tx.getFill(attempt);
    if (fill?.state === 'pending' && fill.owner === instanceId) await tx.putFill({ ...fill, leaseUntilMs: 0, updatedAtMs: await store.now() });
  });
}

/** What entitles a replica to change an attempt's record: its claim, or the nonce it drives. */
export type CloseBy = 'claim' | bigint;

/**
 * Whether a replica may change `fill` by `by`. A claim: a `pending` one that is
 * its own or ran out. A nonce: unless the record names another nonce — a replica
 * that lost the attempt never overwrites the record of the one that took it over.
 */
export function mayClose(fill: FillRecord, instanceId: string, now: number, by: CloseBy): boolean {
  if (by !== 'claim') return fill.nonce === undefined || fill.nonce === by.toString();
  return fill.state === 'pending' && (fill.owner === instanceId || (fill.leaseUntilMs ?? 0) <= now);
}

/**
 * Another replica's `pending` claim is looked at again once its lease is out, so a replica that died before its
 * fill reached a nonce is taken over — the nonce sweep never sees such a claim (BUG-1911). One timer per attempt.
 */
export class ClaimTakeover {
  private readonly timers = new Map<string, Cancel>();

  private stopped = false;

  constructor(private readonly redeliver: (orderHash: Hex, attempt: number) => void) {}

  async track({ store, instanceId, clock }: ClaimOptions, orderHash: Hex, attempt: number, detail?: string): Promise<DeliveryResult> {
    const tracking: DeliveryResult = { status: 'tracking', ...(detail ? { detail } : {}) };
    const fill = await store.withOrder(orderHash, (tx) => tx.getFill(attempt));
    if (fill?.state !== 'pending' || fill.owner === instanceId) return tracking;
    const now = await store.now();
    this.schedule(clock, orderHash, attempt, Math.max(0, (fill.leaseUntilMs ?? now) - now) + 1);
    return tracking;
  }

  // Each executor lifecycle owns a separate timer set. Work that awaited the
  // store or signer before a restart can only reach the stopped set.
  schedule(clock: Clock, orderHash: Hex, attempt: number, delay: number): void {
    if (this.stopped) return;
    const key = `${orderHash}:${attempt}`;
    this.timers.get(key)?.();
    this.timers.set(key, clock.schedule(delay, () => {
      if (this.stopped) return;
      this.timers.delete(key);
      this.redeliver(orderHash, attempt);
    }));
  }

  stop(): void {
    this.stopped = true;
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }
}

/** Order locking excludes a concurrent takeover between the ownership check and publication. */
export function recordClaimedFill({ store, instanceId }: ClaimOptions, orderHash: Hex, attempt: number, lease: NonceLease, signed: InFlightTransaction): Promise<boolean> {
  return store.withOrder(orderHash, async (otx) => {
    const fill = await otx.getFill(attempt);
    if (fill?.state !== 'pending' || fill.owner !== instanceId) throw new NotAdmittedError(`fill on nonce ${lease.nonce} was refused before its record`);
    if (!(await store.nonces.recordTransaction(lease, signed))) return false;
    const { owner: _o, leaseUntilMs: _l, ...rest } = fill;
    await otx.putFill({ ...rest, txRef: signed.hash, nonce: lease.nonce.toString(), sentAtMs: signed.sentAtMs, state: 'sent', updatedAtMs: await store.now() });
    return true;
  });
}
