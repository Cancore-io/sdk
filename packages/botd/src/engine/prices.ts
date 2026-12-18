import { dec, fmt, SCALE } from '../decimal';

export interface PricedPair {
  sourceToken: string;
  targetToken: string;
  marketRate?: string | null;
  sourcePriceUsd?: string | null;
}

/** An exact positive decimal in 1e-10 units, or undefined when the text is absent, not exact or not positive. */
function positive(text: string | null | undefined): bigint | undefined {
  if (!text) return undefined;
  try {
    const v = dec(text);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

function keepHighest(prices: Record<string, string>, key: string, v: bigint): void {
  const prev = prices[key];
  if (prev === undefined || v > dec(prev)) prices[key] = fmt(v);
}

/** Mid-market rate per `source/target`; a rate with more than 10 decimals is not one the gate can compare exactly: no reference, so no trade. */
export function referencePricesOf(pairs: readonly PricedPair[]): Record<string, string> {
  const prices: Record<string, string> = {};
  // A pair listed both ways keeps its own quoted rate: the floor-rounded inverse of the other only fills a gap.
  const inverted: Record<string, string> = {};
  for (const pair of pairs) {
    const rate = positive(pair.marketRate);
    if (rate === undefined) continue;
    prices[`${pair.sourceToken}/${pair.targetToken}`] = fmt(rate);
    const inverse = (SCALE * SCALE) / rate;
    if (inverse > 0n) inverted[`${pair.targetToken}/${pair.sourceToken}`] = fmt(inverse);
  }
  return { ...inverted, ...prices };
}

/**
 * sourcePriceUsd is the API's USD price of the pair's source token; a token that is only ever a target is
 * valued through the mid-market rate (USD per source / target per source). Own prices win over derived ones.
 * Not an exact decimal: no USD price, so the gate refuses rather than guesses.
 */
export function usdPricesOf(pairs: readonly PricedPair[]): Record<string, string> {
  const prices: Record<string, string> = {};
  const derived: Record<string, string> = {};
  for (const pair of pairs) {
    const usd = positive(pair.sourcePriceUsd);
    if (usd === undefined) continue;
    // Conservative for the caps: of several pairs pricing one token take the highest, and round a derived price up.
    keepHighest(prices, pair.sourceToken, usd);
    const rate = positive(pair.marketRate);
    if (rate !== undefined) keepHighest(derived, pair.targetToken, (usd * SCALE + rate - 1n) / rate);
  }
  return { ...derived, ...prices };
}
