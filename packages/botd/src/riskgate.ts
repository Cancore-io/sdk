import { z } from 'zod';
import { INTENT_ORDER_PREFIX, RISK_CLASS, type DenyReason, type Params } from './protocol/index';
import { dec, makerQuoteAmount, mul, SCALE } from './decimal';
import type { BotState, Command, Decision, Limits, RiskGate } from './types';

/**
 * Default-deny risk gate. All money math is exact 1e-10 fixed point.
 *
 * Daily volume uses the rolling 24h window in `state.dailyVolume`, which the daemon
 * maintains; the gate only adds the new command to it. Volume, order size and
 * position are capped per base instrument; notional per quote instrument.
 */

const ALLOW: Decision = { allow: true };
const deny = (reason: DenyReason): Decision => ({ allow: false, reason });

/** One order the gate is asked about, whatever command produced it. */
interface Leg {
  base: string;
  quote: string;
  side: 'buy' | 'sell';
  /** 1e-10 units. */
  amount: bigint;
  price: bigint;
  quoteAmount?: bigint;
}

/** A maker order is judged on the 1e-10 quote amount the engine really sends, not the exact product. */
const makerLeg = (base: string, quote: string, side: 'buy' | 'sell', amount: bigint, price: bigint): Leg =>
  ({ base, quote, side, amount, price, quoteAmount: makerQuoteAmount(side, amount, price) });

const exactNotional = (leg: Leg) => leg.quoteAmount === undefined ? leg.amount * leg.price : leg.quoteAmount * SCALE;
const abs = (v: bigint) => (v < 0n ? -v : v);
const capOf = (m: Record<string, string>, k: string) => (Object.hasOwn(m, k) ? dec(m[k]!) : undefined);

/** Every order that may be on the book: open orders and unconfirmed intents, each once, even when the caller already merged its intents in as `${INTENT_ORDER_PREFIX}<key>`. */
const reservedOrders = (state: BotState) => {
  const ids = new Set(state.openOrders.map((o) => o.orderId));
  return [...state.openOrders, ...(state.intents ?? []).filter((i) => !ids.has(`${INTENT_ORDER_PREFIX}${i.key}`))];
};

/** Checks a batch of orders placed now, together, against every trade limit. */
function checkLegs(legs: Leg[], state: BotState, limits: Limits, now: number): Decision {
  if (state.locked) return deny('locked');
  if (state.paused) return deny('paused');
  if (state.recentCommands.filter((t) => t > now - 60_000 && t <= now).length >= limits.maxCommandsPerMinute)
    return deny('rate_limited');
  if (legs.length === 0) return deny('no_rule');
  const { base, quote } = legs[0]!;
  const pair = `${base}/${quote}`;
  if (!limits.allowedPairs.includes(pair)) return deny('instrument_not_allowed');

  const ref = Object.hasOwn(state.referencePrices, pair) ? dec(state.referencePrices[pair]!) : 0n;
  if (ref <= 0n) return deny('price_deviation_exceeded');
  const maxAmount = capOf(limits.maxOrderAmount, base);
  const maxNotional = capOf(limits.maxOrderNotional, quote);
  const maxDaily = capOf(limits.maxDailyVolume, base);
  const maxPos = capOf(limits.maxPosition, base);

  let total = 0n;
  let buys = 0n;
  let sells = 0n;
  for (const leg of legs) {
    const notional = exactNotional(leg);
    if (leg.amount <= 0n || notional <= 0n) return deny('no_rule');
    // |price - ref| / ref <= bps / 10000
    if (abs(notional - ref * leg.amount) * 10_000n > BigInt(limits.maxPriceDeviationBps) * ref * leg.amount) return deny('price_deviation_exceeded');
    if (maxAmount === undefined || leg.amount > maxAmount) return deny('order_size_exceeded');
    // amount * price carries 20 decimals; the cap is lifted to the same scale.
    if (maxNotional === undefined || notional > maxNotional * SCALE) return deny('notional_exceeded');
    total += leg.amount;
    if (leg.side === 'buy') buys += leg.amount;
    else sells += leg.amount;
  }

  // Worst case: every open order on this base fills too, inside the same 24h window. Buys and sells are
  // summed apart: only one side may fill, so opposite orders never net each other out.
  let daily = Object.hasOwn(state.dailyVolume, base) ? dec(state.dailyVolume[base]!) : 0n;
  const pos = Object.hasOwn(state.positions, base) ? dec(state.positions[base]!) : 0n;
  let [openBuys, openSells] = [0n, 0n];
  const reserved = reservedOrders(state);
  for (const o of reserved) {
    if (o.pair.split('/')[0] !== base) continue;
    daily += dec(o.amount);
    if (o.side === 'buy') openBuys += dec(o.amount);
    else openSells += dec(o.amount);
  }
  if (maxDaily === undefined || daily + total > maxDaily) return deny('daily_volume_exceeded');
  // Only the side the new legs add to is checked: a sell never makes the long worst case worse.
  if (maxPos === undefined || (buys > 0n && pos + openBuys + buys > maxPos) || (sells > 0n && pos - openSells - sells < -maxPos)) return deny('position_exceeded');

  if (reserved.length + legs.length > limits.maxOpenOrders) return deny('open_orders_exceeded');
  return checkUsd(legs, state, limits, now);
}

