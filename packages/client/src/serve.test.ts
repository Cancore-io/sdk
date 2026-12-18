import { DONE_LIMIT, serve, type ServeEvent, type SettleRun } from './serve';
import type { IncomingTransfer, SelfCustodyAccount, Settled, SettleOptions, Withdrawal } from './selfcustody';
import type { Order } from './swap';

/**
 * The loop's own rules, against an account whose make / take are scripted: which orders it works on, how
 * much at once, what a failure does to the rest, what stop() waits for, and expired trades found by the poll. The DvP steps themselves are
 * the real account's, driven end to end in selfcustody.test.ts.
 */
const order = (id: string, over: Partial<Order> = {}): Order => ({
  id, status: 'accepted', sourceNetwork: 'canton', targetNetwork: 'canton', dvp: true,
  initiatorUserId: 'me', opponentUserId: 'them', swapId: null,
  sourceTokenAddress: 'CBTC', sourceTokenName: 'CBTC', sourceAmount: '1', targetTokenAddress: 'CC', targetTokenName: 'CC', targetAmount: '1',
  expiresAt: '', createdAt: '', updatedAt: '', ...over,
});

const settledOf = (orderId: string): Settled => ({ swap: { id: `swap-${orderId}`, status: 'dvp_settled' } as Settled['swap'], delivery: 'direct', flow: 'dvp' });

function account(orders: Order[], make: (orderId: string, opts: SettleOptions) => Promise<Settled>) {
  const calls: string[] = [];
  const acct = {
    me: async () => ({ id: 'me' }),
    swap: {
      get: async (id: string) => orders.find((o) => o.id === id)!,
      listMine: async ({ statusFilter }: { statusFilter?: string }) => {
        const items = orders.filter((o) => o.status === statusFilter);
        return { items, page: 1, pageSize: 100, total: items.length };
      },
    },
    listSwaps: async () => [],
    make: (orderId: string, opts: SettleOptions) => (calls.push(orderId), make(orderId, opts)),
    // Like the real account: the accept goes out only if the caller still wants it.
    take: async (orderId: string, opts: SettleRun) => {
      if (opts.beforeAccept && !opts.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
      calls.push(orderId);
      return make(orderId, opts);
    },
  } as unknown as SelfCustodyAccount;
  return { acct, calls };
}

const noneLocked = async () => false;

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('one order that fails does not stop the others, and is tried again on the next poll', async () => {
  let failures = 0;
  const { acct, calls } = account([order('bad'), order('good')], async (id) => {
    if (id === 'bad' && failures++ < 2) throw new Error('venue unavailable');
    return settledOf(id);
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (e) => events.push(e) }, noneLocked);
  await until(() => events.filter((e) => e.type === 'settled').length === 2);
  await handle.stop();
  expect(events.filter((e) => e.type === 'error')).toEqual([
    { type: 'error', orderId: 'bad', error: new Error('venue unavailable') },
    { type: 'error', orderId: 'bad', error: new Error('venue unavailable') },
  ]);
  expect(events.filter((e) => e.type === 'settled').map((e) => (e as { orderId: string }).orderId).sort()).toEqual(['bad', 'good']);
  // A settled order is never worked on again, however many polls follow.
  expect(calls.filter((id) => id === 'good')).toEqual(['good']);
});

test('a listener that throws does not stop the loop', async () => {
  const { acct } = account([order('a'), order('b')], async (id) => settledOf(id));
  const seen: string[] = [];
  const handle = serve(acct, {
    reconcileMs: 5,
    onEvent: (e) => {
      if (e.type === 'settled') seen.push(e.orderId);
      throw new Error('listener bug');
    },
  }, noneLocked);
  await until(() => seen.length === 2);
  await handle.stop();
});

test('no more than `concurrency` steps at once', async () => {
  let running = 0;
  let peak = 0;
  const { acct } = account(['a', 'b', 'c', 'd', 'e'].map((id) => order(id)), async (id, opts) => {
    await (opts as SettleRun).gate!(async () => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
    });
    return settledOf(id);
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { concurrency: 2, reconcileMs: 3_600_000, onEvent: (e) => events.push(e) }, noneLocked);
  await until(() => events.filter((e) => e.type === 'settled').length === 5);
  await handle.stop();
  expect(peak).toBe(2);
});

test('a trade waiting on its counterparty holds no slot: 6 taken orders with concurrency 2 are all proposed at once', async () => {
  const proposed: string[] = [];
  let settle!: () => void;
  const settling = new Promise<void>((resolve) => (settle = resolve));
  const { acct } = account(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => order(id)), async (id, opts) => {
    await (opts as SettleRun).gate!(async () => void proposed.push(id)); // the proposal step
    await settling; // waiting on the taker and the venue, for as long as that takes
    return settledOf(id);
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { concurrency: 2, reconcileMs: 3_600_000, onEvent: (e) => events.push(e) }, noneLocked);
  await until(() => proposed.length === 6);
  expect(events).toEqual([]); // none settled yet
  settle();
  await until(() => events.filter((e) => e.type === 'settled').length === 6);
  await handle.stop();
});

test('stop() waits for the steps in flight, aborts their waits, and starts nothing new', async () => {
  let release!: () => void;
  const stepping = new Promise<void>((resolve) => (release = resolve));
  let signal: AbortSignal | undefined;
  let finished = false;
  const { acct, calls } = account([order('a')], async (_id, opts) => {
    signal = opts.signal;
    await stepping; // a step being signed
    finished = true;
    throw new Error('aborted while waiting for the taker'); // what make throws at its next wait
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (e) => events.push(e) }, noneLocked);
  await until(() => calls.length === 1);

  let stopped = false;
  const stopping = handle.stop().then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(signal?.aborted).toBe(true);
  expect(stopped).toBe(false);
  release();
  await stopping;
  expect(finished).toBe(true);
  // The abort is not an error to report, and no poll ran after stop.
  expect(events).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toEqual(['a']);
});

test('the caller’s AbortSignal stops the loop like stop()', async () => {
  const { acct, calls } = account([order('a', { status: 'open' })], async (id) => settledOf(id));
  const controller = new AbortController();
  serve(acct, { reconcileMs: 5, signal: controller.signal }, noneLocked);
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The maker's open order is waited on, never handed to make.
  expect(calls).toEqual([]);
});

test('orders serve does not drive are left alone: not DvP, an EVM leg, taken by another account', async () => {
  const { acct, calls } = account([
    order('htlc', { dvp: false }),
    order('evm', { targetNetwork: 'sepolia' }),
    order('theirs', { initiatorUserId: 'x', opponentUserId: 'y' }),
  ], async (id) => settledOf(id));
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (e) => events.push(e) }, noneLocked);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle.stop();
  expect(calls).toEqual([]);
  expect(events).toEqual([]);
});

