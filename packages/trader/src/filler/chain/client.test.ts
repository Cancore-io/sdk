import type { Hex } from '@cancore/contracts';
import { createRecordingLogger, FakeChain, FakeEvmRpc } from '../testing';
import { ChainClient, ChainReadError } from './client';
import { RouterReader, INTENT_STATUS } from './router';

const ROUTER: Hex = '0x3333333333333333333333333333333333333333';
const ORDER_HASH: Hex = `0x${'ab'.repeat(32)}`;

const client = (
  endpoints: ConstructorParameters<typeof ChainClient>[0]['endpoints'],
  maxHeadLagBlocks = 5,
  chain: `eip155:${string}` = 'eip155:1',
) => new ChainClient({ chain, endpoints, maxHeadLagBlocks, logger: createRecordingLogger(), sleep: async () => {} });

const rejection = async (promise: Promise<unknown>): Promise<ChainReadError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ChainReadError);
    return error as ChainReadError;
  }
  throw new Error('expected a ChainReadError');
};

/** The block tags `eth_call` was sent with. */
/** The heights of the blocks `eth_call` was pinned to (by hash, EIP-1898). */
/** A header any block-number lookup gets from a scripted endpoint. */
const HEADER = { number: '0x64', hash: `0x${'aa'.repeat(32)}`, parentHash: `0x${'bb'.repeat(32)}` };

const callBlocks = (chain: FakeChain, calls: ReadonlyArray<{ method: string; params?: readonly unknown[] }>) =>
  calls.filter((c) => c.method === 'eth_call').map((c) => chain.numberOfHash((c.params![1] as { blockHash: string }).blockHash));

describe('eth_chainId is checked against the configured CAIP-2 id before any read (C-1)', () => {
  test('one endpoint on another chain: a typed refusal, and no read is made', async () => {
    const chain = new FakeChain(1n);
    const wrong = chain.endpoint({ label: 'wrong', chainId: 56n });
    const error = await rejection(new RouterReader('eip155:1', ROUTER, client([wrong])).intents(ORDER_HASH));
    expect(error.reason).toBe('wrong-chain');
    expect(error.chain).toBe('eip155:1');
    expect(wrong.calls.map((c) => c.method)).toEqual(['eth_chainId']);
  });

  test('the first endpoint on another chain is never used again; the second serves', async () => {
    const chain = new FakeChain(1n);
    chain.router(ROUTER).openIntent(ORDER_HASH, { refundAfter: 2_000n, openedAt: 1_000n });
    const wrong = chain.endpoint({ label: 'wrong', chainId: 56n });
    const right = chain.endpoint({ label: 'right' });
    const reader = new RouterReader('eip155:1', ROUTER, client([wrong, right]));
    await expect(reader.intents(ORDER_HASH)).resolves.toMatchObject({ status: INTENT_STATUS.Opened });
    await expect(reader.filled(ORDER_HASH)).resolves.toBe(false);
    expect(wrong.calls.map((c) => c.method)).toEqual(['eth_chainId']);
  });
});

describe('failover in the configured order', () => {
  test('the first endpoint down: the second answers', async () => {
    const chain = new FakeChain(1n);
    chain.router(ROUTER).ticketSigners.add('0x2222222222222222222222222222222222222222');
    const first = chain.endpoint({ label: 'first' });
    const second = chain.endpoint({ label: 'second' });
    first.down = true;
    await expect(new RouterReader('eip155:1', ROUTER, client([first, second])).ticketSigners('0x2222222222222222222222222222222222222222')).resolves.toBe(true);
    expect(second.calls.some((c) => c.method === 'eth_call')).toBe(true);
  });

  test('every endpoint down: unavailable, naming each', async () => {
    const chain = new FakeChain(1n);
    const a = chain.endpoint({ label: 'a' });
    const b = chain.endpoint({ label: 'b' });
    a.down = true;
    b.down = true;
    const error = await rejection(new RouterReader('eip155:1', ROUTER, client([a, b])).filled(ORDER_HASH));
    expect(error.reason).toBe('unavailable');
    expect(error.message).toMatch(/a: .*b: /);
  });

  test('a revert is the chain answering: thrown as reverted, not retried on the next endpoint', async () => {
    const reverting = new FakeEvmRpc('reverting')
      .on('eth_chainId', '0x1')
      .on('eth_blockNumber', '0x64')
      .on('eth_getBlockByNumber', HEADER)
      .fail('eth_call', { code: 3, message: 'execution reverted', data: '0x' });
    const next = new FakeEvmRpc('next').on('eth_chainId', '0x1').on('eth_blockNumber', '0x64').on('eth_getBlockByNumber', HEADER);
    const error = await rejection(new RouterReader('eip155:1', ROUTER, client([reverting, next])).minInput('0x0000000000000000000000000000000000000056'));
    expect(error.reason).toBe('reverted');
    expect(next.calls.some((c) => c.method === 'eth_call')).toBe(false);
  });

  test('an answer that does not decode is malformed, not a value', async () => {
    const liar = new FakeEvmRpc('liar').on('eth_chainId', '0x1').on('eth_blockNumber', '0x64').on('eth_getBlockByNumber', HEADER).on('eth_call', `0x${'00'.repeat(31)}02`);
    expect((await rejection(new RouterReader('eip155:1', ROUTER, client([liar])).filled(ORDER_HASH))).reason).toBe('malformed');
  });

  test('a router address without code answers empty data: malformed, never "not filled"', async () => {
    const chain = new FakeChain(1n);
    expect((await rejection(new RouterReader('eip155:1', '0x4444444444444444444444444444444444444444', client([chain])).filled(ORDER_HASH))).reason).toBe('malformed');
  });
});

