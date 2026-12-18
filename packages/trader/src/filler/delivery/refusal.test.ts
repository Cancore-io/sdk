import type { Hex } from '@cancore/contracts';
import type { FillRecord } from '../store';
import { FakeClock, InMemoryFillerStore } from '../testing';
import { closeUnclaimed } from './refusal';

const ORDER: Hex = `0x${'39'.repeat(32)}`;
const SELF = 'r1';

async function storeWith(fill?: Partial<FillRecord>) {
  const store = new InMemoryFillerStore(new FakeClock());
  if (fill) await store.withOrder(ORDER, async (tx) => tx.putFill({ orderHash: ORDER, attempt: 0, chain: 'eip155:1', txRef: '', amount: '5', state: 'pending', owner: SELF, leaseUntilMs: 0, updatedAtMs: await store.now(), ...fill }));
  const read = () => store.withOrder(ORDER, (tx) => tx.getFill(0));
  return { read, replica: { store, instanceId: SELF } };
}

describe('BUG-1939: closeUnclaimed closes only a pending attempt whose claim this replica released', () => {
  test('BUG-1939: a pending attempt whose claim this replica released (a retry) is closed failed with the refusal', async () => {
    const w = await storeWith({ owner: SELF, leaseUntilMs: 0 });
    expect(await closeUnclaimed(w.replica, ORDER, 0, 'send-guard: late')).toBe(true);
    expect(await w.read()).toMatchObject({ state: 'failed', reason: 'send-guard: late' });
  });

  test.each([['live', Number.MAX_SAFE_INTEGER], ['expired', -1]])('BUG-1939: another replica\'s %s claim is left alone: its holder may still record the fill on a nonce', async (_, leaseUntilMs) => {
    const w = await storeWith({ owner: 'r2', leaseUntilMs });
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

});