const DAY_MS = 86_400_000;

/**
 * USD caps. Every amount is valued on its base leg (orders, fills and intents are all base amounts)
 * at the daemon's trusted `usdPrices`; an instrument without a price denies rather than counts as zero.
 */
function checkUsd(legs: Leg[], state: BotState, limits: Limits, now: number): Decision {
  if (limits.usdCapsOptOut === true) return ALLOW;
  if (limits.perOrderUsd === undefined || limits.perDayUsd === undefined) return deny('usd_cap_missing');
  const prices = state.usdPrices ?? {};
  let missing = false;
  const usd = (instrument: string, amount: bigint) => {
    if (!Object.hasOwn(prices, instrument) || dec(prices[instrument]!) <= 0n) return (missing = true), 0n;
    return mul(abs(amount), dec(prices[instrument]!), 'up');
  };
  const perOrder = dec(limits.perOrderUsd);
  let day = 0n;
  for (const leg of legs) {
    const v = usd(leg.base, leg.amount);
    if (missing) return deny('usd_price_missing');
    if (v > perOrder) return deny('usd_order_exceeded');
    day += v;
  }
  // Fills count at their fill-time USD value, never repriced: a price drop must not free budget already spent.
  // A fill stamped in the future (clock skew) counts as fresh: the budget errs toward refusing.
  for (const f of state.fills ?? []) {
    if (f.at <= now - DAY_MS) continue;
    // No recorded value (legacy, or no price at fill time): its USD cost is unknown, so the whole day counts as spent.
    if (f.usdValue === undefined) return deny('usd_daily_exceeded');
    day += dec(f.usdValue);
  }
  for (const o of reservedOrders(state)) day += usd(o.pair.split('/')[0]!, dec(o.amount));
  if (missing) return deny('usd_price_missing');
  return day > dec(limits.perDayUsd) ? deny('usd_daily_exceeded') : ALLOW;
}

const amt = z.string().regex(/^\d{1,20}(\.\d{1,10})?$/);

/** The daemon's own limit on new orders an hour; one budget for the agent and every strategy. A stand's per-person limit answers 429 on top. */
export const DEFAULT_ORDERS_PER_HOUR = 5;
const HOUR_MS = 3_600_000;

/** New orders in the last hour, of every source. */
export const ordersLastHour = (state: BotState, now: number) => (state.orderTimes ?? []).filter((t) => t > now - HOUR_MS && t <= now).length;

/** Grid: `levels` orders of `amountPerLevel`, evenly spaced from lowerPrice to upperPrice. */
export const gridConfig = z
  .object({
    side: z.enum(['buy', 'sell']),
    levels: z.number().int().min(1).max(100),
    amountPerLevel: amt,
    lowerPrice: amt,
    upperPrice: amt,
  })
  .strict();