describe('head lag (ops.maxHeadLagBlocks)', () => {
  test('the first endpoint trails by more than the limit: reads go to the second', async () => {
    const chain = new FakeChain(1n);
    chain.head = 1_000n;
    chain.router(ROUTER);
    const stale = chain.endpoint({ label: 'stale', headLag: 6n });
    const fresh = chain.endpoint({ label: 'fresh' });
    const c = client([stale, fresh], 5);
    await expect(c.head()).resolves.toBe(1_000n);
    await new RouterReader('eip155:1', ROUTER, c).currentSetId();
    expect(stale.calls.some((x) => x.method === 'eth_call')).toBe(false);
    expect(callBlocks(chain, fresh.calls)).toEqual([1_000n]);
  });

  test('the best head is this round only: one inflated answer does not condemn the others for good', async () => {
    const chain = new FakeChain(1n);
    chain.head = 1_000n;
    chain.router(ROUTER);
    let inflated = true;
    const liar = new FakeEvmRpc('liar').on('eth_chainId', '0x1').on('eth_blockNumber', () => (inflated ? '0x2710' : '0x3e8'));
    const honest = chain.endpoint({ label: 'honest' });
    const c = client([honest, liar], 5);
    await expect(c.head()).resolves.toBe(10_000n);
    inflated = false;
    liar.fail('eth_blockNumber', new Error('down'));
    await expect(c.head()).resolves.toBe(1_000n);
    await new RouterReader('eip155:1', ROUTER, c).currentSetId();
    expect(callBlocks(chain, honest.calls)).toEqual([1_000n]);
  });

  test('a lag within the limit keeps the configured order', async () => {
    const chain = new FakeChain(1n);
    chain.head = 1_000n;
    chain.router(ROUTER);
    const first = chain.endpoint({ label: 'first', headLag: 5n });
    const second = chain.endpoint({ label: 'second' });
    const c = client([first, second], 5);
    await expect(c.head()).resolves.toBe(995n);
    await new RouterReader('eip155:1', ROUTER, c).currentSetId();
    expect(callBlocks(chain, first.calls)).toEqual([995n]);
  });

  test('health() reports chain id, head and lag per endpoint for the node check', async () => {
    const chain = new FakeChain(1n);
    chain.head = 500n;
    const down = chain.endpoint({ label: 'down' });
    down.down = true;
    const rows = await client([chain.endpoint({ label: 'ok' }), chain.endpoint({ label: 'behind', headLag: 9n }), chain.endpoint({ label: 'other', chainId: 5n }), down]).health();
    expect(rows).toEqual([
      { label: 'ok', chainIdOk: true, head: 500n, lag: 0n },
      { label: 'behind', chainIdOk: true, head: 491n, lag: 9n },
      { label: 'other', chainIdOk: false },
      { label: 'down', error: 'down: connection refused' },
    ]);
  });
});