const expiredLocked = Object.assign(new Error('expired'), { last: { status: 'dvp_expired' }, swapId: null, withdrawable: false });
test.each<[string, Partial<Order>, (id: string) => Promise<Settled>]>([
  ['not DvP', { dvp: false }, async (id) => settledOf(id)],
  ['terminal', { status: 'cancelled' }, async (id) => settledOf(id)],
  ['taken by another account', { initiatorUserId: 'x', opponentUserId: 'y' }, async (id) => settledOf(id)],
  ['settled', {}, async (id) => settledOf(id)],
  ['expired and not withdrawable', {}, async () => { throw expiredLocked; }],
])('finished orders (%s) are remembered up to a bound: past it the oldest is forgotten and read once more, the newest never', async (_, over, settle) => {
  const orders = Array.from({ length: DONE_LIMIT + 1 }, (_, i) => order(`o${i}`, over));
  const byId = new Map(orders.map((o) => [o.id, o]));
  const reads = new Map<string, number>();
  let polls = 0;
  const { acct } = account([], settle);
  Object.assign(acct.swap, {
    get: async (id: string) => (reads.set(id, (reads.get(id) ?? 0) + 1), byId.get(id)!),
    listMine: async ({ statusFilter, page = 1, pageSize = 100 }: { statusFilter?: string; page?: number; pageSize?: number }) => {
      if (statusFilter !== 'accepted') return { items: [], page, pageSize, total: 0 };
      if (page === 1) polls++;
      return { items: orders.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: orders.length };
    },
  });
  const handle = serve(acct, { reconcileMs: 1 }, noneLocked);
  await until(() => reads.size === orders.length);
  const after = polls;
  await until(() => polls >= after + 3);
  await handle.stop();
  expect(reads.get('o0')).toBe(2);
  expect(reads.get(`o${DONE_LIMIT}`)).toBe(1);
}, 30_000);

