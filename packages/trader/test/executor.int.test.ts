/**
 * The executor against the real `CancoreRouter` of the local stand (meta
 * `make evm-genesis && make intent-genesis`, a router built from CAN-2140 on):
 * a fill from the delivery key the ticket names, nothing sent past
 * `validUntil`, `validUntil` inclusive at the router, replace-by-fee, a fill
 * reorged out and resent, and a restart between the nonce journal and the
 * broadcast that sends no second fill (CAN-1855). anvil plays the chain:
 * automine off for a stuck transaction, `evm_snapshot` / `evm_revert` for a
 * reorg, `evm_setNextBlockTimestamp` for the boundary. A fee-on-transfer token
 * (evm-contracts `FeeOnTransferToken`, 1 % burnt on every `transferFrom`) is
 * deployed from `stand/artifacts.json` as an output asset.
 *
 *   CANCORE_INTENT_JSON=<meta>/docker/modules/genesis/out/intent.json \
 *   CANCORE_ACTORS_ENV=<meta>/docker/modules/genesis/out/local-actors.env \
 *   npm run test:int
 *
 * `evm.json` (the stand's test tokens) is read next to `intent.json` unless
 * CANCORE_EVM_JSON names it. Keys come from the stand's actor file (test keys:
 * FILLER1 delivers, TICKETSIGNER signs tickets). Skipped without the stand; in
 * this repository's CI the `stand` job brings it up on anvil (test/stand/up.mjs).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CANCORE_ROUTER_ABI, FILL_TICKET_DOMAIN, IBURN_MINT_ERC20_ABI, FILL_TICKET_TYPES, fillerIdHash, repayToFromEvm, type Hex, type OrderJson, type TicketJson } from '@cancore/contracts';
import { ChainReadError, FillerChains, hashOrder, type ChainConfig } from '../src/filler/chain';
import { encodeFunctionCall, entryOf, type AbiEntry } from '../src/filler/chain/abi';
import { Executor, type DeliveryOptions, type ExecutorOptions } from '../src/filler/delivery/executor';
import { TransactionDriver } from '../src/filler/delivery/transactions';
import type { GasSpentEvent, StageEvent } from '../src/filler/events';
import { toQuantity } from '../src/filler/chain/client';
import type { EvmRpc } from '../src/filler/rpc';
import type { Clock } from '../src/filler/runtime';
import type { FillSigner } from '../src/filler/signer';
import type { FillRecord, InFlightTransaction, NonceLease, TicketRecord } from '../src/filler/store';
import { isBoundToDeliver } from '../src/filler/tickets/terms';
import { createRecordingEventSink, createRecordingLogger, createTestFillSigner, createTestTypedDataSigner, decodeSignedTransaction, InMemoryFillerStore } from '../src/filler/testing';

const INTENT = process.env.CANCORE_INTENT_JSON;
const ACTORS = process.env.CANCORE_ACTORS_ENV;
const live = INTENT && ACTORS ? describe : describe.skip;

interface IntentArtifact {
  chainId: number;
  rpcUrlHost: string;
  contracts: { CancoreRouter: Hex };
  ticketSigner: Hex;
  destinations: Record<string, { destination: Hex; isEvm: boolean }>;
}

const FILLER = 'stand-filler-1';

/** JSON-RPC over HTTP. */
const httpRpc = (url: string): EvmRpc => {
  let id = 0;
  return {
    label: 'anvil',
    async request<T>({ method, params = [] }: { method: string; params?: readonly unknown[] }): Promise<T> {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const body = (await response.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
      if (body.error) throw body.error;
      return body.result as T;
    },
  };
};

const env = (path: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

/** Process time `offsetMs` ahead of the wall clock: aligned with the chain's own time. */
const offsetClock = (offsetMs: () => number): Clock => ({
  now: () => Date.now() + offsetMs(),
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
});

async function waitFor<T>(read: () => Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

live('Executor against the stand router (make intent-genesis)', () => {
  const stand = (INTENT ? JSON.parse(readFileSync(INTENT, 'utf8')) : {}) as IntentArtifact;
  const evm = (INTENT ? JSON.parse(readFileSync(process.env.CANCORE_EVM_JSON ?? join(dirname(INTENT), 'evm.json'), 'utf8')) : {}) as { tokens: Record<string, { address: Hex }>; fixtures?: { feeOnTransfer?: { address: Hex; feeBps: number } } };
  const actors = ACTORS ? env(ACTORS) : {};
  const chain = `eip155:${stand.chainId}` as const;
  const router = stand.contracts?.CancoreRouter?.toLowerCase() as Hex;
  const rpc = httpRpc(stand.rpcUrlHost);
  // The suite body is evaluated even when skipped: no key is touched without the stand.
  const delivery = ACTORS ? createTestFillSigner(actors.FILLER1_EVM_PRIVATE_KEY as Hex) : (undefined as never);
  const ticketSigner = ACTORS ? createTestTypedDataSigner(actors.TICKETSIGNER_EVM_PRIVATE_KEY as Hex) : (undefined as never);
  const token = Object.values(evm.tokens ?? {})[0]?.address?.toLowerCase() as Hex;
  const destination = Object.values(stand.destinations ?? {}).find((d) => d.isEvm)?.destination as Hex;
  const logger = createRecordingLogger();
  const policy = (extra: Partial<ChainConfig> = {}): ChainConfig => ({ router, openConfirmations: 1, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 900, sendGuardSec: 10, minGasWei: 0n, fillConfirmations: 2, ...extra });

  const chainTime = async (): Promise<bigint> => BigInt((await rpc.request<{ timestamp: string }>({ method: 'eth_getBlockByNumber', params: ['latest', false] })).timestamp);
  const mine = (blocks = 1) => rpc.request({ method: 'anvil_mine', params: [`0x${blocks.toString(16)}`] });

  /** A raw transaction from the delivery key, mined (automine). */
  async function sendFrom(to: Hex, data: Hex): Promise<void> {
    const nonce = BigInt(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] }));
    const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce, to, data, value: 0n, gasLimit: 200_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    await rpc.request({ method: 'eth_sendRawTransaction', params: [raw] });
  }

  /**
   * An EVM → EVM order on the stand's one network, its ticket issued to FILLER1 and — unless `receiptSent` is false —
   * receipted in a fresh store; `outputToken` is the asset delivered (the stand's first test token by default).
   */
  // Every executor is stopped after its test, passed or not: no timer outlives the suite.
  const built: Executor[] = [];
  const track = (e: Executor) => (built.push(e), e);
  /** Forked anvils of a test, stopped after it even when it timed out. */
  const forks: Array<() => void> = [];
  async function scenario(options: { rpc?: EvmRpc; ttlS?: number; validUntil?: bigint; clockAt?: () => number; delivery?: DeliveryOptions; chain?: Partial<ChainConfig>; instanceId?: string; outputToken?: Hex; receiptSent?: boolean; originChainId?: bigint } = {}) {
    const now = await chainTime();
    const offset = Number(now) * 1000 - Date.now();
    const clock = options.clockAt ? { ...offsetClock(() => 0), now: options.clockAt } : offsetClock(() => offset);
    const store = new InMemoryFillerStore(clock);
    const recipient = `0x${Date.now().toString(16).padStart(40, '0').slice(-40)}` as Hex;
    const order: OrderJson = {
      user: '0x1111111111111111111111111111111111111111',
      originChainId: String(options.originChainId ?? stand.chainId),
      inputToken: token,
      inputAmount: '1000000000000000000',
      destination,
      outputAsset: `0x${'00'.repeat(12)}${(options.outputToken ?? token).slice(2)}`,
      minReceived: '990000000000000000',
      recipient: `0x${'00'.repeat(12)}${recipient.slice(2)}`,
      createdAt: String(now - 60n),
      fillDeadline: String(now + 3_600n),
      feeBps: '30',
      fillerId: fillerIdHash(FILLER),
    };
    const orderHash = hashOrder(order, { chainId: stand.chainId, router });
    const validUntil = options.validUntil ?? now + BigInt(options.ttlS ?? 300);
    const ticket: TicketJson = {
      orderHash,
      fillerId: fillerIdHash(FILLER),
      deliveryKey: delivery.address.toLowerCase() as Hex,
      repayTo: repayToFromEvm(delivery.address),
      attempt: 0,
      validFrom: String(now - 10n),
      validUntil: String(validUntil),
    };
    const ticketSig = await ticketSigner.signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: { ...ticket } });
    const receiptSent = options.receiptSent ?? true;
    const record: TicketRecord = {
      orderHash,
      attempt: 0,
      state: receiptSent ? 'receipted' : 'checking',
      offer: { type: 'ticket.offer', orderHash, attempt: 0, order, amountOut: order.minReceived, validFrom: ticket.validFrom, validUntil: ticket.validUntil } as never,
      issued: { type: 'ticket.issued', form: 'evm', orderHash, attempt: 0, ticket, ticketSig } as never,
      ...(receiptSent ? { receipt: { type: 'ticket.receipt' } as never, sentAtMs: clock.now() } : {}),
      updatedAtMs: clock.now(),
    };
    await store.withOrder(orderHash, (tx) => tx.putTicket(record));
    const events = createRecordingEventSink();
    const chains = new FillerChains({ [chain]: [options.rpc ?? rpc] }, { [chain]: policy(options.chain) }, logger);
    // TicketDesk.receipted: the delivery may fill only an attempt whose receipt went out (T-22).
    const receipted = async (hash: Hex, attempt: number) => {
      const r = await store.withOrder(hash, (tx) => tx.getTicket(attempt));
      return r && isBoundToDeliver(r) ? r : undefined;
    };
    const executor = track(new Executor({
      store,
      chains,
      fillSigners: { [chain]: delivery },
      fillerId: FILLER,
      receipted,
      instanceId: options.instanceId ?? 'int-1',
      clock,
      logger,
      events,
      delivery: { pollIntervalMs: 200, replaceAfterMs: 1_500, nonceLeaseTtlMs: 1_000, ...options.delivery },
    }));
    const fill = () => store.withOrder(orderHash, (tx) => tx.getFill(0));
    const state = (want: FillRecord['state']) => waitFor(async () => ((await fill())?.state === want ? (await fill())! : undefined), `fill ${want}`);
    const stages = (name: string) => events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === name);
    const filled = async () => (await chains.get(chain)!.router.filled(orderHash)) as boolean;
    const executorFor = (instanceId: string, extra: Partial<ExecutorOptions> = {}) =>
      track(new Executor({ store, chains, fillSigners: { [chain]: delivery }, fillerId: FILLER, receipted, instanceId, clock, logger, events, delivery: { pollIntervalMs: 200, replaceAfterMs: 1_500, nonceLeaseTtlMs: 1_000, ...options.delivery }, ...extra }));
    return { clock, store, order, orderHash, ticket, ticketSig, executor, executorFor, events, fill, state, stages, filled, chains };
  }

  beforeAll(async () => {
    expect(ticketSigner.address.toLowerCase()).toBe(stand.ticketSigner.toLowerCase());
    // Stock the delivery key — TestToken.mint(uint256) mints to the caller — and approve the router once (T-25).
    await sendFrom(token, `0xa0712d68${(10n ** 24n).toString(16).padStart(64, '0')}`);
    await sendFrom(token, encodeFunctionCall(entryOf(IBURN_MINT_ERC20_ABI as unknown as readonly AbiEntry[], 'function', 'approve'), [router, 10n ** 24n]));
  });

  afterEach(async () => {
    for (const e of built.splice(0)) e.stop();
    for (const stop of forks.splice(0)) stop();
    await rpc.request({ method: 'evm_setAutomine', params: [true] });
  });

  test('fill from the delivery key the ticket names; confirmed 2 deep, with the header and receipt kept', async () => {
    const s = await scenario();
    await s.executor.start();
    expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
    await s.state('included');
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.inclusion?.receipt).toMatchObject({ transactionHash: fill.txRef });
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    s.executor.stop();
  });

  type Scenario = Awaited<ReturnType<typeof scenario>>;
  const gasEventsOf = (s: Scenario, hash?: string) => s.events.events.filter((e): e is GasSpentEvent => e.type === 'gas' && (hash === undefined || e.txHash === hash));
  const gasOf = (s: Scenario, hash: string) => waitFor(async () => gasEventsOf(s, hash)[0], `the gas of ${hash}`);
  /** Five polls of the executor: a repeated report would have landed by then. */
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 1_000));
  /** The cost of `hash` as anvil's receipt states it. */
  const receiptCost = async (hash: string) => {
    const r = await rpc.request<{ gasUsed: string; effectiveGasPrice: string; blockHash: Hex; status: string }>({ method: 'eth_getTransactionReceipt', params: [hash] });
    const gasUsed = BigInt(r.gasUsed);
    const price = BigInt(r.effectiveGasPrice);
    return { blockHash: r.blockHash, reverted: BigInt(r.status) === 0n, gasUsed: gasUsed.toString(), effectiveGasPrice: price.toString(), feeWei: (gasUsed * price).toString() };
  };

  test('BUG-1589-08: a fill on the real router reports the gas anvil charged for it, once, charged to its order', async () => {
    const s = await scenario({ instanceId: 'int-gas' });
    await s.executor.start();
    const { txHash } = await s.executor.deliver(s.orderHash, 0);
    await s.state('included');
    await mine(2);
    await s.state('confirmed');
    const spent = await gasOf(s, txHash!);
    expect(spent).toMatchObject({ orderHash: s.orderHash, attempt: 0, kind: 'fill', chain, ...(await receiptCost(txHash!)) });
    expect(BigInt(spent.feeWei)).toBeGreaterThan(0n);
    await quiet();
    expect(gasEventsOf(s)).toHaveLength(1);
  });

  test('nothing is sent with less than sendGuard left, nor past validUntil', async () => {
    for (const ttlS of [5, -1]) {
      const s = await scenario({ ttlS });
      const before = await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] });
      expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'send-guard' });
      expect(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] })).toBe(before);
    }
  });

  test('BUG-1902: an EVM → EVM order from a source with no fill key is refused and nothing is sent — settle could never go out there', async () => {
    const s = await scenario({ originChainId: BigInt(stand.chainId) + 1n });
    const before = await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] });
    expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'ticket-mismatch' });
    expect(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] })).toBe(before);
    expect(await s.fill()).toBeUndefined();
  });

  test('validUntil is inclusive at the router (T-28): a fill in a block stamped validUntil is accepted, one stamped validUntil + 1 is not', async () => {
    for (const [late, accepted] of [[0n, true], [1n, false]] as const) {
      const at = (await chainTime()) + 30n;
      const s = await scenario({ validUntil: at, clockAt: () => Number(at - 1n) * 1000, chain: { sendGuardSec: 0 } });
      await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [`0x${(at + late).toString(16)}`] });
      const result = await s.executor.deliver(s.orderHash, 0);
      if (accepted) {
        expect(result).toMatchObject({ status: 'sent' });
        await s.state('included');
        await mine(2);
        await s.state('confirmed');
      } else {
        // TicketExpired: refused by eth_estimateGas, or mined and reverted — gas only, never a fill.
        if (result.status === 'sent') await mine(2);
        await s.state('failed');
      }
      expect(await s.filled()).toBe(accepted);
      s.executor.stop();
    }
  });

  test('replace-by-fee: a fill stuck in the mempool is replaced on its nonce and the replacement fills; BUG-1589-10: gas only for the replacement that was mined', async () => {
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    const s2 = await scenario({ instanceId: 'int-rbf' });
    await s2.executor.start();
    const first = await s2.executor.deliver(s2.orderHash, 0);
    expect(first).toMatchObject({ status: 'sent' });
    const replaced = await waitFor(async () => s2.stages('fill.replaced')[0], 'a replacement');
    expect(replaced.detail).toMatchObject({ from: first.txHash });
    await rpc.request({ method: 'evm_setAutomine', params: [true] });
    await mine(3);
    const fill = await s2.state('confirmed');
    expect(fill.txRef).toBe(replaced.detail!.txHash);
    expect(await gasOf(s2, fill.txRef)).toMatchObject({ kind: 'fill', orderHash: s2.orderHash, ...(await receiptCost(fill.txRef)) });
    await quiet();
    expect(gasEventsOf(s2).map((e) => e.txHash)).toEqual([fill.txRef]);
    s2.executor.stop();
  });

  test('a fill reorged out before validUntil is resent on its nonce and confirms; BUG-1589-11: its gas is reported once, from the block that stayed', async () => {
    const s = await scenario({ chain: { fillConfirmations: 3 } });
    await s.executor.start();
    const snapshot = await rpc.request<string>({ method: 'evm_snapshot', params: [] });
    const sent = await s.executor.deliver(s.orderHash, 0);
    await s.state('included');
    await rpc.request({ method: 'evm_revert', params: [snapshot] }); // the block with the fill is gone, and the fill with it
    await waitFor(async () => s.stages('fill.reorged')[0], 'the reorg');
    await waitFor(async () => ((await s.fill())?.state === 'included' ? true : undefined), 'the resent fill included');
    await mine(3);
    const fill = await s.state('confirmed');
    expect(fill.txRef).toBe(sent.txHash);
    expect(await s.filled()).toBe(true);
    const cost = await receiptCost(sent.txHash!);
    expect(cost.blockHash).toBe(fill.inclusion!.blockHash);
    expect(await gasOf(s, sent.txHash!)).toMatchObject({ kind: 'fill', ...cost });
    await quiet();
    expect(gasEventsOf(s)).toHaveLength(1);
    s.executor.stop();
  });

  test('restart between the nonce journal and the broadcast: another replica takes the lease after its TTL and sends those bytes; no second fill; BUG-1589-12: the new owner reports its gas once', async () => {
    const s = await scenario({ instanceId: 'int-r2' });
    const dead = new TransactionDriver({ chain, client: s.chains.get(chain)!.client, signer: delivery, store: s.store, owner: 'int-dead', leaseTtlMs: 1_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger });
    const lease = await dead.acquire();
    const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [s.order, BigInt(s.order.minReceived), s.ticket, s.ticketSig]);
    const call = { to: router, data, value: 0n, gasLimit: 400_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce: lease.nonce, ...call });
    const { hash } = decodeSignedTransaction(raw);
    expect(await s.store.nonces.recordTransaction(lease, { hash, raw, kind: 'fill', orderHash: s.orderHash, attempt: 0, ...call, sentAtMs: s.clock.now() })).toBe(true);

    await s.executor.start();
    expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'tracking', txHash: hash });
    await s.state('included');
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.txRef).toBe(hash);
    expect(await s.filled()).toBe(true);
    expect(await gasOf(s, hash)).toMatchObject({ kind: 'fill', orderHash: s.orderHash, attempt: 0, ...(await receiptCost(hash)) });
    await quiet();
    expect(gasEventsOf(s)).toHaveLength(1);
    s.executor.stop();
  });
  const ERC20 = IBURN_MINT_ERC20_ABI as unknown as readonly AbiEntry[];
  const pendingNonce = async () => rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] });
  const balanceOf = async (asset: Hex, owner: Hex) => BigInt(await rpc.request<string>({ method: 'eth_call', params: [{ to: asset, data: encodeFunctionCall(entryOf(ERC20, 'function', 'balanceOf'), [owner]) }, 'latest'] }));

  test('TC-SDK-1855-INT-02 BUG-1589-13: a fee-on-transfer output token on the real router — sent without a margin it reverts and nothing goes out, so no gas; with the margin the recipient gets at least minReceived, one filled, its gas reported', async () => {
    const fot = evm.fixtures?.feeOnTransfer;
    if (!fot) throw new Error('evm.json has no fixtures.feeOnTransfer: the stand predates CAN-1855 INT-02 (test/stand/up.mjs)');
    const asset = fot.address.toLowerCase() as Hex;
    await sendFrom(asset, `0xa0712d68${(10n ** 24n).toString(16).padStart(64, '0')}`);
    await sendFrom(asset, encodeFunctionCall(entryOf(ERC20, 'function', 'approve'), [router, 10n ** 24n]));
    // The router pays out what reached the recipient: send so much that minReceived is left after the burn.
    const grossUp = (net: bigint) => (net * 10_000n + BigInt(10_000 - fot.feeBps) - 1n) / BigInt(10_000 - fot.feeBps);

    const bare = await scenario({ outputToken: asset, instanceId: 'int-fot-bare' });
    expect(await bare.executor.deliver(bare.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'reverted', detail: expect.stringContaining('BelowMinReceived') });
    // eth_estimateGas refused it: no fill went out (the executor may still top up its allowance, T-25).
    expect(bare.stages('fill.sent')).toHaveLength(0);
    expect(await bare.filled()).toBe(false);
    expect(gasEventsOf(bare).filter((e) => e.kind === 'fill')).toEqual([]);

    const s = await scenario({ outputToken: asset, instanceId: 'int-fot', delivery: { fillAmount: ({ order }) => grossUp(BigInt(order.minReceived)) } });
    const recipient = `0x${s.order.recipient.slice(26)}` as Hex;
    const before = await balanceOf(asset, recipient);
    await s.executor.start();
    expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
    await s.state('included');
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.amount).toBe(grossUp(BigInt(s.order.minReceived)).toString());
    expect((await balanceOf(asset, recipient)) - before).toBeGreaterThanOrEqual(BigInt(s.order.minReceived));
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    expect(await gasOf(s, fill.txRef)).toMatchObject({ kind: 'fill', orderHash: s.orderHash, ...(await receiptCost(fill.txRef)) });
    s.executor.stop();
  });

  test('BUG-1589-15: the executor own approve — the allowance top-up at start — reports its gas with no order', async () => {
    const allowance = async () => BigInt(await rpc.request<string>({ method: 'eth_call', params: [{ to: token, data: encodeFunctionCall(entryOf(ERC20, 'function', 'allowance'), [delivery.address, router]) }, 'latest'] }));
    // A limit above twice what is left makes start() top the allowance up to it: the approve is the executor's own.
    const limit = (await allowance()) * 4n + 10n ** 24n;
    const s = await scenario({ instanceId: 'int-gas-approve', delivery: { approvals: { [chain]: { [token]: limit } } } });
    await s.executor.start();
    const approved = await waitFor(async () => s.stages('approve.sent')[0], 'the executor approve');
    expect(approved.detail).toMatchObject({ token, amount: limit.toString() });
    const approveHash = approved.detail!.txHash as Hex;
    await mine(2);
    const approve = await gasOf(s, approveHash);
    expect(approve).toMatchObject({ kind: 'approve', chain, ...(await receiptCost(approveHash)) });
    expect(approve).not.toHaveProperty('orderHash');
    expect(approve).not.toHaveProperty('attempt');
    // start() also resumes the receipted ticket of the scenario: its fill reports its own gas, charged to the order.
    const fill = await s.state('confirmed');
    expect(await gasOf(s, fill.txRef)).toMatchObject({ kind: 'fill', orderHash: s.orderHash, attempt: 0, ...(await receiptCost(fill.txRef)) });
    await quiet();
    expect(gasEventsOf(s, approveHash)).toHaveLength(1);
    expect(gasEventsOf(s).filter((e) => e.kind === 'approve')).toHaveLength(1);
    expect(gasEventsOf(s, fill.txRef)).toHaveLength(1);
  });

  test('BUG-1589-14: a fill mined and reverted by the real router (TicketExpired) reports the gas it burnt, reverted, charged to its order', async () => {
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    try {
      const s = await scenario({ ttlS: 60, instanceId: 'int-gas-revert' });
      await s.executor.start();
      const { txHash } = await s.executor.deliver(s.orderHash, 0);
      expect(txHash).toBeDefined();
      // Estimated before validUntil, mined after it: the router reverts TicketExpired and the gas is spent.
      await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [`0x${(BigInt(s.ticket.validUntil) + 1n).toString(16)}`] });
      await rpc.request({ method: 'evm_mine', params: [] });
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
      await mine(2);
      await s.state('failed');
      const cost = await receiptCost(txHash!);
      expect(cost.reverted).toBe(true);
      expect(await gasOf(s, txHash!)).toMatchObject({ kind: 'fill', orderHash: s.orderHash, attempt: 0, ...cost });
      expect(await s.filled()).toBe(false);
    } finally {
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
    }
  });

  test.each([
    ['a second replica without the lease of the attempt', 'tracking'],
    ['filled(orderHash) already true on the router', 'already-filled'],
    ['no ticket.receipt went out', 'no-receipt'],
    ['now past validUntil', 'send-guard'],
  ] as const)('TC-SDK-1855-INT-03: no fill is sent — %s: the delivery key\'s nonce does not move', async (situation, outcome) => {
    const s = await scenario({ instanceId: 'int-guard', ...(situation.startsWith('no ticket') ? { receiptSent: false } : {}), ...(situation.startsWith('now past') ? { ttlS: -1 } : {}) });
    if (situation.startsWith('a second replica')) {
      // Replica A claimed the attempt and holds it: its claim outlives this test.
      const now = await s.store.now();
      await s.store.withOrder(s.orderHash, (tx) => tx.putFill({ orderHash: s.orderHash, attempt: 0, chain, txRef: '', amount: s.order.minReceived, state: 'pending', owner: 'int-replica-a', leaseUntilMs: now + 600_000, updatedAtMs: now }));
    }
    if (situation.startsWith('filled')) {
      // The order was filled behind this store's back (a restart that lost its journal): the router knows, the store does not.
      const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [s.order, BigInt(s.order.minReceived), s.ticket, s.ticketSig]);
      const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce: BigInt(await pendingNonce()), to: router, data, value: 0n, gasLimit: 400_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
      await rpc.request({ method: 'eth_sendRawTransaction', params: [raw] });
      await waitFor(async () => ((await s.filled()) ? true : undefined), 'the fill on the router');
    }
    const nonce = await pendingNonce();
    const result = await s.executor.deliver(s.orderHash, 0);
    if (outcome === 'tracking') expect(result).toMatchObject({ status: 'tracking', detail: 'another replica is sending it' });
    else expect(result).toMatchObject({ status: 'refused', reason: outcome });
    expect(await pendingNonce()).toBe(nonce);
    expect(s.stages('fill.sent')).toHaveLength(0);
    s.executor.stop();
  });
  /** Inclusion block and head, read from anvil after the fill is included. */
  const inclusionOf = async (s: Awaited<ReturnType<typeof scenario>>) =>
    BigInt((await waitFor(async () => { const f = await s.fill(); return f?.inclusion && (f.state === 'included' || f.state === 'confirmed') ? f : undefined; }, 'the fill included')).inclusion!.blockNumber);
  const headNow = async () => BigInt((await rpc.request<{ number: string }>({ method: 'eth_getBlockByNumber', params: ['latest', false] })).number);
  /** The executor polls every 200 ms: three polls at the same head and the fill is still not confirmed. */
  const staysIncluded = async (s: Awaited<ReturnType<typeof scenario>>) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect((await s.fill())?.state).toBe('included');
  };

  // CAN-2893: the finality property of the unit harness, on the real chain: N drawn from a fixed seed, so a failure replays.
  test('TC-SDK-2893-INT-01 G0-CAN-2893.1 G0-CAN-2893.2: a fill with fillConfirmations N is confirmed exactly at head − b + 1 = N, never one block before (seeded draws of N)', async () => {
    let state = 0xca2893;
    const draw = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return 1 + (state % 5);
    };
    const depths = [1, draw(), draw(), draw()];
    for (const N of depths) {
      const s = await scenario({ chain: { fillConfirmations: N }, instanceId: `int-2893-${N}` });
      await s.executor.start();
      expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
      const b = await inclusionOf(s);
      if (N > 1) {
        const short = Number(b + BigInt(N) - 2n - (await headNow()));
        if (short > 0) await mine(short);
        expect((await headNow()) - b + 1n).toBe(BigInt(N - 1));
        await staysIncluded(s);
        await mine(1);
      }
      const fill = await s.state('confirmed');
      expect(BigInt(fill.inclusion!.blockNumber)).toBe(b);
      expect((await headNow()) - b + 1n).toBeGreaterThanOrEqual(BigInt(N));
      s.executor.stop();
    }
  }, 120_000);

  test('TC-SDK-2893-INT-02 G0-CAN-2893.3: openConfirmations "safe" and no fillConfirmations — the fill is confirmed when its block is the safe block (b = t), not at b = t + 1', async () => {
    const s = await scenario({ chain: { openConfirmations: 'safe', fillConfirmations: undefined }, instanceId: 'int-2893-safe' });
    await s.executor.start();
    expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
    const b = await inclusionOf(s);
    const safe = async () => BigInt((await rpc.request<{ number: string }>({ method: 'eth_getBlockByNumber', params: ['safe', false] })).number);
    const toTagBelow = Number(b - 1n - (await safe()));
    if (toTagBelow > 0) await mine(toTagBelow);
    expect(await safe()).toBe(b - 1n);
    await staysIncluded(s);
    await mine(1);
    expect(await safe()).toBe(b);
    const fill = await s.state('confirmed');
    expect(BigInt(fill.inclusion!.blockNumber)).toBe(b);
    expect(await s.filled()).toBe(true);
    s.executor.stop();
  }, 120_000);

  /** A driver of the delivery key over `s`'s store that holds its leases as the executor instance `owner`. */
  const driverFor = (s: Scenario, owner: string) =>
    new TransactionDriver({ chain, client: s.chains.get(chain)!.client, signer: delivery, store: s.store, owner, leaseTtlMs: 60_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger });
  const GWEI = 1_000_000_000n;
  const transferToSelf = (nonce: bigint, maxFeePerGas = 50n * GWEI) => ({ to: delivery.address.toLowerCase() as Hex, data: '0x' as Hex, value: 0n, gasLimit: 21_000n, maxFeePerGas, maxPriorityFeePerGas: GWEI, nonce });
  /** Signs `call` on its nonce and journals it on `lease` as `kind`, without broadcasting it. */
  async function journal(s: Scenario, lease: NonceLease, call: ReturnType<typeof transferToSelf>, purpose: Pick<InFlightTransaction, 'kind' | 'orderHash' | 'attempt'>) {
    const { nonce, ...fields } = call;
    const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce, ...fields });
    const { hash } = decodeSignedTransaction(raw);
    expect(await s.store.nonces.recordTransaction(lease, { hash, raw, ...purpose, ...fields, sentAtMs: s.clock.now() })).toBe(true);
    return { hash, raw };
  }

  test('BUG-1589-27: the cancel that fills a nonce gap below a journaled transaction reports its gas with no order', async () => {
    const owner = 'int-gas-gap';
    const s = await scenario({ instanceId: owner, receiptSent: false });
    const driver = driverFor(s, owner);
    const gap = await driver.acquire();
    const above = await s.store.nonces.allocate({ chain, address: driver.address, owner, ttlMs: 60_000, chainNonce: gap.nonce + 1n });
    expect(above.nonce).toBe(gap.nonce + 1n);
    // Broadcast behind the empty nonce: it waits in the queue until the gap is filled.
    const queued = await journal(s, above, transferToSelf(above.nonce), { kind: 'cancel' });
    await rpc.request({ method: 'eth_sendRawTransaction', params: [queued.raw] });
    await s.executor.start();
    const gapHash = await waitFor(async () => logger.entries.find((e) => e.message.includes('filled a nonce gap') && e.fields?.nonce === gap.nonce.toString())?.fields?.txHash as Hex | undefined, 'the gap cancel');
    await mine(3);
    const spent = await gasOf(s, gapHash);
    expect(spent).toMatchObject({ kind: 'cancel', chain, ...(await receiptCost(gapHash)) });
    expect(spent).not.toHaveProperty('orderHash');
    expect((await rpc.request<{ nonce: string }>({ method: 'eth_getTransactionByHash', params: [gapHash] })).nonce).toBe(`0x${gap.nonce.toString(16)}`);
    s.executor.stop();
  });

  test('BUG-1589-28: a settle journaled on a nonce another transaction took reports no gas; gas.unpriced names it and the nonce is closed', async () => {
    const owner = 'int-gas-unpriced';
    const s = await scenario({ instanceId: owner, receiptSent: false });
    const driver = driverFor(s, owner);
    const lease = await driver.acquire();
    const settle = await journal(s, lease, { ...transferToSelf(lease.nonce), to: router, gasLimit: 100_000n }, { kind: 'settle', orderHash: s.orderHash, attempt: 0 });
    const { nonce, ...taker } = transferToSelf(lease.nonce, 60n * GWEI);
    await rpc.request({ method: 'eth_sendRawTransaction', params: [await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce, ...taker })] });
    await s.executor.start();
    const alert = await waitFor(async () => s.stages('gas.unpriced')[0], 'the gas.unpriced alert');
    expect(alert).toMatchObject({ orderHash: s.orderHash, attempt: 0, detail: { chain, nonce: lease.nonce.toString(), kinds: 'settle', txHashes: settle.hash } });
    expect(gasEventsOf(s)).toEqual([]);
    expect(await s.store.nonces.listOpen(chain, driver.address)).toEqual([]);
    s.executor.stop();
  });

  test('BUG-1589-29: the cancel that frees the nonce of a fill stuck past validUntil reports its gas, charged to that fill order', async () => {
    const latestBaseFee = async () => BigInt((await rpc.request<{ baseFeePerGas: string }>({ method: 'eth_getBlockByNumber', params: ['latest', false] })).baseFeePerGas);
    const before = await latestBaseFee();
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    try {
      const s = await scenario({ ttlS: 60, instanceId: 'int-gas-cancel', delivery: { replaceAfterMs: 60_000 } });
      await s.executor.start();
      const sent = await s.executor.deliver(s.orderHash, 0);
      expect(sent).toMatchObject({ status: 'sent' });
      const fillFee = BigInt(s.stages('fill.sent')[0]!.detail!.maxFeePerGas as string);
      // A base fee above the fill's cap keeps it out of the block that passes validUntil: the executor has to cancel it.
      await rpc.request({ method: 'anvil_setNextBlockBaseFeePerGas', params: [`0x${(fillFee * 8n).toString(16)}`] });
      await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [`0x${(BigInt(s.ticket.validUntil) + 1n).toString(16)}`] });
      await rpc.request({ method: 'evm_mine', params: [] });
      const cancel = await waitFor(async () => (await s.store.nonces.listOpen(chain, delivery.address.toLowerCase() as Hex)).flatMap((r) => r.transactions).find((t) => t.kind === 'cancel'), 'the cancel');
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
      await mine(3);
      await s.state('failed');
      expect(s.stages('fill.cancelled')).toHaveLength(1);
      expect(await gasOf(s, cancel.hash)).toMatchObject({ kind: 'cancel', orderHash: s.orderHash, attempt: 0, ...(await receiptCost(cancel.hash)) });
      expect(gasEventsOf(s, sent.txHash!)).toEqual([]);
      expect(await s.filled()).toBe(false);
      s.executor.stop();
    } finally {
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
      await rpc.request({ method: 'anvil_setNextBlockBaseFeePerGas', params: [`0x${before.toString(16)}`] });
      await mine(1);
    }
  });

  test('BUG-1710-INT-01: a fill and its cancel held out of blocks by a base fee above maxFeePerGasWei — the fill is failed once validUntil passes fillConfirmations deep with the real router holding no fill; the nonce is freed once the fee drops', async () => {
    const latestBaseFee = async () => BigInt((await rpc.request<{ baseFeePerGas: string }>({ method: 'eth_getBlockByNumber', params: ['latest', false] })).baseFeePerGas);
    const before = await latestBaseFee();
    const ceiling = 100_000_000_000n;
    const open = async () => (await s.store.nonces.listOpen(chain, delivery.address.toLowerCase() as Hex)).length;
    // The process clock follows the chain and jumps with it past validUntil.
    const chainOffsetMs = Number(await chainTime()) * 1000 - Date.now();
    let jumpMs = 0;
    await rpc.request({ method: 'evm_setAutomine', params: [false] });
    const s = await scenario({ ttlS: 60, instanceId: 'int-expired', clockAt: () => Date.now() + chainOffsetMs + jumpMs, chain: { maxFeePerGasWei: ceiling }, delivery: { replaceAfterMs: 60_000 } });
    try {
      await s.executor.start();
      expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
      await rpc.request({ method: 'anvil_setNextBlockBaseFeePerGas', params: [`0x${(ceiling * 4n).toString(16)}`] });
      await rpc.request({ method: 'evm_setNextBlockTimestamp', params: [`0x${(BigInt(s.ticket.validUntil) + 1n).toString(16)}`] });
      jumpMs = 61_000;
      await mine(2); // the stamped block is fillConfirmations (2) deep; the base fee stays above the ceiling
      await waitFor(async () => (await s.store.nonces.listOpen(chain, delivery.address.toLowerCase() as Hex)).flatMap((r) => r.transactions).find((t) => t.kind === 'cancel'), 'the cancel');
      expect((await s.fill())?.state).toBe('sent');
      jumpMs = 122_000; // the cancel is stale (replaceAfterMs) and still out of every block
      const failed = await s.state('failed');
      expect(failed.reason).toMatch(/^expired: validUntil/);
      expect(s.stages('fill.expired')).toHaveLength(1);
      expect(await s.filled()).toBe(false);
      expect(await open()).toBe(1);
    } finally {
      await rpc.request({ method: 'anvil_setNextBlockBaseFeePerGas', params: [`0x${before.toString(16)}`] });
      await rpc.request({ method: 'evm_setAutomine', params: [true] });
      await mine(1);
    }
    try {
      await waitFor(async () => ((await open()) === 0 ? true : (await mine(1), undefined)), 'the nonce freed');
      expect((await s.fill())?.state).toBe('failed');
      expect(s.stages('fill.cancelled')).toHaveLength(0);
      expect(await s.filled()).toBe(false);
    } finally {
      s.executor.stop();
    }
  });

  /**
   * The first header read of a block by number goes wrong, every other read is anvil's own: `missing` fails as
   * `rawBlock` fails when the node answers `null` for a block it does not have yet (a lagging node behind a load
   * balancer, CAN-2776); `other-fork` answers the header of another block at that height, as a node on another fork.
   */
  const lagOnce = (fault: 'missing' | 'other-fork' = 'missing') => {
    const real = TransactionDriver.prototype.rawBlock;
    let missed = 0;
    jest.spyOn(TransactionDriver.prototype, 'rawBlock').mockImplementation(async function (this: TransactionDriver, at) {
      if (missed > 0 || typeof at !== 'bigint') return real.call(this, at);
      missed += 1;
      if (fault === 'missing') throw new ChainReadError(this.chain, 'malformed', `no block ${at}`);
      return { ...(await real.call(this, at - 1n)), number: `0x${at.toString(16)}` };
    });
    return { missed: () => missed };
  };

  /**
   * One URL in front of two anvil nodes, as a load balancer: the nonce count comes from the fresh one, the receipts
   * from one a block behind, and the head from the one behind — always (`behind`), or only for the head read that
   * follows a nonce count asked of one block (`after-pinned-count`) — until `caughtUp()`. Every value is anvil's own.
   */
  const behindBalancer = (heads: 'behind' | 'after-pinned-count' = 'behind') => {
    let behind = true;
    let lagNextHead = false;
    const lb: EvmRpc = {
      label: 'lb',
      async request<T>(req: { method: string; params?: readonly unknown[] }): Promise<T> {
        if (behind && req.method === 'eth_getTransactionReceipt') return null as T;
        if (req.method === 'eth_getTransactionCount' && typeof req.params?.[1] === 'object') lagNextHead = true;
        if (behind && req.method === 'eth_blockNumber' && (heads === 'behind' || lagNextHead)) {
          lagNextHead = false;
          return toQuantity(BigInt(await rpc.request<string>(req)) - 1n) as T;
        }
        return rpc.request<T>(req);
      },
    };
    return { lb, caughtUp: () => void (behind = false) };
  };

  test('BUG-1900-INT-01: the fill block missing on the node once: the next look keeps the header, receipt and received; the fill confirms with them on the real router', async () => {
    try {
      const s = await scenario();
      const lag = lagOnce();
      await s.executor.start();
      const sent = await s.executor.deliver(s.orderHash, 0);
      const included = await s.state('included');
      expect(lag.missed()).toBe(1);
      expect(included).toMatchObject({ txRef: sent.txHash, received: s.order.minReceived });
      expect(included.inclusion).toMatchObject({ receipt: { transactionHash: sent.txHash } });
      expect(included.inclusion!.header.timestamp).toBeDefined();
      await mine(2);
      const fill = await s.state('confirmed');
      expect(fill).toMatchObject({ received: s.order.minReceived, inclusion: { blockHash: included.inclusion!.blockHash } });
      expect(await s.filled()).toBe(true);
      expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
      expect(await gasOf(s, sent.txHash!)).toMatchObject({ kind: 'fill', orderHash: s.orderHash, attempt: 0, ...(await receiptCost(sent.txHash!)) });
      await quiet();
      expect(gasEventsOf(s)).toHaveLength(1);
      s.executor.stop();
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('BUG-1900-INT-02: N-15 on the real router — the sender died before its fill record, the new owner misses the block once: the fill is recorded, confirmed, filled and handed to settlement', async () => {
    try {
      const settled: Hex[] = [];
      const s = await scenario({ instanceId: 'int-1900' });
      const dead = new TransactionDriver({ chain, client: s.chains.get(chain)!.client, signer: delivery, store: s.store, owner: 'int-dead', leaseTtlMs: 1_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger });
      const lease = await dead.acquire();
      const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [s.order, BigInt(s.order.minReceived), s.ticket, s.ticketSig]);
      const call = { to: router, data, value: 0n, gasLimit: 400_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
      const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce: lease.nonce, ...call });
      const { hash } = decodeSignedTransaction(raw);
      expect(await s.store.nonces.recordTransaction(lease, { hash, raw, kind: 'fill', orderHash: s.orderHash, attempt: 0, ...call, sentAtMs: s.clock.now() })).toBe(true);
      expect(await s.fill()).toBeUndefined();

      const b = s.executorFor('int-1900-b', { onFilled: (orderHash) => void settled.push(orderHash) });
      const lag = lagOnce();
      await b.start();
      expect(await b.deliver(s.orderHash, 0)).toMatchObject({ status: 'tracking', txHash: hash });
      await s.state('included');
      expect(lag.missed()).toBe(1);
      await mine(2);
      const fill = await s.state('confirmed');
      expect(fill).toMatchObject({ txRef: hash, amount: s.order.minReceived, received: s.order.minReceived });
      expect(fill.inclusion).toMatchObject({ receipt: { transactionHash: hash } });
      expect(await s.store.withOrder(s.orderHash, (tx) => tx.getTicket(0))).toMatchObject({ state: 'filled' });
      expect(s.events.events.filter((e) => e.type === 'filled')).toEqual([{ type: 'filled', orderHash: s.orderHash, attempt: 0, txHash: hash, amount: s.order.minReceived }]);
      expect(settled).toEqual([s.orderHash]);
      expect(await s.filled()).toBe(true);
      b.stop();
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('BUG-1900-INT-03: a header of another block at the fill height is refused; the next look keeps the header whose hash the receipt names, on the real router', async () => {
    try {
      const s = await scenario();
      const lag = lagOnce('other-fork');
      await s.executor.start();
      const sent = await s.executor.deliver(s.orderHash, 0);
      const included = await s.state('included');
      expect(lag.missed()).toBe(1);
      expect(included.txRef).toBe(sent.txHash);
      expect(included.inclusion!.header.hash).toBe(included.inclusion!.blockHash);
      await mine(2);
      const fill = await s.state('confirmed');
      expect(fill.inclusion!.header.hash).toBe(fill.inclusion!.receipt.blockHash);
      expect(await s.filled()).toBe(true);
      s.executor.stop();
    } finally {
      jest.restoreAllMocks();
    }
  });

  test('BUG-1900-INT-04: behind a load balancer the nonce count runs a block ahead of the head and the receipts: a fill the real router holds is never failed, and confirms once the node catches up', async () => {
    const { lb, caughtUp } = behindBalancer();
    const s = await scenario({ rpc: lb });
    await s.executor.start();
    const sent = await s.executor.deliver(s.orderHash, 0);
    expect(sent).toMatchObject({ status: 'sent' });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const mined = await rpc.request<{ status: string; blockNumber: string }>({ method: 'eth_getTransactionReceipt', params: [sent.txHash] });
    expect(mined).toMatchObject({ status: '0x1', blockNumber: await rpc.request<string>({ method: 'eth_blockNumber', params: [] }) });
    expect(await s.fill()).toMatchObject({ state: 'sent' });

    caughtUp();
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill).toMatchObject({ txRef: sent.txHash });
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    s.executor.stop();
  });

  test('BUG-1900-INT-05: behind a load balancer whose next head read after a pinned nonce count lands on the lagging node: the router is read in the block of that count, so a fill it holds is never failed', async () => {
    const { lb, caughtUp } = behindBalancer('after-pinned-count');
    const s = await scenario({ rpc: lb });
    await s.executor.start();
    const sent = await s.executor.deliver(s.orderHash, 0);
    expect(sent).toMatchObject({ status: 'sent' });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await rpc.request({ method: 'eth_getTransactionReceipt', params: [sent.txHash] })).toMatchObject({ status: '0x1' });
    expect(await s.fill()).toMatchObject({ state: 'sent' });
    expect(logger.entries.some((e) => e.message === 'delivery: the router holds the fill, its receipt is not visible yet' && e.fields?.orderHash === s.orderHash)).toBe(true);

    caughtUp();
    await mine(2);
    expect(await s.state('confirmed')).toMatchObject({ txRef: sent.txHash });
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
    s.executor.stop();
  });

  /**
   * A fill of `attempt` journaled on a fresh nonce of the delivery key and recorded `sent`, never broadcast, with its ticket
   * receipted; the nonce then taken on `node` by a transaction no store journaled: a transfer to self, or the same fill at
   * other fees (`taker: 'fill'`).
   */
  async function fillNonceTaken(s: Scenario, owner: string, attempt: number, { node = rpc, taker = 'transfer', window = {} }: { node?: EvmRpc; taker?: 'transfer' | 'fill'; window?: Partial<Pick<typeof s.ticket, 'validFrom' | 'validUntil'>> } = {}) {
    const driver = driverFor(s, owner);
    const lease = await driver.acquire();
    const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [s.order, BigInt(s.order.minReceived), { ...s.ticket, attempt, ...window }, s.ticketSig]);
    const call = { ...transferToSelf(lease.nonce), to: router, data, gasLimit: 200_000n };
    const { hash } = await journal(s, lease, call, { kind: 'fill', orderHash: s.orderHash, attempt });
    await s.store.withOrder(s.orderHash, async (tx) => {
      await tx.putTicket({ ...(await tx.getTicket(0))!, attempt, state: 'receipted' });
      await tx.putFill({ orderHash: s.orderHash, attempt, chain, txRef: hash, amount: s.order.minReceived, state: 'sent', nonce: lease.nonce.toString(), sentAtMs: s.clock.now(), updatedAtMs: s.clock.now() });
    });
    const { nonce, ...fields } = taker === 'fill' ? { ...call, gasLimit: 250_000n, maxFeePerGas: 60n * GWEI } : transferToSelf(lease.nonce, 60n * GWEI);
    const raw = await delivery.signTransaction({ chainId: BigInt(stand.chainId), nonce, ...fields });
    await node.request({ method: 'eth_sendRawTransaction', params: [raw] });
    return { driver, lease, hash, takenBy: decodeSignedTransaction(raw).hash };
  }
  const fillOfAttempt = (s: Scenario, attempt: number) => s.store.withOrder(s.orderHash, (tx) => tx.getFill(attempt));
  const failedAttempt = (s: Scenario, attempt: number, timeoutMs?: number) =>
    waitFor(async () => {
      const fill = await fillOfAttempt(s, attempt);
      return fill?.state === 'failed' ? fill : undefined;
    }, `attempt ${attempt} failed`, timeoutMs);
  const loggedFor = (s: Scenario, message: string) => logger.entries.filter((e) => e.message === message && e.fields?.orderHash === s.orderHash);
  const erc20 = (name: string) => entryOf(IBURN_MINT_ERC20_ABI as unknown as readonly AbiEntry[], 'function', name);
  // anvil answers eth_sendRawTransaction before it mines the block, even under automine.
  const minedReceipt = (hash: Hex) => waitFor(() => rpc.request<{ status: string } | null>({ method: 'eth_getTransactionReceipt', params: [hash] }).then((r) => r ?? undefined), `the receipt of ${hash}`);

  /** A key of its own, funded on the stand: no other suite moves its nonce. `send` waits for the receipt and asserts it succeeded. */
  async function freshKey() {
    const signer = createTestFillSigner(`0x${randomBytes(32).toString('hex')}` as Hex);
    await rpc.request({ method: 'anvil_setBalance', params: [signer.address, toQuantity(10n ** 20n)] });
    const send = async (to: Hex, data: Hex) => {
      const nonce = BigInt(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [signer.address, 'pending'] }));
      const raw = await signer.signTransaction({ chainId: BigInt(stand.chainId), nonce, to, data, value: 0n, gasLimit: 300_000n, maxFeePerGas: 50n * GWEI, maxPriorityFeePerGas: GWEI });
      const hash = await rpc.request<Hex>({ method: 'eth_sendRawTransaction', params: [raw] });
      expect(await minedReceipt(hash)).toMatchObject({ status: '0x1' });
    };
    return { signer, send };
  }

  /** anvil forked from the stand at its head: blocks mined there leave the stand's own history (and the suites that read it) alone. */
  async function forkedStand(port: number): Promise<{ rpc: EvmRpc; mine: (blocks: number) => Promise<unknown>; stop: () => void }> {
    const child = spawn('anvil', ['--fork-url', stand.rpcUrlHost, '--port', String(port), '--chain-id', String(stand.chainId)], { stdio: 'ignore' });
    let spawnError: Error | undefined;
    child.on('error', (error) => (spawnError = error));
    const node = httpRpc(`http://127.0.0.1:${port}`);
    try {
      await waitFor(async () => {
        if (spawnError) throw spawnError;
        return node.request({ method: 'eth_chainId' }).then(() => true, () => undefined);
      }, 'the forked anvil');
    } catch (error) {
      child.kill();
      throw error;
    }
    forks.push(() => child.kill());
    // One second a block, so a block count past a ticket window is a count of seconds.
    return { rpc: node, mine: (blocks) => node.request({ method: 'anvil_mine', params: [`0x${blocks.toString(16)}`, '0x1'] }), stop: () => child.kill() };
  }

  test('BUG-1908-INT-01: attempt 0 filled on the real router, the nonce of attempt 1 taken by a transaction it did not journal: attempt 1 is failed, never confirmed with the fill of attempt 0; one filled, settlement gets attempt 0 only', async () => {
    const owner = 'int-1908-attempt';
    const s = await scenario({ instanceId: owner });
    const settled: number[] = [];
    const executor = s.executorFor(owner, { onFilled: (_orderHash, attempt) => void settled.push(attempt) });
    await executor.start();
    const first = await executor.deliver(s.orderHash, 0);
    await mine(2);
    expect(await s.state('confirmed')).toMatchObject({ txRef: first.txHash });
    const { driver, lease, hash } = await fillNonceTaken(s, owner, 1);
    executor.watch(driver, lease);
    expect(await failedAttempt(s, 1)).toMatchObject({ txRef: hash, reason: 'its nonce was spent by another transaction' });
    expect(await s.store.withOrder(s.orderHash, (tx) => tx.getTicket(1))).toMatchObject({ state: 'receipted' });
    expect(s.events.events.filter((e) => e.type === 'filled')).toEqual([expect.objectContaining({ attempt: 0, txHash: first.txHash })]);
    expect(settled).toEqual([0]);
    expect(loggedFor(s, 'delivery: the router holds a fill of another attempt, delivery key or filler')).toEqual([expect.objectContaining({ fields: expect.objectContaining({ attempt: 1, filledAttempt: 0, txHash: first.txHash }) })]);
    expect(await s.store.nonces.listOpen(chain, driver.address)).toEqual([]);
    executor.stop();
  }, 30_000);

  test('BUG-1908-INT-02: the real router filled the same attempt from another delivery key (a ticket naming a key of its own) while our nonce was taken by another transaction: our attempt is failed, no filled', async () => {
    const owner = 'int-1908-key';
    const s = await scenario({ instanceId: owner, receiptSent: false });
    const them = await freshKey();
    const theirs: TicketJson = { ...s.ticket, deliveryKey: them.signer.address.toLowerCase() as Hex, repayTo: repayToFromEvm(them.signer.address) };
    const theirSig = await ticketSigner.signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: { ...theirs } });
    // TestToken.mint(uint256) mints to the caller, as in beforeAll.
    await them.send(token, `0xa0712d68${BigInt(s.order.minReceived).toString(16).padStart(64, '0')}`);
    await them.send(token, encodeFunctionCall(erc20('approve'), [router, BigInt(s.order.minReceived)]));
    await them.send(router, encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [s.order, BigInt(s.order.minReceived), theirs, theirSig]));
    expect(await s.filled()).toBe(true);
    const { driver, lease, hash } = await fillNonceTaken(s, owner, 0);
    await s.executor.start();
    s.executor.watch(driver, lease);
    expect(await failedAttempt(s, 0)).toMatchObject({ txRef: hash, reason: 'its nonce was spent by another transaction' });
    expect(s.events.events.filter((e) => e.type === 'filled')).toEqual([]);
    expect(loggedFor(s, 'delivery: the router holds a fill of another attempt, delivery key or filler')).toEqual([expect.objectContaining({ fields: expect.objectContaining({ attempt: 0, filledAttempt: 0, deliveryKey: them.signer.address.toLowerCase() }) })]);
    expect(await s.store.nonces.listOpen(chain, driver.address)).toEqual([]);
    s.executor.stop();
  }, 30_000);

  test('BUG-1908-INT-03: the router holds the fill of attempt 0, below the ticket window of attempt 1 (on a fork of the stand): the nonce stays tracked, then the attempt is failed and the nonce closed FILLED_LOOKBACK blocks past the window, not tracked forever', async () => {
    const fork = await forkedStand(8548);
    try {
      const owner = 'int-1908-lookback';
      const s = await scenario({ instanceId: owner, rpc: fork.rpc });
      const executor = s.executorFor(owner);
      await executor.start();
      await executor.deliver(s.orderHash, 0);
      await fork.mine(2);
      await s.state('confirmed');
      const head = await fork.rpc.request<{ timestamp: Hex }>({ method: 'eth_getBlockByNumber', params: ['latest', false] });
      const window = { validFrom: String(BigInt(head.timestamp) + 100n), validUntil: String(BigInt(head.timestamp) + 400n) };
      const { driver, lease } = await fillNonceTaken(s, owner, 1, { node: fork.rpc, window });
      executor.watch(driver, lease);
      await waitFor(async () => loggedFor(s, 'delivery: the router holds the fill, its receipt is not visible yet')[0], 'the fill read with no Filled log');
      expect(await fillOfAttempt(s, 1)).toMatchObject({ state: 'sent' });
      expect(await s.store.nonces.listOpen(chain, driver.address)).toHaveLength(1);

      await fork.mine(400 + 5_002); // past the window, then FILLED_LOOKBACK blocks: the log is no longer waited for
      expect(await failedAttempt(s, 1)).toMatchObject({ reason: 'its nonce was spent by another transaction' });
      expect(loggedFor(s, 'delivery: the router holds a fill with no Filled of this attempt in its ticket window')).toHaveLength(1);
      expect(await s.store.nonces.listOpen(chain, driver.address)).toEqual([]);
      expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
      executor.stop();
    } finally {
      fork.stop();
    }
  }, 180_000); // anvil mines a fork about 30 times slower than its own chain: 5 402 blocks take seconds

  test('BUG-1908-INT-04: our own fill of the attempt on its journaled nonce, broadcast at other fees and never journaled, is adopted from its Filled on the real router: confirmed with that transaction, filled once, settlement gets the attempt', async () => {
    const owner = 'int-1908-own';
    const s = await scenario({ instanceId: owner });
    const settled: number[] = [];
    const executor = s.executorFor(owner, { onFilled: (_orderHash, attempt) => void settled.push(attempt) });
    await executor.start();
    const { driver, lease, hash, takenBy } = await fillNonceTaken(s, owner, 0, { taker: 'fill' });
    expect(takenBy).not.toBe(hash);
    expect(await minedReceipt(takenBy)).toMatchObject({ status: '0x1' });
    expect(await s.filled()).toBe(true);
    await mine(2);
    executor.watch(driver, lease);
    expect(await s.state('confirmed')).toMatchObject({ txRef: takenBy });
    expect(s.events.events.filter((e) => e.type === 'filled')).toEqual([expect.objectContaining({ attempt: 0, txHash: takenBy })]);
    expect(settled).toEqual([0]);
    expect(loggedFor(s, 'delivery: the router holds a fill of another attempt, delivery key or filler')).toEqual([]);
    expect(await s.store.nonces.listOpen(chain, driver.address)).toEqual([]);
    executor.stop();
  }, 30_000);

  /** The delivery key, except that its first signature of a call to the router hangs until `fail()`, then throws: a signer that timed out. */
  function stalledDelivery() {
    let signing!: () => void;
    let fail!: () => void;
    const started = new Promise<void>((resolve) => (signing = resolve));
    const failed = new Promise<void>((resolve) => (fail = resolve));
    let stalled = false;
    const signer: FillSigner = {
      ...delivery,
      async signTransaction(tx) {
        if (stalled || tx.to.toLowerCase() !== router) return delivery.signTransaction(tx);
        stalled = true;
        signing();
        await failed;
        throw new Error('signer: timed out');
      },
    };
    return { signer, started, fail };
  }
  /** Past nonceLeaseTtlMs (1 s) of the scenario's executors. */
  const pastTheLease = () => new Promise((resolve) => setTimeout(resolve, 1_500));

  test('BUG-1909-INT-06: a replica whose fill signature hung past its nonce lease and then failed does not take the fill another replica sent on that nonce for another order as its own; it fills its order on the next nonce', async () => {
    const { signer: hangs, started, fail } = stalledDelivery();
    const s = await scenario({ instanceId: 'int-1909-a' });
    const a = s.executorFor('int-1909-a', { fillSigners: { [chain]: hangs } });
    const delivering = a.deliver(s.orderHash, 0);
    await started;
    await pastTheLease();

    // Replica b takes the expired nonce over and sends on it a fill of another order, one the real router accepts.
    const other = await scenario({ instanceId: 'int-1909-other' });
    expect(other.orderHash).not.toBe(s.orderHash);
    const b = new TransactionDriver({ chain, client: s.chains.get(chain)!.client, signer: delivery, store: s.store, owner: 'int-1909-b', leaseTtlMs: 60_000, fees: { feeBumpPercent: 15, gasLimitMarginPercent: 20 }, logger });
    const [taken] = await s.store.nonces.claimExpired({ chain, address: delivery.address.toLowerCase() as Hex, owner: 'int-1909-b', ttlMs: 60_000 });
    expect(taken).toMatchObject({ owner: 'int-1909-b', transactions: [] });
    const data = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'fill'), [other.order, BigInt(other.order.minReceived), other.ticket, other.ticketSig]);
    const foreign = await b.withNonce(async (lease) => b.send(lease, { to: router, data, value: 0n }, 400_000n, await b.marketFees(), { kind: 'fill', orderHash: other.orderHash, attempt: 0 }, s.clock.now()));
    fail();

    expect(await delivering).toMatchObject({ status: 'waiting', detail: 'signer: timed out' });
    expect(await s.fill()).toMatchObject({ state: 'pending', txRef: '' });
    expect(s.stages('fill.sent')).toHaveLength(0);
    // anvil answers eth_sendRawTransaction before it mines the block
    const foreignReceipt = await waitFor(async () => (await rpc.request<{ status: string } | null>({ method: 'eth_getTransactionReceipt', params: [foreign.hash] })) ?? undefined, 'the fill of the other order mined');
    expect(foreignReceipt).toMatchObject({ status: '0x1' });
    expect(await other.filled()).toBe(true);

    const included = await s.state('included');
    expect(included.txRef).not.toBe(foreign.hash);
    expect(included.nonce).toBe((taken!.nonce + 1n).toString());
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.inclusion?.receipt).toMatchObject({ transactionHash: fill.txRef });
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toEqual([expect.objectContaining({ orderHash: s.orderHash, txHash: fill.txRef })]);
  });

  test('BUG-1909-INT-07: the replica that took the hung one\'s nonce over sends this same attempt on it: the hung one tracks that fill when its signature fails, and one fill confirms on the real router', async () => {
    const { signer: hangs, started, fail } = stalledDelivery();
    const s = await scenario({ instanceId: 'int-1909-a7' });
    const a = s.executorFor('int-1909-a7', { fillSigners: { [chain]: hangs } });
    const delivering = a.deliver(s.orderHash, 0);
    await started;
    await pastTheLease();
    const b = s.executorFor('int-1909-b7');
    const taken = await b.deliver(s.orderHash, 0);
    expect(taken).toMatchObject({ status: 'sent' });
    fail();

    expect(await delivering).toEqual({ status: 'tracking', txHash: taken.txHash });
    expect(s.stages('fill.sent')).toHaveLength(1);
    expect(s.stages('fill.refused')).toHaveLength(0);
    await s.state('included');
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.txRef).toBe(taken.txHash);
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
  });

  test('BUG-1909-INT-08: its own fill recorded, the broadcast hangs while another replica takes the nonce over, then fails: tracked, never sent again; the new owner sends those bytes and they confirm on the real router', async () => {
    let store: InMemoryFillerStore | undefined;
    let hung = false;
    const hangsOnBroadcast: EvmRpc = {
      label: 'hangs-once',
      async request<T>(req: { method: string; params?: readonly unknown[] }): Promise<T> {
        if (req.method !== 'eth_sendRawTransaction' || hung) return rpc.request<T>(req);
        hung = true;
        await pastTheLease();
        await store!.nonces.claimExpired({ chain, address: delivery.address.toLowerCase() as Hex, owner: 'int-1909-b8', ttlMs: 60_000 });
        throw new Error('RPC timeout');
      },
    };
    const s = await scenario({ instanceId: 'int-1909-a8', rpc: hangsOnBroadcast, delivery: { replaceAfterMs: 60_000 } }); // the new owner sends the recorded bytes, not a fee bump
    store = s.store;
    const result = await s.executor.deliver(s.orderHash, 0);
    const [record] = await s.store.nonces.listOpen(chain, delivery.address.toLowerCase() as Hex);
    const recorded = record!.transactions[0]!;
    expect(record).toMatchObject({ owner: 'int-1909-b8', transactions: [{ kind: 'fill', orderHash: s.orderHash }] });
    expect(result).toEqual({ status: 'tracking', txHash: recorded.hash });
    expect(await s.fill()).toMatchObject({ state: 'pending', txRef: '' });
    expect(s.stages('fill.sent')).toHaveLength(0);
    expect(await rpc.request({ method: 'eth_getTransactionByHash', params: [recorded.hash] })).toBeNull();

    const b = s.executorFor('int-1909-b8');
    await b.start();
    await s.state('included');
    await mine(2);
    const fill = await s.state('confirmed');
    expect(fill.txRef).toBe(recorded.hash);
    expect(await s.filled()).toBe(true);
    expect(s.events.events.filter((e) => e.type === 'filled')).toHaveLength(1);
  });

  /** The stand's node, except that the first request `picks` fails as a dropped connection: anvil never sees it. Reads back that request's params. */
  const failingOnce = (picks: (method: string, params: readonly unknown[]) => boolean) => {
    let failed: readonly unknown[] | undefined;
    const flaky: EvmRpc = {
      label: 'flaky',
      async request<T>(req: { method: string; params?: readonly unknown[] }): Promise<T> {
        if (!failed && picks(req.method, req.params ?? [])) {
          failed = req.params ?? [];
          throw { code: -32000, message: 'connection reset by peer' };
        }
        return rpc.request<T>(req);
      },
    };
    return { rpc: flaky, failed: () => failed };
  };
  const broadcastTo = (to: Hex) => (method: string, params: readonly unknown[]) => method === 'eth_sendRawTransaction' && decodeSignedTransaction(params[0] as Hex).to.toLowerCase() === to.toLowerCase();
  const REFUSED = 'tx: broadcast refused, the tracker retries it';
  const APPROVE_LIMIT = 10n ** 24n;
  const routerAllowance = async () => BigInt(await rpc.request<string>({ method: 'eth_call', params: [{ to: token, data: encodeFunctionCall(entryOf(ERC20, 'function', 'allowance'), [delivery.address, router]) }, 'latest'] }));
  /** Sets the delivery key's router allowance to `amount` and waits until a call at `latest` reads it: sendFrom returns before the block. */
  async function setRouterAllowance(amount: bigint): Promise<void> {
    await sendFrom(token, encodeFunctionCall(entryOf(ERC20, 'function', 'approve'), [router, amount]));
    await waitFor(async () => ((await routerAllowance()) === amount ? true : undefined), `router allowance ${amount}`, 5_000);
  }
  /** Runs `body` with the delivery key's router allowance at zero, so its fill must approve first; the suite's allowance is put back after. */
  async function withNoAllowance(body: () => Promise<void>): Promise<void> {
    await setRouterAllowance(0n);
    try {
      await body();
    } finally {
      for (const e of built.splice(0)) e.stop();
      if ((await routerAllowance()) < APPROVE_LIMIT / 2n) await setRouterAllowance(APPROVE_LIMIT);
    }
  }
  // Several RPC round trips and a few 200 ms polls each, above jest's 5 s default on a loaded machine.
  const SLOW = 30_000;

  test('BUG-1910-INT-01: the approve broadcast refused once on the real token: its tracker sends the same bytes again, the approve lands and the fill goes out on the real router, never refused', async () => {
    await withNoAllowance(async () => {
      const flaky = failingOnce(broadcastTo(token));
      const s = await scenario({ rpc: flaky.rpc, instanceId: 'int-1910-approve', delivery: { approvals: { [chain]: { [token]: APPROVE_LIMIT } } } });
      expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'sent' });
      const approveHash = decodeSignedTransaction(flaky.failed()![0] as Hex).hash;
      expect(s.stages('approve.sent').map((e) => e.detail)).toEqual([expect.objectContaining({ token, amount: APPROVE_LIMIT.toString(), txHash: approveHash })]);
      expect(logger.entries.find((e) => e.message === REFUSED && e.fields?.txHash === approveHash)?.fields).toMatchObject({ kind: 'approve' });
      expect(await rpc.request({ method: 'eth_getTransactionReceipt', params: [approveHash] })).toMatchObject({ status: '0x1' });
      await s.state('included');
      await mine(2);
      await s.state('confirmed');
      expect(await s.filled()).toBe(true);
      expect(await routerAllowance()).toBe(APPROVE_LIMIT - BigInt(s.order.minReceived));
    });
  }, SLOW);

  test('BUG-1910-INT-02: the approve eth_estimateGas fails once before anything is recorded: the attempt waits and is tried again, the approve lands and the fill goes out on the real router', async () => {
    await withNoAllowance(async () => {
      const flaky = failingOnce((method, params) => method === 'eth_estimateGas' && String((params[0] as { to?: string }).to).toLowerCase() === token);
      const s = await scenario({ rpc: flaky.rpc, instanceId: 'int-1910-estimate', delivery: { approvals: { [chain]: { [token]: APPROVE_LIMIT } } } });
      expect(await s.executor.deliver(s.orderHash, 0)).toEqual({ status: 'waiting', detail: 'allowance not ready' });
      expect(flaky.failed()).toBeDefined();
      expect(await s.fill()).toMatchObject({ state: 'pending' });
      await waitFor(async () => ((await s.filled()) ? true : undefined), 'the fill on the router');
      expect(s.stages('approve.sent').map((e) => e.detail)).toEqual([expect.objectContaining({ token, amount: APPROVE_LIMIT.toString() })]);
      expect(s.stages('fill.refused')).toEqual([]);
      await s.state('included');
      await mine(2);
      await s.state('confirmed');
    });
  }, SLOW);

  test('BUG-1910-INT-03: the cancel that fills a nonce gap, its broadcast refused once: tracked at once and sent again on the next look, long before the next sweep; the transaction queued above it is mined', async () => {
    const owner = 'int-1910-gap';
    const flaky = failingOnce(broadcastTo(delivery.address));
    // Sweeps 30 s apart: only the gap's own tracker can send the refused cancel again within the wait below.
    const s = await scenario({ rpc: flaky.rpc, instanceId: owner, receiptSent: false, delivery: { nonceLeaseTtlMs: 30_000 } });
    const driver = driverFor(s, owner);
    const gap = await driver.acquire();
    const above = await s.store.nonces.allocate({ chain, address: driver.address, owner, ttlMs: 60_000, chainNonce: gap.nonce + 1n });
    const queued = await journal(s, above, transferToSelf(above.nonce), { kind: 'cancel' });
    await rpc.request({ method: 'eth_sendRawTransaction', params: [queued.raw] });
    await s.executor.start();
    // start() does not await the first sweep: its own fillGaps may still be broadcasting the cancel.
    const refused = await waitFor(async () => flaky.failed(), 'the refused gap cancel broadcast', 10_000);
    const gapHash = decodeSignedTransaction(refused[0] as Hex).hash;
    const resent = await waitFor(async () => (await rpc.request<{ nonce: string } | null>({ method: 'eth_getTransactionByHash', params: [gapHash] })) ?? undefined, 'the gap cancel sent again', 10_000);
    expect(resent.nonce).toBe(`0x${gap.nonce.toString(16)}`);
    expect(logger.entries.find((e) => e.message === REFUSED && e.fields?.txHash === gapHash)?.fields).toMatchObject({ kind: 'cancel', nonce: gap.nonce.toString() });
    await mine(3);
    expect(await rpc.request({ method: 'eth_getTransactionReceipt', params: [gapHash] })).toMatchObject({ status: '0x1' });
    // The queued transaction may have been replaced by fee meanwhile: its nonce being spent is what counts.
    expect(BigInt(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'latest'] }))).toBeGreaterThan(above.nonce);
    s.executor.stop();
  }, SLOW);

  test('BUG-1910-INT-04: an approve whose base fee + tip stays above the fee ceiling never passes: the fill is refused at once, nothing is sent and the allowance stays zero', async () => {
    await withNoAllowance(async () => {
      const s = await scenario({ instanceId: 'int-1910-ceiling', chain: { maxFeePerGasWei: 1n }, delivery: { approvals: { [chain]: { [token]: APPROVE_LIMIT } } } });
      const nonceBefore = await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] });
      expect(await s.executor.deliver(s.orderHash, 0)).toMatchObject({ status: 'refused', reason: 'allowance', detail: expect.stringContaining('above the ceiling') });
      expect(await s.fill()).toMatchObject({ state: 'failed' });
      expect(s.stages('approve.sent')).toEqual([]);
      expect(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [delivery.address, 'pending'] })).toBe(nonceBefore);
      expect(await routerAllowance()).toBe(0n);
      expect(await s.filled()).toBe(false);
    });
  }, SLOW);
});