describe('one check reads one block, whichever endpoint serves it (EIP-1898)', () => {
  test('the call carries the resolved block hash and requireCanonical', async () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.router(ROUTER);
    await new RouterReader('eip155:1', ROUTER, client([chain])).intents(ORDER_HASH, { confirmations: 3 });
    const call = chain.calls.find((c) => c.method === 'eth_call')!;
    expect(call.params![1]).toEqual({ blockHash: chain.blockHash(198n), requireCanonical: true });
  });

  test('BUG-1937-05: an endpoint on another fork cannot answer for the pinned block: the read is tried again as a missing block, then fails, never reads its own block at that height', async () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.router(ROUTER).openIntent(ORDER_HASH, { refundAfter: 2_000n, openedAt: 1_000n, atBlock: 190n });
    const resolver = chain.endpoint({ label: 'resolver', failing: ['eth_call'] });
    const forked = chain.endpoint({ label: 'forked', fork: 'other' });
    const error = await rejection(new RouterReader('eip155:1', ROUTER, client([resolver, forked])).intents(ORDER_HASH, { confirmations: 3 }));
    expect(error).toMatchObject({ reason: 'unavailable', blockMissing: true });
    expect(forked.calls.filter((c) => c.method === 'eth_call')).toHaveLength(4);
    expect(forked.calls.find((c) => c.method === 'eth_call')!.params![1]).toEqual({ blockHash: chain.blockHash(198n), requireCanonical: true });
  });

  test('failover to an endpoint on the same chain still works', async () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.router(ROUTER).openIntent(ORDER_HASH, { refundAfter: 2_000n, openedAt: 1_000n, atBlock: 190n });
    const resolver = chain.endpoint({ label: 'resolver', failing: ['eth_call'] });
    const same = chain.endpoint({ label: 'same' });
    await expect(new RouterReader('eip155:1', ROUTER, client([resolver, same])).intents(ORDER_HASH, { confirmations: 3 })).resolves.toMatchObject({ status: INTENT_STATUS.Opened });
  });

  test('a read at a block hash reads exactly that block', async () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.router(ROUTER);
    const c = client([chain]);
    const pinned = await c.pin({ confirmations: 10 });
    chain.mine(3n);
    await new RouterReader('eip155:1', ROUTER, c).filled(ORDER_HASH, pinned);
    expect(callBlocks(chain, chain.calls)).toEqual([191n]);
    await expect(c.resolve(pinned)).resolves.toBe(191n);
  });
});

describe('reads at a depth', () => {
  const setup = () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.safe = 190n;
    chain.finalized = 150n;
    chain.router(ROUTER);
    const reader = new RouterReader('eip155:1', ROUTER, client([chain]));
    return { chain, reader };
  };

  test.each([
    ['openConfirmations = 3', { confirmations: 3 }, 198n],
    ['openConfirmations = 1', { confirmations: 1 }, 200n],
    ['openConfirmations = 0', { confirmations: 0 }, 200n],
    ['safe', 'safe', 190n],
    ['finalized', 'finalized', 150n],
    ['latest', 'latest', 200n],
    ['a block number', { blockNumber: 123n }, 123n],
  ] as const)('%s', async (_name, at, block) => {
    const { chain, reader } = setup();
    await reader.intents(ORDER_HASH, at);
    expect(callBlocks(chain, chain.calls)).toEqual([block]);
  });

  test('an escrow with fewer than openConfirmations confirmations is not open yet; at the boundary it is', async () => {
    const { chain, reader } = setup();
    // Opened in 199 with the head at 200: two confirmations, its own block counted.
    chain.router(ROUTER).openIntent(ORDER_HASH, { refundAfter: 2_000n, openedAt: 1_000n, atBlock: 199n });
    await expect(reader.intents(ORDER_HASH, { confirmations: 3 })).resolves.toMatchObject({ status: INTENT_STATUS.None });
    await expect(reader.intents(ORDER_HASH, { confirmations: 2 })).resolves.toMatchObject({ status: INTENT_STATUS.Opened, refundAfter: 2_000n });
  });

  // The second dev intent (0x25c3…1807): opened on Sepolia in 11929057; Cancore's indexer
  // (3 confirmations, head − block + 1 ≥ 3) confirmed it at head 11929059, trading issued the
  // ticket, and V-E2 read at head − 3 found no escrow and declined ESCROW_NOT_OPEN.
  test('TC-SDK-2352-08: an escrow the indexer counts N confirmations deep is open at openConfirmations N', async () => {
    const chain = new FakeChain(11155111n);
    chain.head = 11_929_058n;
    chain.router(ROUTER).openIntent(ORDER_HASH, { refundAfter: 2_000n, openedAt: 1_000n, atBlock: 11_929_057n });
    const reader = new RouterReader('eip155:11155111', ROUTER, client([chain], 5, 'eip155:11155111'));
    await expect(reader.intents(ORDER_HASH, { confirmations: 3 })).resolves.toMatchObject({ status: INTENT_STATUS.None });
    chain.mine(1n);
    expect(chain.head - 11_929_057n + 1n).toBe(3n);
    await expect(reader.intents(ORDER_HASH, { confirmations: 3 })).resolves.toMatchObject({ status: INTENT_STATUS.Opened, refundAfter: 2_000n });
    expect(callBlocks(chain, chain.calls).at(-1)).toBe(11_929_057n);
  });

  test('one resolved block for every call: the head moving between calls does not mix blocks', async () => {
    const { chain, reader } = setup();
    const block = await reader.client.resolve({ confirmations: 3 });
    chain.mine(5n);
    await reader.intents(ORDER_HASH, { blockNumber: block });
    await reader.filled(ORDER_HASH, { blockNumber: block });
    expect(callBlocks(chain, chain.calls)).toEqual([198n, 198n]);
  });

  test('more confirmations than blocks reads the genesis block', async () => {
    const { chain, reader } = setup();
    await reader.intents(ORDER_HASH, { confirmations: 1_000 });
    expect(callBlocks(chain, chain.calls)).toEqual([0n]);
  });
});

