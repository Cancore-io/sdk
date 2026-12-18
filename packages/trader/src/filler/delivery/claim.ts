import type { Hex } from '@cancore/contracts';
import type { Cancel, Clock } from '../runtime';
import type { FillRecord, FillerStore } from '../store';
import type { DeliveryResult } from './executor';

/** `TransactionDriver.send` was refused by its `admit` check after signing: nothing was recorded or broadcast. */
export class NotAdmittedError extends Error {
  override readonly name = 'NotAdmittedError';
}

/**
 * One delivery per attempt in this process. A wake-up that lands while one still runs — its store
 * transaction not yet answered — starts the next after it, never folds into it (BUG-1911).
 */
export class AttemptWorkers<T> {
  private readonly running = new Map<string, Promise<T>>();

  /** The attempt's delivery under way, else `start` as the new one. */
  run(orderHash: Hex, attempt: number, start: () => Promise<T>): Promise<T> {
    const k = `${orderHash.toLowerCase()}:${attempt}`;
    const current = this.running.get(k);
    if (current) return current;
    const work = start().finally(() => this.running.delete(k));
    this.running.set(k, work);
    return work;
  }

  /** Calls `wake` once no delivery of the attempt runs. */
  after(orderHash: Hex, attempt: number, wake: () => void): void {
    const current = this.running.get(`${orderHash.toLowerCase()}:${attempt}`);
    if (current) void current.then(() => this.after(orderHash, attempt, wake));
    else wake();
  }
}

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
 * Whether a replica may change `fill` by `by`. A claim: only its own `pending` one, even past its lease —
 * the replica holding it may only be slow (BUG-1909). A nonce: unless the record names another nonce — a replica
 * that lost the attempt never overwrites the record of the one that took it over.
 */
export function mayClose(fill: FillRecord, instanceId: string, by: CloseBy): boolean {
  if (by !== 'claim') return fill.nonce === undefined || fill.nonce === by.toString();
  return fill.state === 'pending' && fill.owner === instanceId;
}

/**
 * Another replica's `pending` claim is looked at again once its lease is out, so a replica that died before its
 * fill reached a nonce is taken over — the nonce sweep never sees such a claim (BUG-1911). One timer per attempt.
 */
export class ClaimTakeover {
  private readonly timers = new Map<string, Cancel>();

  constructor(
    private readonly redeliver: (orderHash: Hex, attempt: number) => void,
    private readonly stopped: () => boolean,
  ) {}

  async track({ store, instanceId, clock }: ClaimOptions, orderHash: Hex, attempt: number, detail?: string): Promise<DeliveryResult> {
    const tracking: DeliveryResult = { status: 'tracking', ...(detail ? { detail } : {}) };
    const fill = await store.withOrder(orderHash, (tx) => tx.getFill(attempt));
    if (fill?.state !== 'pending' || fill.owner === instanceId) return tracking;
    const now = await store.now();
    // stop() may have run while the store answered: a timer set after it would outlive it.
    if (this.stopped()) return tracking;
    const key = `${orderHash}:${attempt}`;
    this.timers.get(key)?.();
    this.timers.set(key, clock.schedule(Math.max(0, (fill.leaseUntilMs ?? now) - now) + 1, () => {
      this.timers.delete(key);
      this.redeliver(orderHash, attempt);
    }));
    return tracking;
  }

  stop(): void {
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }
}
