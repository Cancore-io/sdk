import type { Hex } from '@cancore/contracts';
import type { FillRecord } from '../store';
import { FakeClock, InMemoryFillerStore } from '../testing';
import { closeUnclaimed, releaseAttempt } from './refusal';

const ORDER: Hex = `0x${'39'.repeat(32)}`;
const SELF = 'r1';

async function storeWith(fill?: Partial<FillRecord>) {
  const store = new InMemoryFillerStore(new FakeClock());
  if (fill) await store.withOrder(ORDER, async (tx) => tx.putFill({ orderHash: ORDER, attempt: 0, chain: 'eip155:1', txRef: '', amount: '5', state: 'pending', owner: SELF, leaseUntilMs: 0, updatedAtMs: await store.now(), ...fill }));
  const read = () => store.withOrder(ORDER, (tx) => tx.getFill(0));
  return { read, replica: { store, instanceId: SELF } };
}

describe('BUG-1939: closeUnclaimed closes only a pending attempt no live claim holds', () => {
  test('BUG-1939: a pending attempt a retry released, or one whose holder\'s claim ran out, is closed failed with the refusal', async () => {
    for (const held of [{ owner: SELF, leaseUntilMs: 0 }, { owner: 'r2', leaseUntilMs: -1 }]) {
      const w = await storeWith(held);
      expect(await closeUnclaimed(w.replica, ORDER, 0, 'send-guard: late')).toBe(true);
      expect(await w.read()).toMatchObject({ state: 'failed', reason: 'send-guard: late' });
    }
  });

  test('BUG-1939: another replica\'s live claim is left alone', async () => {
    const w = await storeWith({ owner: 'r2', leaseUntilMs: Number.MAX_SAFE_INTEGER });
    const before = await w.read();
    expect(await closeUnclaimed(w.replica, ORDER, 0, 'send-guard: late')).toBe(false);
    expect(await w.read()).toEqual(before);
  });

  test.each(['sent', 'included', 'confirmed'] as const)('BUG-1939: an attempt moved on to %s (its fill may be out) is never closed', async (state) => {
    const w = await storeWith({ state, txRef: `0x${'ab'.repeat(32)}` });
    expect(await closeUnclaimed(w.replica, ORDER, 0, 'send-guard: late')).toBe(false);
    expect(await w.read()).toMatchObject({ state });
  });

  test('BUG-1939: no record, or one already failed, is nothing to close', async () => {
    expect(await closeUnclaimed((await storeWith()).replica, ORDER, 0, 'x')).toBe(true);
    const failed = await storeWith({ state: 'failed', reason: 'earlier' });
    expect(await closeUnclaimed(failed.replica, ORDER, 0, 'x')).toBe(true);
    expect(await failed.read()).toMatchObject({ state: 'failed', reason: 'earlier' });
  });

  test('BUG-1939: releaseAttempt routes claimed to the claim holder\'s close and unclaimed to closeUnclaimed', async () => {
    const claimedByOther = await storeWith({ owner: 'r2', leaseUntilMs: -1 });
    expect(await releaseAttempt(claimedByOther.replica, ORDER, 0, 'x', 'claimed')).toBe(false);
    expect(await claimedByOther.read()).toMatchObject({ state: 'pending' });
    expect(await releaseAttempt(claimedByOther.replica, ORDER, 0, 'x', 'unclaimed')).toBe(true);
    expect(await claimedByOther.read()).toMatchObject({ state: 'failed' });
  });
});
