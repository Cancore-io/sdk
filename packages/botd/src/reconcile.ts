import type { StateStore } from './state';
import type { AuditEntry, AuditLog, BotState, Engine, OrderIntent } from './types';

/** Order statuses after which an order of ours will never fill. */
export const ENDED = new Set(['cancelled', 'refunded', 'delivery_failed']);

/** An intent younger than this may still be in flight: no lookup can tell it was never made. */
const INTENT_SETTLE_MS = 60_000;
/** How long a booked fill's order id is kept, so a repeated settle books nothing. */
const KEEP_MS = 86_400_000;
/** How often an order on the book is looked up while it lasts; a failed lookup backs off up to LOOKUP_BACKOFF_MAX_MS. */
const BOOK_POLL_MS = 30_000;
/** A held settle for an order not on the book is judged after this long whatever the intents say: fail-safe. */
const UNKNOWN_SETTLE_MAX_MS = 60 * 60_000;

/** Drops settled ids older than KEEP_MS. */
export function withoutStale(s: BotState, now: number): BotState {
  const fresh = (m: Record<string, number> | undefined) => Object.fromEntries(Object.entries(m ?? {}).filter(([, at]) => now - at < KEEP_MS));
  return { ...s, settledOrders: fresh(s.settledOrders), daemonCancels: fresh(s.daemonCancels) };
}
/** Ceiling of the backoff between lookups of one intent while the API keeps failing. */
const LOOKUP_BACKOFF_MAX_MS = 15 * 60_000;

/** `list` without one occurrence of `value`: two orders in the same millisecond keep the other's slot. */
export const withoutOne = (list: number[], value: number) => {
  const i = list.indexOf(value);
  return i < 0 ? list : [...list.slice(0, i), ...list.slice(i + 1)];
};

/** An intent the API never saw: off the books, and its strategy's placement undone. */
export function dropIntent(s: BotState, intent: OrderIntent): BotState {
  // Resolved already (by a tick or by the make itself): resolving it twice would double the book.
  if (!(s.intents ?? []).some((i) => i.key === intent.key)) return s;
  return { ...s, intents: (s.intents ?? []).filter((i) => i.key !== intent.key), strategies: unplaced(s, intent) };
}

/** A strategy's placement of this intent undone, once: an order of the same millisecond keeps its own (BUG-1946). */
export const unplaced = (s: BotState, { strategy, at }: OrderIntent) =>
  strategy ? s.strategies?.map((r) => (r.strategyId === strategy.id ? { ...r, placed: withoutOne(r.placed, at) } : r)) : s.strategies;

export const settleEntry = { method: 'settle' as const, riskClass: 'trade' as const };

/** The dispatcher's state and booking paths the reconcile runs through, so it books exactly as serve's events do. */
export interface ReconcileContext {
  state: StateStore;
  now(): number;
  mutate(fn: (s: BotState) => BotState): Promise<void>;
  append(entry: Parameters<AuditLog['append']>[0]): Promise<AuditEntry>;
  settleOrder(orderId: string): Promise<void>;
  endOrder(orderId: string, reason: string): Promise<void>;
  adoptOrCancel(e: Engine, intent: OrderIntent, orderId: string): Promise<boolean>;
}