test('an expired swap is remembered only as long as its order: forgotten from done, a swap still locked is reported again', async () => {
  const orders = Array.from({ length: DONE_LIMIT + 1 }, (_, i) => order(`o${i}`, { status: 'cancelled', swapId: `s${i}` }));
  const byId = new Map(orders.map((o) => [o.id, o]));
  const reads = new Map<string, number>();
  const { acct } = account([], async (id) => settledOf(id));
  Object.assign(acct.swap, {
    get: async (id: string) => (reads.set(id, (reads.get(id) ?? 0) + 1), byId.get(id)!),
    listMine: async ({ statusFilter, page = 1, pageSize = 100 }: { statusFilter?: string; page?: number; pageSize?: number }) => {
      if (statusFilter !== 'accepted') return { items: [], page, pageSize, total: 0 };
      return { items: orders.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: orders.length };
    },
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 1, autoWithdraw: false, onEvent: (e) => events.push(e) }, async (swapId) => swapId === 's0');
  await until(() => (reads.get('o0') ?? 0) >= 2);
  await handle.stop();
  expect(events.filter((e) => e.type === 'expired').map((e) => (e as { swapId: string }).swapId)).toEqual(['s0', 's0']);
}, 30_000);

test('BUG-1637 an expired trade the loop was settling, forgotten from done, is reported again while still locked', async () => {
  const others = Array.from({ length: DONE_LIMIT }, (_, i) => order(`x${i}`, { status: 'cancelled', swapId: `t${i}` }));
  const reads = new Map<string, number>();
  const events: ServeEvent[] = [];
  const { acct } = account([], async () => {
    throw Object.assign(new Error('expired'), { last: { status: 'dvp_expired' }, swapId: 's0', withdrawable: false });
  });
  const o0 = () => ((reads.get('o0') ?? 0) <= 1 ? order('o0') : order('o0', { status: 'cancelled', swapId: 's0' }));
  Object.assign(acct.swap, {
    get: async (id: string) => (reads.set(id, (reads.get(id) ?? 0) + 1), id === 'o0' ? o0() : others.find((o) => o.id === id)!),
    listMine: async ({ statusFilter, page = 1, pageSize = 100 }: { statusFilter?: string; page?: number; pageSize?: number }) => {
      if (statusFilter !== 'accepted') return { items: [], page, pageSize, total: 0 };
      const first = !events.some((e) => e.type === 'expired');
      const items = first ? [order('o0')] : [...others, order('o0')];
      return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length };
    },
  });
  const handle = serve(acct, { reconcileMs: 1, autoWithdraw: false, onEvent: (e) => events.push(e) }, async (swapId) => swapId === 's0');
  await until(() => (reads.get('o0') ?? 0) >= 2);
  await new Promise((r) => setTimeout(r, 100));
  await handle.stop();
  expect(events.filter((e) => e.type === 'expired').map((e) => (e as { swapId: string }).swapId)).toEqual(['s0', 's0']);
}, 30_000);

/** Orders o0..o{n-1}, each expired (order cancelled, swap dvp_expired); listSwaps pages them newest first. */
function expiredAccount(n: number, lockedIds: Set<string>) {
  const orders = Array.from({ length: n }, (_, i) => order(`o${i}`, { status: 'cancelled', swapId: `s${i}` }));
  const withdrawn: string[] = [];
  const { acct } = account(orders, async (id) => settledOf(id));
  Object.assign(acct, {
    listSwaps: async ({ page = 1, pageSize = 20 }: { page?: number; pageSize?: number }) =>
      orders.slice((page - 1) * pageSize, page * pageSize).map((o) => ({ id: o.swapId, status: 'dvp_expired', orderId: o.id })),
    withdrawAllocation: async (swapId: string): Promise<Withdrawal> => {
      withdrawn.push(swapId);
      lockedIds.delete(swapId);
      return { swapId, withdrawn: ['counter'], gone: [], failed: [] };
    },
  });
  const locked = async (swapId: string) => lockedIds.has(swapId);
  return { acct, withdrawn, locked };
}

test('a locked expired swap older than the newest 100 is still found and withdrawn', async () => {
  const { acct, withdrawn, locked } = expiredAccount(250, new Set(['s120', 's240']));
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (e) => events.push(e) }, locked);
  await until(() => withdrawn.length === 2);
  await handle.stop();
  expect(withdrawn.sort()).toEqual(['s120', 's240']);
  expect(events.filter((e) => e.type === 'withdrawn').map((e) => (e as { swapId: string }).swapId).sort()).toEqual(['s120', 's240']);
});

