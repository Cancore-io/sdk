import type { Hex } from '@cancore/contracts';
import { createRecordingLogger, FakeChain } from '../testing';
import { ChainClient } from './client';
import { RouterEventWatcher, type RouterEventUpdate } from './events';

const ROUTER: Hex = '0x3333333333333333333333333333333333333333';
const OTHER: Hex = '0x4444444444444444444444444444444444444444';
const A: Hex = `0x${'aa'.repeat(32)}`;
const B: Hex = `0x${'bb'.repeat(32)}`;
const FILLER: Hex = '0x2222222222222222222222222222222222222222';
const RECIPIENT: Hex = `0x${'00'.repeat(12)}${'0b'.repeat(20)}`;

const ORDER = {
  user: '0x1111111111111111111111111111111111111111',
  originChainId: 1n,
  inputToken: '0x0000000000000000000000000000000000000056',
  inputAmount: 105n,
  destination: `0x${'00'.repeat(31)}38`,
  outputAsset: `0x${'00'.repeat(12)}${'0a'.repeat(20)}`,
  minReceived: 99n,
  recipient: RECIPIENT,
  createdAt: 1_790_000_000n,
  fillDeadline: 1_790_000_600n,
  feeBps: 500n,
  fillerId: `0x${'f1'.repeat(32)}`,
};

const FILLER_ID: Hex = `0x${'f1'.repeat(32)}`;
const REPAY_TO: Hex = `0x${'00'.repeat(12)}${'0c'.repeat(20)}`;

const filled = (orderHash: Hex) => ({
  orderHash, fillerId: FILLER_ID, deliveryKey: FILLER, repayTo: REPAY_TO, received: 99n, recipient: RECIPIENT, filledAt: 1_790_000_100n, attempt: 0n,
});

function setup(confirmations = 3, retentionBlocks?: bigint, maxRange?: bigint) {
  const chain = new FakeChain(1n);
  chain.head = 100n;
  const updates: RouterEventUpdate[] = [];
  const watcher = new RouterEventWatcher({
    client: new ChainClient({ chain: 'eip155:1', endpoints: [chain], maxHeadLagBlocks: 5, logger: createRecordingLogger() }),
    router: ROUTER,
    confirmations,
    fromBlock: 90n,
    ...(maxRange !== undefined ? { maxRange } : {}),
    onUpdate: (u) => void updates.push(u),
    logger: createRecordingLogger(),
    ...(retentionBlocks !== undefined ? { retentionBlocks } : {}),
  });
  const seen = () => updates.map((u) => `${u.kind} ${u.log.name} ${u.log.orderHash.slice(0, 4)} @${u.log.blockNumber}`);
  return { chain, watcher, updates, seen };
}

describe('router events are reported once confirmed, in chain order', () => {
  test('Opened → Filled → Settled, each once, only after `confirmations` blocks', async () => {
    const { chain, watcher, seen, updates } = setup(3);
    chain.emit(ROUTER, 'IntentOpened', { orderHash: A, order: ORDER, refundAfter: 1_790_003_600n, blockNumber: 95n }, 95n);
    chain.emit(ROUTER, 'Filled', filled(A), 97n);
    chain.emit(ROUTER, 'Settled', { orderHash: A, fillerId: FILLER_ID, repayTo: REPAY_TO, payout: 100n, fee: 5n }, 99n);
    await watcher.poll();
    expect(seen()).toEqual(['added IntentOpened 0xaa @95', 'added Filled 0xaa @97']);
    await watcher.poll();
    expect(seen()).toHaveLength(2);
    chain.mine(1n);
    await watcher.poll();
    expect(seen()).toEqual(['added IntentOpened 0xaa @95', 'added Filled 0xaa @97', 'added Settled 0xaa @99']);
    expect(updates[0]!.log.args.order).toMatchObject({ inputAmount: 105n, feeBps: 500n });
    expect(watcher.cursor).toBe(100n);
  });

  test('logs of another address and logs flagged removed by the node are ignored', async () => {
    const { chain, watcher, seen, updates } = setup(0);
    chain.emit(OTHER, 'Filled', filled(A), 95n);
    const original = chain.request.bind(chain);
    chain.request = (async (request) => {
      const result = await original(request);
      if (request.method !== 'eth_getLogs') return result;
      return [...(result as object[]), { ...(result as Array<Record<string, unknown>>)[0], removed: true, address: ROUTER }];
    }) as typeof chain.request;
    chain.emit(ROUTER, 'Refunded', { orderHash: B, recipient: FILLER, amount: 105n }, 96n);
    await watcher.poll();
    expect(seen()).toEqual(['added Refunded 0xbb @96']);
    expect(updates[0]!.log.args).toMatchObject({ orderHash: B, recipient: FILLER, amount: 105n });
  });
});