export function createReconciler({ state: store, now: clock, mutate, append, settleOrder, endOrder, adoptOrCancel }: ReconcileContext) {
  /** Per-intent lookup state, in memory: failed lookups back off, an empty one is confirmed once more. */
  const lookups = new Map<string, { failures: number; misses: number; next: number }>();

  /**
   * The one rule for an order on the book, taken or ours: it stays booked, with its full risk reservation,
   * until the venue shows how it ended. Completed by us → the fill (once); taken by another account or ended
   * → off the book with no fill; anything else (open, in progress, taker not known yet) → still booked.
   * False when the lookup failed.
   */
  async function settleIfDone(e: Engine, orderId: string): Promise<boolean> {
    const info = await e.order(orderId).catch(() => undefined);
    if (!info) return false;
    const taken = (await store.load()).openOrders.find((o) => o.orderId === orderId)?.taken;
    // Awaited, not queued: whoever reconciles (a tick) sees the book these leave before it acts on it.
    if (taken && info.takenBySelf === false) await endOrder(orderId, 'taken_by_other');
    else if (info.status === 'completed' && (!taken || info.takenBySelf === true)) await settleOrder(orderId);
    else if (ENDED.has(info.status)) await endOrder(orderId, info.status);
    return true;
  }

  /**
   * Adopts the order an intent made, or drops an intent the API never saw. An intent possibly still in
   * flight waits; one is dropped only after two empty lookups INTENT_SETTLE_MS apart.
   */
  async function reconcileIntents(e: Engine) {
    const now = clock();
    for (const intent of (await store.load()).intents ?? []) await reconcileIntent(e, intent, now);
    // After the adoptions above have settled (awaited), so it judges the book they leave.
    await resolveUnknownSettles();
  }

  async function reconcileIntent(e: Engine, intent: OrderIntent, now: number) {
    const seen = lookups.get(intent.key) ?? { failures: 0, misses: 0, next: 0 };
    if (now - intent.at < INTENT_SETTLE_MS || now < seen.next) return;
    // Orders already booked or already settled are never another intent's: adopting one would book its fill twice.
    const now0 = await store.load();
    const known = [...now0.openOrders.map((o) => o.orderId), ...Object.keys(now0.settledOrders ?? {})];
    const found = await e.findIntent(intent, known).then((id) => ({ id }), () => undefined);
    if (!found) {
      const failures = seen.failures + 1;
      lookups.set(intent.key, { ...seen, failures, next: now + Math.min(INTENT_SETTLE_MS * 2 ** failures, LOOKUP_BACKOFF_MAX_MS) });
      return;
    }
    if (!found.id && seen.misses === 0) {
      lookups.set(intent.key, { ...seen, misses: 1, next: now + INTENT_SETTLE_MS });
      return;
    }
    lookups.delete(intent.key);
    await resolveIntent(e, intent, found.id);
  }

  async function resolveIntent(e: Engine, intent: OrderIntent, orderId: string | undefined) {
    // The order may already be over: one that ended with no fill is a placement that did not happen (dropped,
    // so a strategy places it again); one that filled is booked once below; an open or unknown one is adopted.
    const ended = orderId ? await e.order(orderId).then((o) => ENDED.has(o.status), () => false) : false;
    const adopt = orderId !== undefined && !ended;
    if (adopt) await adoptOrCancel(e, intent, orderId!);
    else await mutate((s) => dropIntent(s, intent));
    await append({ ...settleEntry, decision: 'allow', params: { event: adopt ? 'intent_adopted' : 'intent_dropped', key: intent.key, ...(orderId && { orderId }) } });
    // It may have filled while it was an intent: its settle event found nothing on the book then.
    if (adopt) await settleIfDone(e, orderId!);
  }

  /**
   * Settles that found no booking while intents were unresolved. Only an intent recorded before the settle
   * arrived can own its order, and an intent leaves the state only on an actual answer (adopted or dropped):
   * so it is judged once those have all gone, or after the fail-safe ceiling. Booked by then → the normal
   * path; already settled → dropped; still unknown → trading pauses like any unbooked fill.
   */
  async function resolveUnknownSettles() {
    const s = await store.load();
    const now = clock();
    const due = Object.entries(s.unknownSettles ?? {}).filter(
      ([id, at]) =>
        s.settledOrders?.[id] !== undefined ||
        s.openOrders.some((o) => o.orderId === id) ||
        !(s.intents ?? []).some((i) => i.at <= at) ||
        now - at >= UNKNOWN_SETTLE_MAX_MS,
    );
    if (due.length === 0) return;
    const ids = due.map(([id]) => id);
    await mutate((x) => ({ ...x, unknownSettles: Object.fromEntries(Object.entries(x.unknownSettles ?? {}).filter(([id]) => !ids.includes(id))) }));
    for (const id of ids) {
      if (s.settledOrders?.[id] !== undefined) continue;
      if (s.openOrders.some((o) => o.orderId === id)) {
        await settleOrder(id);
        continue;
      }
      await mutate((x) => ({ ...x, paused: true, pauseReason: 'unbooked_fill' }));
      await append({ ...settleEntry, decision: 'deny', reason: 'unbooked_fill', params: { orderId: id, event: 'settled' } });
    }
  }

  /** Per-order lookup schedule for the book, in memory: every BOOK_POLL_MS, a failed lookup backs off. */
  const bookLookups = new Map<string, { failures: number; next: number }>();

  /** Run on unlock and on every tick: intents, then every order on the book that is due a lookup. */
  async function reconcile(e: Engine) {
    await reconcileIntents(e);
    const now = clock();
    const state = await store.load();
    // Pruned only when something aged out: a tick must not rewrite the state file for nothing.
    if ([...Object.values(state.settledOrders ?? {}), ...Object.values(state.daemonCancels ?? {})].some((at) => now - at >= KEEP_MS)) await mutate((s) => withoutStale(s, now));
    await pollBook(e, state.openOrders.map((o) => o.orderId), now);
  }

  async function pollBook(e: Engine, book: string[], now: number) {
    for (const id of bookLookups.keys()) if (!book.includes(id)) bookLookups.delete(id);
    for (const orderId of book) {
      const seen = bookLookups.get(orderId) ?? { failures: 0, next: 0 };
      if (now < seen.next) continue;
      const failures = (await settleIfDone(e, orderId)) ? 0 : seen.failures + 1;
      bookLookups.set(orderId, { failures, next: now + (failures ? Math.min(BOOK_POLL_MS * 2 ** failures, LOOKUP_BACKOFF_MAX_MS) : BOOK_POLL_MS) });
    }
  }

  const forgetSchedules = () => {
    lookups.clear();
    bookLookups.clear();
  };

  return { reconcile, forgetSchedules };
}
