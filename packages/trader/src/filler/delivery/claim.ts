import type { Hex } from '@cancore/contracts';
import type { Cancel, Clock } from '../runtime';
import type { FillerStore, InFlightTransaction, NonceLease } from '../store';
import type { DeliveryResult } from './executor';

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

/**
 * Another replica's `pending` claim is looked at again once its lease is out, so a replica that died before its
 * fill reached a nonce is taken over — the nonce sweep never sees such a claim (BUG-1911). One timer per attempt.
 */
export class ClaimTakeover {
  private generation: symbol | undefined = Symbol();

  start(): void {
    this.generation ??= Symbol();
  }

  current(): symbol | undefined {
    return this.generation;
  }

  private readonly timers = new Map<string, Cancel>();

  constructor(private readonly redeliver: (orderHash: Hex, attempt: number) => void) {}

  async track(generation: symbol | undefined, { store, instanceId, clock }: ClaimOptions, orderHash: Hex, attempt: number, detail?: string): Promise<DeliveryResult> {
    if (!generation || generation !== this.generation) return { status: 'tracking' };
    const fill = await store.withOrder(orderHash, (tx) => tx.getFill(attempt));
    if (fill?.state === 'pending' && fill.owner !== instanceId) {
      const now = await store.now();
      if (generation !== this.generation) return { status: 'tracking' };
      const key = `${orderHash}:${attempt}`;
      this.timers.get(key)?.();
      this.timers.set(key, clock.schedule(Math.max(0, (fill.leaseUntilMs ?? now) - now) + 1, () => {
        if (generation !== this.generation) return;
        this.timers.delete(key);
        this.redeliver(orderHash, attempt);
      }));
    }
    return { status: 'tracking', ...(detail ? { detail } : {}) };
  }

  stop(): void {
    this.generation = undefined;
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }
}

export class ClaimLostError extends Error {}

/** Order locking excludes a concurrent takeover between the ownership check and publication. */
export function recordClaimedFill({ store, instanceId }: ClaimOptions, orderHash: Hex, attempt: number, lease: NonceLease, signed: InFlightTransaction): Promise<boolean> {
  return store.withOrder(orderHash, async (otx) => {
    const fill = await otx.getFill(attempt);
    if (fill?.state !== 'pending' || fill.owner !== instanceId) throw new ClaimLostError();
    if (!(await store.nonces.recordTransaction(lease, signed))) return false;
    const { owner: _o, leaseUntilMs: _l, ...rest } = fill;
    await otx.putFill({ ...rest, txRef: signed.hash, nonce: lease.nonce.toString(), sentAtMs: signed.sentAtMs, state: 'sent', updatedAtMs: await store.now() });
    return true;
  });
}