/** DCA: one order of `amountPerOrder` every `intervalSeconds`, at most `maxOrders` in total. */
export const dcaConfig = z
  .object({
    side: z.enum(['buy', 'sell']),
    amountPerOrder: amt,
    intervalSeconds: z.number().int().min(60).max(30 * 86_400),
    maxOrders: z.number().int().min(1).max(10_000),
  })
  .strict();

/** The orders a strategy could place within 24h at its worst; undefined if the config is invalid. */
function strategyLegs(p: Params<'strategy.start'>, ref: bigint): Leg[] | undefined {
  const { base, quote } = p;
  if (p.kind === 'grid') {
    const c = gridConfig.safeParse(p.config);
    if (!c.success) return undefined;
    const lo = dec(c.data.lowerPrice);
    const hi = dec(c.data.upperPrice);
    if (lo <= 0n || hi < lo) return undefined;
    // Only the two extremes matter for every price check; the rest are copies at the upper (costliest) price.
    const n = c.data.levels;
    return Array.from({ length: n }, (_, i) => makerLeg(base, quote, c.data.side, dec(c.data.amountPerLevel), i === 0 ? lo : hi));
  }
  const c = dcaConfig.safeParse(p.config);
  if (!c.success || ref <= 0n) return undefined;
  const perDay = Math.min(c.data.maxOrders, Math.ceil(86_400 / c.data.intervalSeconds));
  // shortcut: DCA orders are priced at today's reference; the daemon re-checks each one through `check`.
  return Array.from({ length: perDay }, () => makerLeg(base, quote, c.data.side, dec(c.data.amountPerOrder), ref));
}

/**
 * `order.take` on someone else's order: the daemon looks the order up and passes its
 * pair, side and the price the taker really pays (the maker's), held to the reference price.
 */
export function checkTake(
  take: Params<'order.take'>,
  order: { base: string; quote: string; side: 'buy' | 'sell'; price: string; quoteAmount?: string },
  state: BotState,
  limits: Limits,
  now: number,
): Decision {
  try {
    return checkLegs([{ base: order.base, quote: order.quote, side: order.side, amount: dec(take.amount), price: dec(order.price), ...(order.quoteAmount !== undefined && { quoteAmount: dec(order.quoteAmount) }) }], state, limits, now);
  } catch {
    return deny('no_rule');
  }
}

export const check: RiskGate = (cmd, state, limits, now) => {
  const cls = Object.hasOwn(RISK_CLASS, cmd.method) ? RISK_CLASS[cmd.method] : undefined;
  if (cls === 'read' || cls === 'reduce') return ALLOW;
  if (cls !== 'trade') return deny('no_rule');
  try {
    if (cmd.method === 'order.make') {
      const p = cmd.params as Params<'order.make'>;
      const legs = checkLegs([makerLeg(p.base, p.quote, p.side, dec(p.amount), dec(p.price))], state, limits, now);
      if (legs.allow && ordersLastHour(state, now) >= (limits.ordersPerHour ?? DEFAULT_ORDERS_PER_HOUR)) return deny('rate_limited');
      return legs;
    }
    if (cmd.method === 'strategy.start') {
      const p = cmd.params as Params<'strategy.start'>;
      const pair = `${p.base}/${p.quote}`;
      const ref = Object.hasOwn(state.referencePrices, pair) ? dec(state.referencePrices[pair]!) : 0n;
      const legs = strategyLegs(p, ref);
      if (!legs) return state.locked ? deny('locked') : state.paused ? deny('paused') : deny('no_rule');
      return checkLegs(legs, state, limits, now);
    }
    // order.take needs the taken order's pair: see checkTake.
    return state.locked ? deny('locked') : state.paused ? deny('paused') : deny('no_rule');
  } catch {
    // Malformed decimals anywhere in the command or state.
    return deny('no_rule');
  }
};