test('an expired trade the poll finds still locked is reported as expired, once, with autoWithdraw off', async () => {
  const { acct, withdrawn, locked } = expiredAccount(3, new Set(['s1']));
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, autoWithdraw: false, onEvent: (e) => events.push(e) }, locked);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await handle.stop();
  expect(withdrawn).toEqual([]);
  expect(events).toEqual([{ type: 'expired', orderId: 'o1', swapId: 's1', error: expect.any(Error) }]);
});

test('with autoWithdraw on, the expired event found by the poll carries the withdrawal', async () => {
  const { acct, locked } = expiredAccount(3, new Set(['s2']));
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (e) => events.push(e) }, locked);
  await until(() => events.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle.stop();
  const withdrawal = { swapId: 's2', withdrawn: ['counter'], gone: [], failed: [] };
  expect(events).toEqual([
    { type: 'expired', orderId: 'o2', swapId: 's2', error: expect.any(Error), withdrawal },
    { type: 'withdrawn', orderId: 'o2', swapId: 's2', withdrawal },
  ]);
});

test('a newly taken order gets its proposal signed without waiting behind a restart’s expired backlog', async () => {
  // 250 expired swaps, all clean, each look a slow read: the first poll queues 200 of them at concurrency 1.
  const { acct } = expiredAccount(250, new Set());
  let looked = 0;
  const locked = async () => {
    looked++;
    await new Promise((resolve) => setTimeout(resolve, 2));
    return false;
  };
  const live = order('live', { status: 'accepted' });
  const get = acct.swap.get;
  acct.swap.get = async (id: string) => (id === 'live' ? live : get(id));
  let lookedAtProposal = -1;
  acct.make = async (id, opts) => {
    await (opts as SettleRun).gate!(async () => void (lookedAtProposal = looked)); // the proposal step
    return settledOf(id);
  };
  const handlers = new Map<string, (payload: unknown) => void>();
  const socket = { on: (event: string, handler: (payload: unknown) => void) => void handlers.set(event, handler), off: () => {} };
  const events: ServeEvent[] = [];
  const handle = serve(acct, { socket, concurrency: 1, reconcileMs: 3_600_000, onEvent: (e) => events.push(e) }, locked);
  await until(() => looked >= 3);
  handlers.get('order:updated')!(live);
  await until(() => events.some((e) => e.type === 'settled'));
  await handle.stop();
  // At most the look in hand when the order arrived, and one more between its look and its step — not the 200 queued.
  expect(lookedAtProposal).toBeLessThan(10);
});