describe('BUG-1879: geth and anvil answers to an unknown block hash count as a missing block', () => {
  const retryingClient = (endpoint: ConstructorParameters<typeof ChainClient>[0]['endpoints'][number]) =>
    new ChainClient({ chain: 'eip155:1', endpoints: [endpoint], maxHeadLagBlocks: 5, logger: createRecordingLogger(), missingBlockRetry: { attempts: 3, delayMs: 0 }, sleep: async () => {} });

  const nodeFailingCalls = (error: unknown, failures: number) => {
    let left = failures;
    return new FakeEvmRpc('node')
      .on('eth_chainId', '0x1')
      .on('eth_blockNumber', '0x64')
      .on('eth_getBlockByNumber', HEADER)
      .on('eth_call', () => {
        if (left-- > 0) throw error;
        return '0x';
      });
  };
  const ethCalls = (node: FakeEvmRpc) => node.calls.filter((c) => c.method === 'eth_call').length;

  test.each([
    ['BUG-1879-01: geth -32000 "header for hash not found"', { code: -32000, message: 'header for hash not found' }],
    ['BUG-1879-02: anvil -32001 "Resource not found"', { code: -32001, message: 'Resource not found' }],
  ])('%s: the read is tried again and succeeds', async (_name, error) => {
    const node = nodeFailingCalls(error, 1);
    await expect(retryingClient(node).call(ROUTER, '0x')).resolves.toBe('0x');
    expect(ethCalls(node)).toBe(2);
  });

  test('BUG-1879-03: the block missing on every try ends unavailable with blockMissing', async () => {
    const node = nodeFailingCalls({ code: -32000, message: 'header for hash not found' }, Infinity);
    const error = await rejection(retryingClient(node).call(ROUTER, '0x'));
    expect(error.reason).toBe('unavailable');
    expect(error.blockMissing).toBe(true);
    expect(ethCalls(node)).toBe(3);
  });

  test.each([
    ['"Resource not found" under another code', { code: -32000, message: 'Resource not found' }],
    ['-32001 with another message', { code: -32001, message: 'method not supported' }],
  ])('BUG-1879-04: %s is not a missing block: no retry', async (_name, answer) => {
    const node = nodeFailingCalls(answer, Infinity);
    const error = await rejection(retryingClient(node).call(ROUTER, '0x'));
    expect(error.blockMissing).toBe(false);
    expect(ethCalls(node)).toBe(1);
  });

  test('BUG-1879-09: FakeChain answers a hash it does not hold as a missing block: tried again, then unavailable with blockMissing', async () => {
    const chain = new FakeChain(1n);
    chain.head = 200n;
    chain.router(ROUTER);
    const forked = chain.endpoint({ label: 'forked', fork: 'other' });
    const error = await rejection(retryingClient(forked).call(ROUTER, '0x', { blockHash: chain.blockHash(198n) }));
    expect(error).toMatchObject({ reason: 'unavailable', blockMissing: true });
    expect(forked.calls.filter((c) => c.method === 'eth_call')).toHaveLength(3);
  });

  test('BUG-1879-07: anvil\'s code nested by an adapter (ethers v6 `.error`) still counts', async () => {
    const wrapped = Object.assign(new Error('could not coalesce error (error={ "code": -32001, "message": "Resource not found" })'), { code: 'UNKNOWN_ERROR', error: { code: -32001, message: 'Resource not found' } });
    const node = nodeFailingCalls(wrapped, 1);
    await expect(retryingClient(node).call(ROUTER, '0x')).resolves.toBe('0x');
    expect(ethCalls(node)).toBe(2);
  });
});
