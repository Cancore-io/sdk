import type { Hex } from '@cancore/contracts';
import type { ChainClient } from '../chain/client';
import { silentLogger } from '../runtime';
import type { TransactionSigner } from '../signer';
import type { FillerStore, InFlightTransaction, NonceLease } from '../store';
import { FeeCeilingError, MIN_FEE_BUMP_PERCENT, REPLACEMENT_FEE_CAP_MULTIPLE, ReplacementCapError, TransactionDriver, type FeePolicy, type Fees } from './transactions';

const GWEI = 1_000_000_000n;

/** A chain whose latest block has `baseFee` and whose node suggests `tip`: all the pricing reads. */
function driverAt(market: { baseFee?: bigint | null; tip: bigint; receipt?: Record<string, unknown> }, fees: Partial<FeePolicy> = {}, counts: unknown[][] = []): TransactionDriver {
  const client = {
    async request(method: string, params: unknown[]) {
      if (method === 'eth_getTransactionCount') return counts.push(params) && '0x7';
      if (method === 'eth_getBlockByNumber') return market.baseFee == null ? { baseFeePerGas: market.baseFee } : { baseFeePerGas: `0x${market.baseFee.toString(16)}` };
      if (method === 'eth_getTransactionReceipt') return market.receipt;
      if (method === 'eth_maxPriorityFeePerGas') return `0x${market.tip.toString(16)}`;
      if (method === 'eth_estimateGas') return '0x5208';
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ChainClient;
  return new TransactionDriver({
    chain: 'eip155:1',
    client,
    signer: { address: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as Hex } as unknown as TransactionSigner,
    store: {} as FillerStore,
    owner: 'r1',
    leaseTtlMs: 5_000,
    fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20, ...fees },
    logger: silentLogger,
  });
}

const fees = (maxFeePerGas: bigint, maxPriorityFeePerGas: bigint): Fees => ({ maxFeePerGas, maxPriorityFeePerGas });

describe('marketFees: 2 × base fee + tip, held to the ceiling', () => {
  test('without a ceiling', async () => {
    await expect(driverAt({ baseFee: 10n * GWEI, tip: GWEI }).marketFees()).resolves.toEqual(fees(21n * GWEI, GWEI));
  });

  test('a block with no base fee (pre-London) prices at the tip', async () => {
    await expect(driverAt({ tip: 3n * GWEI }).marketFees()).resolves.toEqual(fees(3n * GWEI, 3n * GWEI));
  });

  test('above the ceiling, maxFeePerGas is the ceiling while base fee + tip still fits under it, to the wei', async () => {
    await expect(driverAt({ baseFee: 10n * GWEI, tip: GWEI }, { maxFeePerGasWei: 15n * GWEI }).marketFees()).resolves.toEqual(fees(15n * GWEI, GWEI));
    await expect(driverAt({ baseFee: 10n * GWEI, tip: GWEI }, { maxFeePerGasWei: 11n * GWEI }).marketFees()).resolves.toEqual(fees(11n * GWEI, GWEI));
  });

  test('a ceiling below base fee + tip by one wei: FeeCeilingError, nothing is priced to sit unmined', async () => {
    await expect(driverAt({ baseFee: 10n * GWEI, tip: GWEI }, { maxFeePerGasWei: 11n * GWEI - 1n }).marketFees()).rejects.toBeInstanceOf(FeeCeilingError);
  });

  test('exactly at the ceiling is not capped', async () => {
    await expect(driverAt({ baseFee: 10n * GWEI, tip: GWEI }, { maxFeePerGasWei: 21n * GWEI }).marketFees()).resolves.toEqual(fees(21n * GWEI, GWEI));
  });
});

describe('BUG-1951: a JSON null in an optional RPC field reads as the field left out', () => {
  test('BUG-1951-03: a block with baseFeePerGas null (pre-London, some L2) prices at the tip, as a block without one', async () => {
    await expect(driverAt({ baseFee: null, tip: 3n * GWEI }).marketFees()).resolves.toEqual(fees(3n * GWEI, 3n * GWEI));
  });

  test('BUG-1951-04: a receipt with effectiveGasPrice null is read, its price left for the block to give', async () => {
    const hash: Hex = `0x${'f1'.repeat(32)}`;
    const receipt = { blockHash: `0x${'b0'.repeat(32)}`, blockNumber: '0x2a', status: '0x1', gasUsed: '0x5208', effectiveGasPrice: null, logs: [] };
    await expect(driverAt({ tip: GWEI, receipt }).receipt(hash)).resolves.toMatchObject({ hash, status: 1, blockNumber: 42n, effectiveGasPrice: 0n });
  });
});

describe('transactionCount: a count asked of one block', () => {
  test('BUG-1900-06: carries requireCanonical (EIP-1898), so a node that holds that block off its canonical chain cannot answer for it', async () => {
    const counts: unknown[][] = [];
    const blockHash = `0x${'ab'.repeat(32)}` as Hex;
    await expect(driverAt({ tip: 1n }, {}, counts).transactionCount({ blockHash })).resolves.toBe(7n);
    await driverAt({ tip: 1n }, {}, counts).transactionCount('latest');
    expect(counts).toEqual([
      ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8', { blockHash, requireCanonical: true }],
      ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8', 'latest'],
    ]);
  });
});

describe('estimateGas: the estimate plus the margin, rounded up', () => {
  test('21000 + 20 % = 25200; + 1 % rounds 21210 up', async () => {
    await expect(driverAt({ tip: 1n }).estimateGas({ to: '0x0000000000000000000000000000000000000001', data: '0x', value: 0n })).resolves.toBe(25_200n);
    await expect(driverAt({ tip: 1n }, { gasLimitMarginPercent: 1 }).estimateGas({ to: '0x0000000000000000000000000000000000000001', data: '0x', value: 0n })).resolves.toBe(21_210n);
  });
});

describe('replacementFees: both fees raised enough for a node to take the replacement', () => {
  const quiet = { baseFee: 0n, tip: 0n };

  test('BUG-1627 raises a zero tip even on a quiet network', async () => {
    await expect(driverAt(quiet).replacementFees(fees(100n, 0n))).resolves.toEqual(fees(115n, 1n));
    await expect(driverAt(quiet).replacementFees(fees(0n, 0n), { first: fees(0n, 0n), kind: 'fill' })).resolves.toEqual(fees(1n, 1n));
  });

  test('BUG-1627 raises a one-wei bid by rounding up the percentage bump', async () => {
    await expect(driverAt(quiet).replacementFees(fees(1n, 1n))).resolves.toEqual(fees(2n, 2n));
  });

  test('BUG-1627 allows the cap exactly and refuses one wei above it when the first bid was zero', async () => {
    const options = { first: fees(0n, 0n), kind: 'fill' } as const;
    await expect(driverAt(quiet).replacementFees(fees(2n, 2n), options)).resolves.toEqual(fees(3n, 3n));
    await expect(driverAt(quiet).replacementFees(fees(3n, 3n), options)).rejects.toBeInstanceOf(ReplacementCapError);
  });

  test('the bump is at least MIN_FEE_BUMP_PERCENT even when the policy asks for less, and rounds up', async () => {
    expect(MIN_FEE_BUMP_PERCENT).toBe(10);
    await expect(driverAt(quiet, { feeBumpPercent: 5 }).replacementFees(fees(101n, 11n))).resolves.toEqual(fees(112n, 13n));
    await expect(driverAt(quiet, { feeBumpPercent: 15 }).replacementFees(fees(100n, 10n))).resolves.toEqual(fees(115n, 12n));
  });

  test('the market wins when it is above the bumped fees', async () => {
    await expect(driverAt({ baseFee: 50n, tip: 20n }).replacementFees(fees(100n, 10n))).resolves.toEqual(fees(120n, 20n));
  });

  test('a priority fee above maxFeePerGas lifts maxFeePerGas to it', async () => {
    await expect(driverAt({ baseFee: 0n, tip: 500n }).replacementFees(fees(100n, 10n))).resolves.toEqual(fees(500n, 500n));
  });

  test('a market above the ceiling does not stop the replacement: the bumped fees go out', async () => {
    await expect(driverAt({ baseFee: 1_000n, tip: 1_000n }, { maxFeePerGasWei: 200n }).replacementFees(fees(100n, 10n))).resolves.toEqual(fees(115n, 12n));
  });

  test('bumped above the ceiling: FeeCeilingError; exactly at it: sent', async () => {
    await expect(driverAt(quiet, { maxFeePerGasWei: 114n }).replacementFees(fees(100n, 10n))).rejects.toBeInstanceOf(FeeCeilingError);
    await expect(driverAt(quiet, { maxFeePerGasWei: 115n }).replacementFees(fees(100n, 10n))).resolves.toEqual(fees(115n, 12n));
  });

  test('urgent (a settle near refundAfter) goes straight to the ceiling', async () => {
    await expect(driverAt(quiet, { maxFeePerGasWei: 900n }).replacementFees(fees(100n, 10n), { kind: 'settle', urgent: true })).resolves.toEqual(fees(900n, 12n));
    await expect(driverAt(quiet).replacementFees(fees(100n, 10n), { kind: 'settle', urgent: true })).resolves.toEqual(fees(115n, 12n));
  });
});

describe(`replacementFees: fill, approve and cancel are held to ${REPLACEMENT_FEE_CAP_MULTIPLE}× the first fee on the nonce`, () => {
  const first = fees(100n, 10n);
  const quiet = { baseFee: 0n, tip: 0n };

  test.each(['fill', 'approve', 'cancel'] as const)('%s: exactly 3× goes out, one wei more is refused', async (kind) => {
    await expect(driverAt({ baseFee: 0n, tip: 300n }).replacementFees(fees(260n, 10n), { kind, first })).resolves.toEqual(fees(300n, 300n));
    await expect(driverAt({ baseFee: 0n, tip: 301n }).replacementFees(fees(260n, 10n), { kind, first })).rejects.toBeInstanceOf(ReplacementCapError);
  });

  test('settle is not held to it (R-14): only the ceiling applies', async () => {
    await expect(driverAt(quiet).replacementFees(fees(1_000n, 10n), { kind: 'settle', first })).resolves.toEqual(fees(1_150n, 12n));
  });

  test('without the first fee or the kind there is no relative cap', async () => {
    await expect(driverAt(quiet).replacementFees(fees(1_000n, 10n), { kind: 'fill' })).resolves.toEqual(fees(1_150n, 12n));
    await expect(driverAt(quiet).replacementFees(fees(1_000n, 10n), { first })).resolves.toEqual(fees(1_150n, 12n));
  });
});

describe('withNonceWork: one turn at a time per nonce (BUG-1616)', () => {
  test('a turn that fails does not fail the turn queued behind it, nor the next one', async () => {
    const driver = driverAt({ tip: 1n });
    const lease = { nonce: 7n } as NonceLease;
    let fail!: (error: Error) => void;
    const first = driver.withNonceWork(lease, () => new Promise<never>((_resolve, reject) => { fail = reject; }));
    let secondRan = false;
    const second = driver.withNonceWork(lease, async () => { secondRan = true; return 'second'; });
    await Promise.resolve();
    expect(secondRan).toBe(false);
    fail(new Error('recovery failed'));
    await expect(first).rejects.toThrow('recovery failed');
    await expect(second).resolves.toBe('second');
    await expect(driver.withNonceWork(lease, async () => 'next')).resolves.toBe('next');
  });

  test('a third turn waits for the second after the first ends (RX-3)', async () => {
    const driver = driverAt({ tip: 1n });
    const lease = { nonce: 7n } as NonceLease;
    const nextMacrotask = () => new Promise((resolve) => setTimeout(resolve, 0));
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let secondRunning = false;
    let thirdOverlapped = false;
    const first = driver.withNonceWork(lease, () => new Promise<void>((resolve) => { releaseFirst = resolve; }));
    const second = driver.withNonceWork(lease, async () => {
      secondRunning = true;
      await new Promise<void>((resolve) => { releaseSecond = resolve; });
      secondRunning = false;
    });
    await nextMacrotask();
    releaseFirst();
    await first;
    await nextMacrotask();
    const third = driver.withNonceWork(lease, async () => { thirdOverlapped = secondRunning; });
    await nextMacrotask();
    releaseSecond();
    await Promise.all([second, third]);
    expect(thirdOverlapped).toBe(false);
  });
});

describe('BUG-1879: broadcast takes only a "known transaction" answer as the node holding it', () => {
  const driverAnswering = (answer: { code: number; message: string }) =>
    new TransactionDriver({
      chain: 'eip155:1',
      client: {
        async request() {
          throw answer;
        },
      } as unknown as ChainClient,
      signer: { address: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' as Hex } as unknown as TransactionSigner,
      store: {} as FillerStore,
      owner: 'r1',
      leaseTtlMs: 5_000,
      fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 },
      logger: silentLogger,
    });
  const tx = { raw: '0x02', hash: `0x${'cd'.repeat(32)}`, kind: 'fill' } as unknown as InFlightTransaction;

  test.each(['already known', 'known transaction: 0xabc', 'nonce too low'])('BUG-1879-05: "%s" is not a failure of the send', async (text) => {
    await expect(driverAnswering({ code: -32000, message: text }).broadcast(tx)).resolves.toBeUndefined();
  });

  test('BUG-1879-06: "unknown transaction type" is a failure, not an idempotent success', async () => {
    await expect(driverAnswering({ code: -32000, message: 'unknown transaction type' }).broadcast(tx)).rejects.toMatchObject({ message: 'unknown transaction type' });
  });
});

describe('BUG-1909: recordedSend — what a send that threw left on its nonce', () => {
  const ROUTER = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as Hex;
  const lease: NonceLease = { chain: 'eip155:1', address: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8', nonce: 7n, owner: 'r1', expiresAtMs: 0 };
  const call = { to: ROUTER, data: '0xabcdef' as Hex, value: 0n };
  const purpose = { kind: 'fill' as const, orderHash: `0x${'aa'.repeat(32)}` as Hex, attempt: 0 };
  const own: InFlightTransaction = { hash: `0x${'01'.repeat(32)}`, raw: '0x02', ...purpose, to: ROUTER.toLowerCase() as Hex, data: call.data, value: 0n, gasLimit: 21_000n, ...fees(GWEI, GWEI), sentAtMs: 0 };

  /** A driver of replica r1 whose store holds `records` open on the key. */
  const driverOver = (...records: Array<{ owner: string; transactions: InFlightTransaction[] }>) =>
    new TransactionDriver({
      chain: 'eip155:1',
      client: {} as ChainClient,
      signer: { address: lease.address } as unknown as TransactionSigner,
      store: { nonces: { listOpen: async () => records.map((r) => ({ ...lease, ...r, state: 'open' })) } } as unknown as FillerStore,
      owner: 'r1',
      leaseTtlMs: 5_000,
      fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 },
      logger: silentLogger,
    });

  test('BUG-1909-04: the last transaction of a nonce this replica holds, of the same kind, order, attempt and call (the address in any case), is the send', async () => {
    await expect(driverOver({ owner: 'r1', transactions: [own] }).recordedSend(lease, call, purpose)).resolves.toBe(own);
    const replacement = { ...own, hash: `0x${'03'.repeat(32)}` as Hex };
    await expect(driverOver({ owner: 'r1', transactions: [own, replacement] }).recordedSend(lease, call, purpose)).resolves.toBe(replacement);
    const settle = { ...own, kind: 'settle' as const };
    await expect(driverOver({ owner: 'r1', transactions: [settle] }).recordedSend(lease, call, { ...purpose, kind: 'settle' })).resolves.toBe(settle);
  });

  test.each<[string, Array<{ owner: string; transactions: InFlightTransaction[] }>]>([
    ['the nonce is not open', []],
    ['nothing is recorded on it', [{ owner: 'r1', transactions: [] }]],
    ['another replica holds the nonce now', [{ owner: 'r2', transactions: [own] }]],
    ['its last transaction is of another kind', [{ owner: 'r1', transactions: [own, { ...own, kind: 'cancel' }] }]],
    ['it pays another order', [{ owner: 'r1', transactions: [{ ...own, orderHash: `0x${'bb'.repeat(32)}` }] }]],
    ['it names no order', [{ owner: 'r1', transactions: [{ ...own, orderHash: undefined }] }]],
    ['it is another attempt', [{ owner: 'r1', transactions: [{ ...own, attempt: 1 }] }]],
    ['it calls another address', [{ owner: 'r1', transactions: [{ ...own, to: `0x${'11'.repeat(20)}` }] }]],
    ['its calldata differs', [{ owner: 'r1', transactions: [{ ...own, data: '0xabcdee' }] }]],
    ['its value differs', [{ owner: 'r1', transactions: [{ ...own, value: 1n }] }]],
  ])('BUG-1909-05: %s: not the send', async (_case, records) => {
    await expect(driverOver(...records).recordedSend(lease, call, purpose)).resolves.toBeUndefined();
  });

  test('BUG-1909-07: recordOf finds the open nonce carrying a transaction of that kind, order and attempt, whoever holds it, and no other', async () => {
    const other = { owner: 'r2', transactions: [{ ...own, kind: 'approve' as const }, { ...own, orderHash: `0x${'bb'.repeat(32)}` as Hex }, { ...own, attempt: 1 }] };
    await expect(driverOver(other).recordOf(purpose)).resolves.toBeUndefined();
    await expect(driverOver(other, { owner: 'r2', transactions: [{ ...own, kind: 'cancel' }, own] }).recordOf(purpose)).resolves.toMatchObject({ owner: 'r2', transactions: [{ kind: 'cancel' }, own] });
  });
});
