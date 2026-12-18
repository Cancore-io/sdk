import type { StateStore } from './state';
import { dcaConfig, DEFAULT_ORDERS_PER_HOUR, gridConfig, ordersLastHour } from './riskgate';
import { dcaNext } from './engine/dca';
import { gridNext } from './engine/grid';
import { RpcFault } from './ipc/server';
import { ERROR, JSONRPC_VERSION, type RpcRequest, type RpcResponse } from './protocol/index';
import type { BotState, Engine, Limits, OrderIntent, StrategyOrder, StrategyRecord } from './types';

export const active = (s: StrategyRecord) => s.status === 'running' || s.status === 'rate_limited';
const everyFiveSeconds = (fn: () => void) => {
  const t = setInterval(fn, 5000);
  t.unref();
  return () => clearInterval(t);
};

/** What a strategy tick reads and goes through: the live engine, and the same gate, audit and engine path as an agent's order. */
export interface StrategyLoopContext {
  state: StateStore;
  limits: { load(): Promise<Limits> };
  now(): number;
  ordersPerHour(): number | undefined;
  every(): ((fn: () => void) => () => void) | undefined;
  engine(): Engine | undefined;
  mutate(fn: (s: BotState) => BotState): Promise<void>;
  reconcile(e: Engine): Promise<void>;
  run(request: RpcRequest, from: { owner: boolean }, tag?: { id: string; slot: string }): Promise<RpcResponse>;
  later(work: () => Promise<unknown>): void;
}

export function createStrategyLoop(ctx: StrategyLoopContext) {
  const { mutate, run } = ctx;
  let stopTicks: (() => void) | undefined;

  // Compare-and-set on the status the step read: a stop or pause that landed during the step is never written over.
  const setStrategy = (rec: StrategyRecord, patch: Partial<StrategyRecord>) => mutate((state) => ({ ...state, strategies: state.strategies?.map((s) => (s.strategyId === rec.strategyId && s.status === rec.status ? { ...s, ...patch } : s)) }));

  /** One step of one strategy: at most one order, through the same gate, audit and engine path as an agent's. */
  async function step(rec: StrategyRecord, limits: Limits) {
    // Locked while the tick ran: the strategy stays as it is and resumes on unlock.
    const e = ctx.engine();
    if (!e) return;
    const now = ctx.now();
    const state = await ctx.state.load();
    // Done only once every placement is a real order: an intent still unresolved may yet be dropped and need placing again.
    const unresolved = (state.intents ?? []).some((i) => i.strategy?.id === rec.strategyId);
    if (rec.kind === 'dca' && rec.placed.length >= dcaConfig.parse(rec.config).maxOrders) return unresolved ? undefined : setStrategy(rec, { status: 'done' });
    if (await overHourlyBudget(rec, state, now)) return;
    const book = [...state.openOrders, ...(state.intents ?? [])];
    if (book.length >= limits.maxOpenOrders) return;
    const next = await nextOrder(e, rec, book, now);
    if (!next) {
      if (rec.status === 'rate_limited') await setStrategy(rec, { status: 'running', reason: undefined });
      return;
    }
    await place(rec, next);
  }

  // The hourly budget is one for every source: waiting here beats a refused order.
  async function overHourlyBudget(rec: StrategyRecord, state: BotState, now: number): Promise<boolean> {
    if (ordersLastHour(state, now) < (ctx.ordersPerHour() ?? DEFAULT_ORDERS_PER_HOUR)) return false;
    if (rec.status !== 'rate_limited') await setStrategy(rec, { status: 'rate_limited', reason: 'rate_limited' });
    return true;
  }

  async function nextOrder(e: Engine, rec: StrategyRecord, book: (BotState['openOrders'][number] | OrderIntent)[], now: number): Promise<StrategyOrder | undefined> {
    if (rec.kind === 'grid') {
      const open = book.flatMap((o) => (o.strategy?.id === rec.strategyId ? [o.strategy.slot] : []));
      return gridNext(gridConfig.parse(rec.config), rec.want, open);
    }
    const ref = (await e.referencePrices().catch(() => ({}) as Record<string, string>))[`${rec.base}/${rec.quote}`];
    return ref === undefined ? undefined : dcaNext(dcaConfig.parse(rec.config), rec.placed, now, ref);
  }

  async function place(rec: StrategyRecord, next: StrategyOrder) {
    const request = { jsonrpc: JSONRPC_VERSION, id: `${rec.strategyId}:${next.slot}`, method: 'order.make' as const, params: { base: rec.base, quote: rec.quote, side: next.side, amount: next.amount, price: next.price } };
    try {
      await run(request, { owner: false }, { id: rec.strategyId, slot: next.slot });
      if (rec.status === 'rate_limited') await setStrategy(rec, { status: 'running', reason: undefined });
    } catch (err) {
      await refused(rec, err);
    }
  }

  async function refused(rec: StrategyRecord, err: unknown) {
    const reason = err instanceof RpcFault ? (err.data?.reason ?? err.message) : 'internal error';
    // The gate's per-minute limit passes; any other refusal stops the strategy, and the daemon carries on.
    if (reason === 'rate_limited') await setStrategy(rec, { status: 'rate_limited', reason });
    // A lost answer is not a failure: the intent holds the slot until a tick confirms or drops it.
    else if (err instanceof RpcFault && err.code === ERROR.UNCONFIRMED) return;
    // A lock mid-tick is not the strategy's fault: it keeps its status and resumes on unlock.
    else if (err instanceof RpcFault && err.code === ERROR.LOCKED) return;
    else await setStrategy(rec, { status: err instanceof RpcFault && err.code === ERROR.DENIED ? 'denied' : 'failed', reason });
  }

  async function tick() {
    const engine = ctx.engine();
    if (!engine) return;
    // Reconcile first and in full (its settles and pauses are awaited), then act on the state it leaves.
    await ctx.reconcile(engine);
    const [state, limits] = await Promise.all([ctx.state.load(), ctx.limits.load()]);
    if (state.paused) return;
    for (const { strategyId } of (state.strategies ?? []).filter(active)) {
      // Each strategy from the latest state: an earlier step's write, or a pause, is not undone by a stale record.
      const now = await ctx.state.load();
      if (now.paused || !ctx.engine()) return;
      const rec = now.strategies?.find((r) => r.strategyId === strategyId);
      if (rec && active(rec)) await step(rec, limits);
    }
  }

  const stop = () => {
    stopTicks?.();
    stopTicks = undefined;
  };

  const start = () => {
    stopTicks?.();
    let ticking = false;
    // One tick at a time: a slow API must not pile ticks up in the queue ahead of settlements.
    stopTicks = (ctx.every() ?? everyFiveSeconds)(() => {
      if (ticking) return;
      ticking = true;
      ctx.later(() => tick().finally(() => (ticking = false)));
    });
  };

  return { start, stop };
}