test('under live load that never lets up, a locked expired swap is still withdrawn within a bounded number of steps', async () => {
  // Five expired swaps, the last one locked; three live trades signing step after step at concurrency 1,
  // so a live step is always waiting when a slot is released.
  const { acct, withdrawn, locked } = expiredAccount(5, new Set(['s4']));
  const live = ['l0', 'l1', 'l2'].map((id) => order(id));
  const get = acct.swap.get;
  acct.swap.get = async (id: string) => live.find((o) => o.id === id) ?? get(id);
  acct.swap.listMine = (async ({ statusFilter }: { statusFilter?: string }) => {
    const items = live.filter((o) => o.status === statusFilter);
    return { items, page: 1, pageSize: 100, total: items.length };
  }) as SelfCustodyAccount['swap']['listMine'];
  let steps = 0;
  acct.make = async (id, opts) => {
    while (!opts?.signal?.aborted && withdrawn.length === 0 && steps < 500) {
      await (opts as SettleRun).gate!(async () => {
        steps++;
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
    }
    return settledOf(id);
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, locked);
  await until(() => withdrawn.length === 1 || steps >= 500);
  await handle.stop();
  expect(withdrawn).toEqual(['s4']);
  // Five backlog looks, one per four released slots: about 20 live steps, never the whole load.
  expect(steps).toBeLessThan(40);
});

test('serve reads me() once per poll, not per look, and a changed party is seen on the next poll', async () => {
  // Each poll lists one more expired swap; the account's party changes between polls.
  const { acct, locked } = expiredAccount(4, new Set());
  let meCalls = 0;
  let polls = 0;
  acct.me = (async () => ({ id: 'me', partyId: `p${++meCalls}` })) as SelfCustodyAccount['me'];
  const listSwaps = acct.listSwaps;
  acct.listSwaps = (async () => (polls++, (await listSwaps({ pageSize: 100 })).slice(0, polls))) as SelfCustodyAccount['listSwaps'];
  const seen: string[] = [];
  const handle = serve(acct, { reconcileMs: 5 }, async (swapId, self) => (seen.push(`${swapId}:${self.partyId}`), locked(swapId)));
  await until(() => seen.length === 4);
  await handle.stop();
  expect(meCalls).toBeLessThanOrEqual(polls);
  // Each swap is looked at with the party read on the poll that first listed it.
  expect(seen).toEqual(['s0:p1', 's1:p2', 's2:p3', 's3:p4']);
});

test('untake before the accept is sent drops the take; after it has started it cannot', async () => {
  const theirs = order('theirs', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let accepted!: () => void;
  const started = new Promise<void>((r) => (accepted = r));
  const { acct, calls } = account([theirs], async (id) => (accepted(), new Promise<Settled>(() => undefined)));
  const get = acct.swap.get;
  let lookups = 0;
  (acct.swap as { get: (id: string) => Promise<Order> }).get = async (id) => (lookups++, await held, get(id));
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, noneLocked);
  handle.take('theirs');
  await until(() => lookups > 0);
  // The lookup is held: the accept has not been sent, so the untake wins (look re-reads the queue).
  expect(handle.untake('theirs')).toBe(true);
  expect(handle.mayBeTrade('theirs')).toBe(false);
  release();
  await new Promise((r) => setImmediate(r));
  expect(calls).toEqual([]);

  handle.take('theirs');
  await started;
  expect(calls).toEqual(['theirs']);
  expect(handle.untake('theirs')).toBe(false);
  // In flight: the venue may yet claim the order for it.
  expect(handle.mayBeTrade('theirs')).toBe(true);
  void handle.stop();
});

test('BUG-1637 a definitively refused take stays idle until an explicit retry', async () => {
  const theirs = order('flaky', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let attempts = 0;
  const events: ServeEvent[] = [];
  const { acct, calls } = account([theirs], async (_id, opts) => {
    attempts++;
    // A 4xx: the venue's word that the accept did not happen.
    (opts as SettleRun).onAcceptRefused?.(false);
    throw new Error('400');
  });
  const handle = serve(acct, { concurrency: 1, reconcileMs: 5, onEvent: (e) => events.push(e) }, noneLocked);
  handle.take('flaky');
  await until(() => attempts >= 1);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
  expect(attempts).toBe(1);
  handle.take('flaky');
  await until(() => attempts === 2);
  expect(handle.untake('flaky')).toBe(true);
  expect(handle.mayBeTrade('flaky')).toBe(false);
  const before = calls.length;
  await new Promise((r) => setTimeout(r, 30));
  expect(calls.length).toBe(before);
  await handle.stop();
});

test('BUG-1637 a refused take costs no reads on later polls until an explicit retry', async () => {
  const theirs = order('refused', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let attempts = 0;
  const { acct } = account([theirs], async (_id, opts) => {
    attempts++;
    (opts as SettleRun).onAcceptRefused?.(false);
    throw new Error('400');
  });
  const get = acct.swap.get;
  let reads = 0;
  (acct.swap as { get: (id: string) => Promise<Order> }).get = async (id) => (reads++, get(id));
  const handle = serve(acct, { concurrency: 1, reconcileMs: 5 }, noneLocked);
  try {
    handle.take('refused');
    await until(() => attempts === 1);
    await new Promise((r) => setTimeout(r, 10));
    const readsAfterRefusal = reads;
    await new Promise((r) => setTimeout(r, 50));
    expect(reads).toBe(readsAfterRefusal);
  } finally {
    await handle.stop();
  }
});

test('BUG-1637 a refused accept of a take this account accepted on an earlier run does not park it: the next poll drives it on', async () => {
  const theirs = order('resumed', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let runs = 0;
  const { acct } = account([theirs], async () => {
    throw new Error('unused');
  });
  (acct as unknown as { take: (id: string, o: SettleRun) => Promise<Settled> }).take = async (_id, o) => {
    runs++;
    // First run: the account finds its accept from an earlier run (none sent now), and a later step fails.
    if (runs === 1) {
      o.onAccepted?.();
      throw new Error('allocate failed');
    }
    // A lagging read shows the order open, so the accept goes out again and the venue refuses it for good.
    if (o.beforeAccept && !o.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
    o.onAcceptRefused?.(false);
    throw new Error('400 order is not open');
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 5 }, noneLocked);
  try {
    handle.take('resumed');
    await until(() => runs >= 3);
    expect(handle.mayBeTrade('resumed')).toBe(true);
  } finally {
    await handle.stop();
  }
});

test('BUG-1637 a take accepted here that another account ends up with is forgotten: not queued, never a trade', async () => {
  const theirs = order('lost', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  const { acct } = account([theirs], async () => {
    throw new Error('unused');
  });
  (acct as unknown as { take: (id: string, o: SettleRun) => Promise<Settled> }).take = async (_id, o) => {
    if (o.beforeAccept && !o.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
    o.onAccepted?.();
    throw new Error('allocate failed');
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 5 }, noneLocked);
  try {
    handle.take('lost');
    await until(() => handle.mayBeTrade('lost'));
    Object.assign(theirs, { status: 'accepted', opponentUserId: 'other' });
    await until(() => !handle.mayBeTrade('lost'));
    expect(handle.untake('lost')).toBe(false);
  } finally {
    await handle.stop();
  }
});

test('BUG-1637 retries a retryable take on the next reconcile without an explicit take', async () => {
  const theirs = order('temporary', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let attempts = 0;
  const { acct } = account([theirs], async (id, opts) => {
    if (++attempts === 1) {
      (opts as SettleRun).onAcceptRefused?.(true);
      throw new Error('429');
    }
    return settledOf(id);
  });
  const events: ServeEvent[] = [];
  const handle = serve(acct, { reconcileMs: 5, onEvent: (event) => events.push(event) }, noneLocked);
  try {
    handle.take(theirs.id);
    await until(() => events.some((event) => event.type === 'settled'));
    expect(attempts).toBe(2);
  } finally {
    await handle.stop();
  }
});

test('a take accepted on an earlier run stays a trade: a failed later step does not make it untakeable', async () => {
  const theirs = order('mine', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let runs = 0;
  const { acct } = account([theirs], async () => {
    throw new Error('unused');
  });
  (acct as unknown as { take: (id: string, o: SettleRun) => Promise<Settled> }).take = async (_id, o) => {
    runs++;
    if (o.beforeAccept && !o.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
    o.onAccepted?.();
    // The accept went through; a later DvP step fails.
    throw new Error('allocate failed');
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, noneLocked);
  handle.take('mine');
  await until(() => runs >= 1);
  await new Promise((r) => setImmediate(r));
  expect(handle.untake('mine')).toBe(false);
  expect(handle.mayBeTrade('mine')).toBe(true);
  await handle.stop();
});

test('a take accepted in this run stays a trade after a later accept is refused: untake cannot drop it (V3, CAN-2833)', async () => {
  const theirs = order('ours', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let runs = 0;
  const { acct } = account([theirs], async () => {
    throw new Error('unused');
  });
  (acct as unknown as { take: (id: string, o: SettleRun) => Promise<Settled> }).take = async (_id, o) => {
    runs++;
    if (o.beforeAccept && !o.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
    o.onAccepted?.();
    // A retried accept is refused because the first one already took the order: no longer in flight, but a trade.
    o.onAcceptRefused?.();
    throw new Error('409');
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, noneLocked);
  try {
    handle.take('ours');
    await until(() => runs >= 1);
    await new Promise((r) => setImmediate(r));
    expect(handle.untake('ours')).toBe(false);
    expect(handle.mayBeTrade('ours')).toBe(true);
  } finally {
    await handle.stop();
  }
});

test('untake of a take this loop never queued reports it may be a trade', () => {
  const { acct } = account([], async () => { throw new Error('unused'); });
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, noneLocked);
  expect(handle.untake('unknown')).toBe(false);
  // It speaks for this loop's accepts only: it sent none.
  expect(handle.mayBeTrade('unknown')).toBe(false);
  void handle.stop();
});

test('a take whose accept answer was lost stays in flight: untake reports it may be a trade', async () => {
  const theirs = order('lost', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let attempts = 0;
  const { acct } = account([theirs], async () => {
    attempts++;
    throw new TypeError('fetch failed');
  });
  const handle = serve(acct, { concurrency: 1, reconcileMs: 3_600_000 }, noneLocked);
  handle.take('lost');
  await until(() => attempts >= 1);
  await new Promise((r) => setImmediate(r));
  expect(handle.untake('lost')).toBe(false);
  // The handler is over, yet the lost accept may still be claimed by the venue.
  expect(handle.mayBeTrade('lost')).toBe(true);
  await handle.stop();
});

test('a refusal after an earlier accept with an unknown outcome keeps the take in flight', async () => {
  const theirs = order('twice', { status: 'open', initiatorUserId: 'them', opponentUserId: null as never });
  let runs = 0;
  const { acct } = account([theirs], async () => {
    throw new Error('unused');
  });
  (acct as unknown as { take: (id: string, o: SettleRun) => Promise<Settled> }).take = async (_id, o) => {
    runs++;
    if (o.beforeAccept && !o.beforeAccept()) throw Object.assign(new Error('called off'), { name: 'TakeCancelledError' });
    // First attempt: the answer is lost. Second: the venue says 400, because the first one already took the order.
    if (runs > 1) o.onAcceptRefused?.(false);
    throw runs === 1 ? new TypeError('fetch failed') : new Error('400 order is not open');
  };
  const handle = serve(acct, { concurrency: 1, reconcileMs: 5 }, noneLocked);
  handle.take('twice');
  // BUG-1637: not marked refused either, so the next reconcile sends the accept again.
  await until(() => runs >= 3);
  await new Promise((r) => setImmediate(r));
  expect(handle.untake('twice')).toBe(false);
  expect(handle.mayBeTrade('twice')).toBe(true);
  await handle.stop();
});

describe('BUG-1923 stop() covers the poll: nothing is read or signed after it, and it waits for the poll in flight', () => {
  const transfer = (transferId: string) => ({ transferId, executeBefore: '' }) as unknown as IncomingTransfer;

  test('an already aborted signal runs no poll: no read, no incoming accept', async () => {
    const reads: string[] = [];
    const { acct } = account([order('a')], async (id) => settledOf(id));
    Object.assign(acct.swap, { listMine: async () => (reads.push('listMine'), { items: [], page: 1, pageSize: 100, total: 0 }) });
    Object.assign(acct, { acceptIncoming: async () => (reads.push('acceptIncoming'), { accepted: [], failed: [] }) });
    const events: ServeEvent[] = [];
    const handle = serve(acct, { reconcileMs: 5, acceptIncoming: true, signal: AbortSignal.abort(), onEvent: (e) => events.push(e) }, noneLocked);
    await handle.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toEqual([]);
    expect(events).toEqual([]);
  });

  test('stop() during the poll’s reads waits for that poll, which then accepts no incoming transfer', async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    let listing = false;
    const calls: string[] = [];
    const { acct } = account([], async (id) => settledOf(id));
    Object.assign(acct.swap, { listMine: async ({ statusFilter }: { statusFilter: string }) => {
      calls.push(`listMine:${statusFilter}`);
      listing = true;
      await reading;
      return { items: [], page: 1, pageSize: 100, total: 0 };
    } });
    Object.assign(acct, {
      listSwaps: async () => (calls.push('listSwaps'), []),
      acceptIncoming: async () => (calls.push('acceptIncoming'), { accepted: [transfer('t1')], failed: [] }),
    });
    const events: ServeEvent[] = [];
    const handle = serve(acct, { reconcileMs: 5, acceptIncoming: true, onEvent: (e) => events.push(e) }, noneLocked);
    await until(() => listing);

    let stopped = false;
    const stopping = handle.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual(['listMine:accepted']);
    expect(events).toEqual([]);
  });

  test('stop() during a later, timer-started poll waits for it, and that poll accepts no incoming transfer', async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    let polls = 0;
    let accepts = 0;
    const { acct } = account([], async (id) => settledOf(id));
    Object.assign(acct, {
      listSwaps: async () => {
        if (++polls === 2) await reading;
        return [];
      },
      acceptIncoming: async () => (accepts++, { accepted: [], failed: [] }),
    });
    const handle = serve(acct, { reconcileMs: 5, acceptIncoming: true }, noneLocked);
    await until(() => polls === 2);
    let stopped = false;
    const stopping = handle.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(accepts).toBe(1);
    expect(polls).toBe(2);
  });

  test.each([
    ['the operator’s filter keeps only what it accepts', (t: IncomingTransfer) => t.transferId !== 't2', ['t1']],
    ['`true` accepts every transfer', true, ['t1', 't2']],
  ] as const)('acceptIncoming while running: %s', async (_name, acceptIncoming, expected) => {
    const { acct } = account([], async (id) => settledOf(id));
    Object.assign(acct, { acceptIncoming: async (wanted: (t: IncomingTransfer) => boolean) => (
      { accepted: [transfer('t1'), transfer('t2')].filter(wanted), failed: [] }) });
    const events: ServeEvent[] = [];
    const handle = serve(acct, { reconcileMs: 3_600_000, acceptIncoming, onEvent: (e) => events.push(e) }, noneLocked);
    await until(() => events.length > 0);
    await handle.stop();
    expect(events).toEqual(expected.map((id) => ({ type: 'accepted', transfer: transfer(id) })));
  });

  test('stop() during the newest expired page reads no older page', async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    const pages: Array<number | undefined> = [];
    const { acct } = account([], async (id) => settledOf(id));
    Object.assign(acct, { listSwaps: async ({ page }: { page?: number }) => {
      pages.push(page);
      await reading;
      return Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, orderId: null }));
    } });
    const handle = serve(acct, { reconcileMs: 5 }, noneLocked);
    await until(() => pages.length === 1);
    const stopping = handle.stop();
    release();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pages).toEqual([undefined]);
  });

  test('stop() in the middle of acceptIncoming signs no further transfer, and resolves only after the call', async () => {
    const signed: string[] = [];
    let handle!: ReturnType<typeof serve>;
    let stopping: Promise<void> | undefined;
    let stopped = false;
    let stoppedBeforeCallEnded: boolean | undefined;
    const { acct } = account([], async (id) => settledOf(id));
    Object.assign(acct, { acceptIncoming: async (wanted: (t: IncomingTransfer) => boolean) => {
      const accepted: IncomingTransfer[] = [];
      for (const t of [transfer('t1'), transfer('t2')]) {
        if (!wanted(t)) continue;
        signed.push(t.transferId);
        accepted.push(t);
        stopping ??= handle.stop().then(() => void (stopped = true));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      stoppedBeforeCallEnded = stopped;
      return { accepted, failed: [] };
    } });
    const events: ServeEvent[] = [];
    handle = serve(acct, { reconcileMs: 5, acceptIncoming: () => true, onEvent: (e) => events.push(e) }, noneLocked);
    await until(() => stopping !== undefined);
    await stopping;
    expect(signed).toEqual(['t1']);
    expect(stoppedBeforeCallEnded).toBe(false);
    // What was signed before the stop is still reported, before stop() resolves.
    expect(events).toEqual([{ type: 'accepted', transfer: transfer('t1') }]);
  });

  test('stop() called synchronously from a timer-started poll’s first read waits for that poll', async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    let polls = 0;
    let handle!: ReturnType<typeof serve>;
    let stopping: Promise<unknown> | undefined;
    let stopped = false;
    const { acct } = account([], async (id) => settledOf(id));
    // Two reads (accepted, swap_created) per poll: the third is the first, synchronous step of the timer's poll.
    Object.assign(acct.swap, { listMine: async () => {
      if (++polls === 3) {
        stopping = handle.stop().then(() => (stopped = true));
        await reading;
      }
      return { items: [], page: 1, pageSize: 100, total: 0 };
    } });
    handle = serve(acct, { reconcileMs: 5 }, noneLocked);
    await until(() => stopping !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
  });

  test('stop() called synchronously from a handler’s first read waits for that handler', async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => (release = resolve));
    let handle!: ReturnType<typeof serve>;
    let stopping: Promise<unknown> | undefined;
    let stopped = false;
    const { acct } = account([order('a')], async (id) => settledOf(id));
    Object.assign(acct.swap, { get: async (id: string) => {
      stopping ??= handle.stop().then(() => (stopped = true));
      await reading;
      return order(id);
    } });
    handle = serve(acct, { reconcileMs: 3_600_000 }, noneLocked);
    handle.take('a');
    await until(() => stopping !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
  });

  test('stop() takes its listener off the caller’s signal', async () => {
    const controller = new AbortController();
    const added = jest.spyOn(controller.signal, 'addEventListener');
    const removed = jest.spyOn(controller.signal, 'removeEventListener');
    const { acct } = account([], async (id) => settledOf(id));
    const handle = serve(acct, { reconcileMs: 3_600_000, signal: controller.signal }, noneLocked);
    await handle.stop();
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0]![1]);
  });
});
