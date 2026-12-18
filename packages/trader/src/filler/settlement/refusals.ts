/**
 * The refusals of a settlement and the checks both settle paths share: `selfSettle`
 * sends, `checkSettle` only answers, and each refuses with the same `SettleError`.
 */
import { CANCORE_ROUTER_ERRORS, describeRevert, settleAttestationsPayload, settleAttestationsShapeErrors, type Hex, type OrderJson, type SettleAttestationsPayload } from '@cancore/contracts';
import { INTENT_STATUS } from '../chain';
import { ChainReadError } from '../chain/client';
import { GatewayError } from '../errors';
import type { FillRecord, SettlementRecord, TicketRecord } from '../store';

/** Why `selfSettle` sent nothing. */
export type SettleRefusal =
  /** No confirmed fill of this filler for the order. */
  | 'no-fill'
  /** A Canton source settles with `SwapIntent_SettleWithProof`, not here. */
  | 'canton-source'
  /** No fill key (delivery key) or router for the source chain. */
  | 'no-delivery-key'
  /** filler-gateway holds no attestation set for the fill yet. */
  | 'not-ready'
  /** The payload does not describe the filler's own fill, ticket or set. */
  | 'mismatch'
  /** The signatures are over a proof other than the filler's own. */
  | 'divergent'
  /** Fewer than `threshold` signatures recover to non-revoked members of the set. */
  | 'insufficient-signatures'
  /** The set of `attestationSetFor(orderHash)` no longer verifies (the intent outlived its grace). */
  | 'set-not-active'
  /** The intent is settled already (by this filler or anyone). */
  | 'already-settled'
  /** The maker refunded first (R-5). */
  | 'refunded'
  /** `eth_call` of `settle` reverted: `detail` names the error. */
  | 'reverted'
  /** Priced above `maxFeePerGasWei`. */
  | 'fee-ceiling'
  /** A source chain read failed; try again. */
  | 'unavailable'
  /** Canton source: `refundAfter` has come; `SwapIntent_SettleWithProof` is refused from then on (T-37). */
  | 'deadline-passed';

export class SettleError extends Error {
  override readonly name = 'SettleError';
  constructor(
    readonly reason: SettleRefusal,
    readonly detail: string,
  ) {
    super(`settle: ${reason}: ${detail}`);
  }
}

/** What `checkSettle` found: `settle` would go through, at this gas, paying `repayTo` this much before any withheld penalty. */
export interface SettleCheck {
  gas: bigint;
  repayTo: Hex;
  payout: bigint;
}

/**
 * `settle` records its verdicts, stages and alerts; `check` only answers;
 * `refunded` records as `settle` but holds the set's activity at the proof's
 * `filledAt`: after a refund the check asks only whether the delivery happened,
 * and a set retired since then (GRACE ends with the intent) still proves it.
 */
export type VerifyEffects = 'settle' | 'check' | 'refunded';

/** What one order's settlement works from. */
export interface Settleable {
  orderHash: Hex;
  fill: FillRecord;
  ticket: TicketRecord;
  order: OrderJson;
  settlement?: SettlementRecord;
  payload?: SettleAttestationsPayload;
  channel?: 'ws' | 'rest';
  /** Why the set held for the fill failed verification (`<SettleRefusal>: <detail>`). */
  rejected?: string;
}

/**
 * Nothing more to do for the settlement: confirmed, settled, or lost to a refund.
 * A `failed` settle for any other reason, and a `sent` one whose nonce was lost,
 * are retried while the intent is open and `refundAfter` has not come.
 */
export const isTerminal = (s: Pick<SettlementRecord, 'state' | 'reason'> | undefined): boolean =>
  s?.state === 'confirmed' || s?.state === 'settled' || (s?.state === 'failed' && (s.reason?.startsWith('refunded') ?? false));

/** A settlement already closed: settled, or lost to the maker's refund. */
export function refuseClosed(settled: SettlementRecord | undefined): void {
  if (settled?.state === 'settled') throw new SettleError('already-settled', 'the intent is settled');
  if (settled?.state === 'failed' && settled.reason?.startsWith('refunded')) throw new SettleError('refunded', settled.reason);
}

/** `IntentNotOpen` explained by the intent's status: settled by someone, or refunded. */
export function refuseFinal(status: number): void {
  if (status === INTENT_STATUS.Settled) throw new SettleError('already-settled', 'the intent was settled by another transaction');
  if (status === INTENT_STATUS.Refunded) throw new SettleError('refunded', 'the maker refunded before settle');
}

/** filler-gateway's word on a Canton-source intent that is gone: settled, or refunded by cancel, withdrawal, expiry or retirement. */
export function cantonClosure(error: unknown): CantonClosed | undefined {
  if (!(error instanceof GatewayError)) return undefined;
  const closure = error.code === 'INTENT_SETTLED' ? 'settled' : error.code === 'INTENT_REFUNDED' ? 'refunded' : undefined;
  return closure && { closure, detail: error.message };
}

export type CantonClosed = { closure: 'settled' | 'refunded'; detail: string };

export function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}

export function payloadFrom(value: object): SettleAttestationsPayload {
  const parsed = settleAttestationsPayload(value);
  // Valid JSON is not yet a frame: without every field in its type and width every later rule, BigInt or digest throws.
  const malformed = settleAttestationsShapeErrors(parsed);
  if (malformed.length > 0) throw new TypeError(malformed.slice(0, 3).join('; '));
  return parsed;
}

/** The set held for the fill, or why there is none to settle with. */
export function payloadOf(s: Settleable): SettleAttestationsPayload {
  if (s.payload) return s.payload;
  const [reason, ...detail] = (s.rejected ?? '').split(': ');
  if (s.rejected) throw new SettleError(reason as SettleRefusal, detail.join(': '));
  throw new SettleError('not-ready', 'filler-gateway holds no attestation set for the fill yet');
}

/** The router error a reverted `settle` names, else the error's message. */
export function revertName(error: unknown): string {
  const cause = error instanceof ChainReadError ? error.cause : error;
  const data = typeof cause === 'object' && cause !== null ? (cause as { data?: unknown }).data : undefined;
  const hex = typeof data === 'string' ? data : typeof data === 'object' && data !== null && typeof (data as { data?: unknown }).data === 'string' ? (data as { data: string }).data : undefined;
  return (hex && /^0x[0-9a-fA-F]{8}/.test(hex) ? describeRevert(hex, [CANCORE_ROUTER_ERRORS]) : undefined) ?? (error instanceof Error ? error.message : String(error));
}