describe('reorgs never produce a false or a duplicate event', () => {
  test('a reorg shallower than `confirmations`: the replaced log is never reported', async () => {
    const { chain, watcher, seen } = setup(4);
    chain.emit(ROUTER, 'Filled', filled(A), 99n);
    await watcher.poll();
    expect(seen()).toEqual([]);
    chain.reorg(99n).mine(5n);
    await watcher.poll();
    expect(seen()).toEqual([]);
  });

  test('BUG-1626 rewinds across chunks before reporting logs on the replacement fork', async () => {
    const { chain, watcher, seen } = setup(0, 100n, 5n);
    chain.emit(ROUTER, 'Filled', filled(A), 92n);
    const original = chain.request.bind(chain);
    let reads = 0;
    chain.request = (async (request) => {
      if (request.method === 'eth_getLogs' && ++reads === 2) {
        chain.reorg(92n);
        chain.emit(ROUTER, 'Filled', filled(A), 93n);
        chain.emit(ROUTER, 'Filled', filled(B), 96n);
      }
      return original(request);
    }) as typeof chain.request;

    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @92', 'removed Filled 0xaa @92']);

    await watcher.poll();
    await watcher.poll();
    expect(seen()).toEqual([
      'added Filled 0xaa @92',
      'removed Filled 0xaa @92',
      'added Filled 0xaa @93',
      'added Filled 0xbb @96',
    ]);
  });

  test('a deeper reorg: the reported Filled is removed, its re-inclusion reported once', async () => {
    const { chain, watcher, seen } = setup(3);
    chain.emit(ROUTER, 'Filled', filled(A), 97n);
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @97']);

    chain.reorg(96n);
    chain.emit(ROUTER, 'Filled', filled(A), 98n);
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @97', 'removed Filled 0xaa @97', 'added Filled 0xaa @98']);

    chain.mine(3n);
    await watcher.poll();
    await watcher.poll();
    expect(seen()).toHaveLength(3);
  });

  test('a reorg that drops the log for good: removed, nothing re-added', async () => {
    const { chain, watcher, seen } = setup(2);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    chain.emit(ROUTER, 'Filled', filled(B), 92n);
    await watcher.poll();
    chain.reorg(94n).mine(1n);
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xbb @92', 'added Filled 0xaa @95', 'removed Filled 0xaa @95']);
  });

  test('a reorg under the last scanned block alone (no reported log in it) rescans without duplicates', async () => {
    const { chain, watcher, seen } = setup(2);
    chain.emit(ROUTER, 'IntentOpened', { orderHash: A, order: ORDER, refundAfter: 1n, blockNumber: 91n }, 91n);
    await watcher.poll();
    chain.reorg(98n);
    chain.emit(ROUTER, 'Filled', filled(A), 98n);
    chain.mine(1n);
    await watcher.poll();
    expect(seen()).toEqual(['added IntentOpened 0xaa @91', 'added Filled 0xaa @98']);
  });

  test('a log whose block hash is not the canonical one (another endpoint, another fork) is not reported until it is', async () => {
    const { chain, watcher, seen } = setup(0);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const original = chain.request.bind(chain);
    let stale = true;
    chain.request = (async (request) => {
      const result = await original(request);
      if (request.method !== 'eth_getLogs' || !stale) return result;
      return (result as Array<Record<string, unknown>>).map((l) => ({ ...l, blockHash: `0x${'ee'.repeat(32)}` }));
    }) as typeof chain.request;
    await watcher.poll();
    expect(seen()).toEqual([]);
    expect(watcher.cursor).toBe(90n);
    stale = false;
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });

  test('a reorg rewinds no further than the logs it still remembers: a forgotten log is not reported twice', async () => {
    // retention 5: after the first round (cursor 101) logs below block 96 are forgotten.
    const { chain, watcher, seen } = setup(0, 5n);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
    chain.reorg(100n);
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });

  test('logs that stay off the canonical chain round after round fail the poll instead of stalling it silently', async () => {
    const { chain, watcher } = setup(0);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const original = chain.request.bind(chain);
    chain.request = (async (request) => {
      const result = await original(request);
      if (request.method !== 'eth_getLogs') return result;
      return (result as Array<Record<string, unknown>>).map((l) => ({ ...l, blockHash: `0x${'ee'.repeat(32)}` }));
    }) as typeof chain.request;
    for (let i = 1; i < 5; i++) await expect(watcher.poll()).resolves.toBeUndefined();
    await expect(watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed' });
  });

  test('concurrent polls run one round', async () => {
    const { chain, watcher, seen } = setup(0);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    await Promise.all([watcher.poll(), watcher.poll(), watcher.poll()]);
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });
});

describe('BUG-1907 no router event is lost or reported early', () => {
  function watch(endpoints: ConstructorParameters<typeof ChainClient>[0]['endpoints'], options: { confirmations: number; fromBlock?: bigint; maxRange?: bigint; retentionBlocks?: bigint }) {
    const updates: RouterEventUpdate[] = [];
    const client = new ChainClient({ chain: 'eip155:1', endpoints, maxHeadLagBlocks: 5, logger: createRecordingLogger(), sleep: async () => {} });
    const watcher = new RouterEventWatcher({ client, router: ROUTER, fromBlock: 90n, onUpdate: (u) => void updates.push(u), logger: createRecordingLogger(), ...options });
    return { watcher, seen: () => updates.map((u) => `${u.kind} ${u.log.name} ${u.log.orderHash.slice(0, 4)} @${u.log.blockNumber}`) };
  }

  test('a backup endpoint behind the scanned range never answers its logs: the range waits for an endpoint that has it', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 98n);
    const primary = chain.endpoint({ label: 'primary' });
    const backup = chain.endpoint({ label: 'backup', headLag: 3n });
    let primaryLogsDown = true;
    const original = primary.request.bind(primary);
    primary.request = (async (request) => {
      if (request.method === 'eth_getLogs' && primaryLogsDown) throw new Error('primary: eth_getLogs timed out');
      return original(request);
    }) as typeof primary.request;
    const { watcher, seen } = watch([primary, backup], { confirmations: 3 });

    await expect(watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'unavailable' });
    expect(watcher.cursor).toBe(90n);
    expect(backup.calls.filter((c) => c.method === 'eth_getLogs')).toEqual([]);
    primaryLogsDown = false;
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @98']);
  });

  test('a reorg between the logs and the header of one read reads the range again, on the new fork', async () => {
    const chain = new FakeChain(1n);
    const original = chain.request.bind(chain);
    let reads = 0;
    chain.request = (async (request) => {
      const result = await original(request);
      if (request.method === 'eth_getLogs' && ++reads === 1) {
        chain.reorg(96n);
        chain.emit(ROUTER, 'Filled', filled(A), 97n);
      }
      return result;
    }) as typeof chain.request;
    const { watcher, seen } = watch([chain], { confirmations: 3 });
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @97']);
    expect(watcher.cursor).toBe(99n);
  });

  test('maxRange above retentionBlocks: a reorg found in a later chunk never removes a log it does not rescan', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 91n);
    const original = chain.request.bind(chain);
    let reorged = false;
    chain.request = (async (request) => {
      if (!reorged && request.method === 'eth_getBlockByNumber' && request.params?.[0] === '0x64') {
        reorged = true;
        chain.reorg(91n);
        chain.emit(ROUTER, 'Filled', filled(A), 92n);
      }
      return original(request);
    }) as typeof chain.request;
    const { watcher, seen } = watch([chain], { confirmations: 0, maxRange: 10n, retentionBlocks: 5n });
    await watcher.poll();
    await watcher.poll();
    // Block 91 is below retention once the first chunk is done: the reorg under it is out of reach, so neither a removal nor a re-add.
    expect(seen()).toEqual(['added Filled 0xaa @91']);
  });

  test('a log outside the requested range fails the read instead of being reported without its confirmations', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 99n);
    const original = chain.request.bind(chain);
    chain.request = (async (request) => {
      if (request.method !== 'eth_getLogs') return original(request);
      return original({ method: 'eth_getLogs', params: [{ ...(request.params![0] as object), toBlock: 'latest' }] });
    }) as typeof chain.request;
    const { watcher, seen } = watch([chain], { confirmations: 3 });
    await expect(watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed', message: expect.stringContaining('eth_getLogs 90..98 returned a log of block 99') });
    expect(seen()).toEqual([]);
  });

  test('a log below the requested range (an endpoint that ignores fromBlock) fails the read instead of being reported again', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 100n);
    const { watcher, seen } = watch([chain], { confirmations: 0 });
    await watcher.poll();
    chain.mine(1n);
    const original = chain.request.bind(chain);
    chain.request = (async (request) => {
      if (request.method !== 'eth_getLogs') return original(request);
      return original({ method: 'eth_getLogs', params: [{ ...(request.params![0] as object), fromBlock: '0x0' }] });
    }) as typeof chain.request;
    await expect(watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed', message: expect.stringContaining('eth_getLogs 101..101 returned a log of block 100') });
    expect(seen()).toEqual(['added Filled 0xaa @100']);
  });

  test('a null entry in eth_getLogs fails over to an endpoint that answers logs, not a raw TypeError', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const broken = chain.endpoint({ label: 'broken' });
    const original = broken.request.bind(broken);
    broken.request = (async (request) => (request.method === 'eth_getLogs' ? [null] : original(request))) as typeof broken.request;
    await expect(watch([broken], { confirmations: 0 }).watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed' });
    const { watcher, seen } = watch([broken, chain.endpoint({ label: 'sound' })], { confirmations: 0 });
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });

  test('maxRange below 1 is refused at construction; 1 scans one block per read', async () => {
    expect(() => watch([new FakeChain(1n)], { confirmations: 0, maxRange: 0n })).toThrow(TypeError);
    expect(() => watch([new FakeChain(1n)], { confirmations: 0, maxRange: -1n })).toThrow(TypeError);
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const { watcher, seen } = watch([chain], { confirmations: 0, maxRange: 1n });
    await watcher.poll();
    const ranges = chain.calls.filter((c) => c.method === 'eth_getLogs').map((c) => c.params![0] as { fromBlock: string; toBlock: string });
    expect(ranges).toHaveLength(11);
    expect(ranges.every((r) => r.fromBlock === r.toBlock)).toBe(true);
    expect(seen()).toEqual(['added Filled 0xaa @95']);
    expect(watcher.cursor).toBe(101n);
  });

  test('an eth_getLogs answer that is not a list is malformed: the cursor stays, a sound endpoint is asked', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const broken = chain.endpoint({ label: 'broken' });
    const original = broken.request.bind(broken);
    broken.request = (async (request) => (request.method === 'eth_getLogs' ? '' : original(request))) as typeof broken.request;
    const alone = watch([broken], { confirmations: 0 });
    await expect(alone.watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed' });
    expect(alone.watcher.cursor).toBe(90n);
    const { watcher, seen } = watch([broken, chain.endpoint({ label: 'sound' })], { confirmations: 0 });
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });

  test('lastScanned is the header the logs were read with: a reorg of `to` right after the read is found by the next poll', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 97n);
    const original = chain.request.bind(chain);
    let headerReads = 0;
    chain.request = (async (request) => {
      const result = await original(request);
      if (request.method === 'eth_getBlockByNumber' && request.params?.[0] === '0x64' && ++headerReads === 2) {
        chain.reorg(100n);
        chain.emit(ROUTER, 'Filled', filled(B), 100n);
      }
      return result;
    }) as typeof chain.request;
    const { watcher, seen } = watch([chain], { confirmations: 0 });
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @97']);
    await watcher.poll();
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @97', 'added Filled 0xbb @100']);
  });

  test('a log without a block number fails over to a sound endpoint; alone it is malformed', async () => {
    const chain = new FakeChain(1n);
    chain.emit(ROUTER, 'Filled', filled(A), 95n);
    const broken = chain.endpoint({ label: 'broken' });
    const original = broken.request.bind(broken);
    broken.request = (async (request) => {
      const result = await original(request);
      return request.method === 'eth_getLogs' ? (result as Array<Record<string, unknown>>).map((l) => ({ ...l, blockNumber: 'zz' })) : result;
    }) as typeof broken.request;
    await expect(watch([broken], { confirmations: 0 }).watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'malformed' });
    const { watcher, seen } = watch([broken, chain.endpoint({ label: 'sound' })], { confirmations: 0 });
    await watcher.poll();
    expect(seen()).toEqual(['added Filled 0xaa @95']);
  });

  test('one endpoint malformed and another timing out is unavailable, not malformed', async () => {
    const chain = new FakeChain(1n);
    const broken = chain.endpoint({ label: 'broken' });
    const original = broken.request.bind(broken);
    broken.request = (async (request) => (request.method === 'eth_getLogs' ? '' : original(request))) as typeof broken.request;
    const timingOut = chain.endpoint({ label: 'timing-out', failing: ['eth_getLogs'] });
    const { watcher } = watch([broken, timingOut], { confirmations: 0 });
    await expect(watcher.poll()).rejects.toMatchObject({ name: 'ChainReadError', reason: 'unavailable' });
    expect(watcher.cursor).toBe(90n);
  });
});
