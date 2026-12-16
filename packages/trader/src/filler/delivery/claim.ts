import type { Hex } from '@cancore/contracts';
import type { Clock } from '../runtime';
import type { FillerStore } from '../store';
import type { DeliveryResult } from './executor';

/**
 * The attempt is another replica's `pending` claim: `again` runs once its lease is out, so a replica that died
 * before its fill reached a nonce is taken over — the nonce sweep never sees such a claim (BUG-1911).
 */
export async function trackClaimElsewhere(
  options: { store: FillerStore; instanceId: string; clock: Clock },
  orderHash: Hex,
  attempt: number,
  again: () => void,
  detail?: string,
): Promise<DeliveryResult> {
  const { store, instanceId, clock } = options;
  const fill = await store.withOrder(orderHash, (tx) => tx.getFill(attempt));
  if (fill?.state === 'pending' && fill.owner !== instanceId) {
    const now = await store.now();
    clock.schedule(Math.max(0, (fill.leaseUntilMs ?? now) - now) + 1, again);
  }
  return { status: 'tracking', ...(detail ? { detail } : {}) };
}
