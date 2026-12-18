import type { Hex } from '@cancore/contracts';
import type { CantonOperations } from '../canton/operations';
import { fillDepth, INTENT_STATUS, readAtDepth, type ChainReaders } from '../chain';
import { assertNever, cantonClosure } from './refusals';

export type ConfirmedIntentRead = { kind: 'settled' } | { kind: 'contradicted'; intent: string } | { kind: 'unknown' };

/** Read `fillConfirmations` deep, the depth the settle itself was confirmed at: a shallower read could still be reorged. */
export async function confirmedIntentRead(orderHash: Hex, readers: ChainReaders | undefined, canton: Pick<CantonOperations, 'intent'> | undefined): Promise<ConfirmedIntentRead> {
  if (readers) {
    const { status } = await readers.router.intents(orderHash, readAtDepth(fillDepth(readers.config)));
    return status === INTENT_STATUS.Settled ? { kind: 'settled' } : { kind: 'contradicted', intent: `status ${status}` };
  }
  if (!canton) return { kind: 'unknown' };
  try {
    await canton.intent(orderHash);
    return { kind: 'unknown' };
  } catch (error) {
    const closed = cantonClosure(error);
    if (!closed) throw error;
    return closed.closure === 'settled' ? { kind: 'settled' } : { kind: 'contradicted', intent: `${closed.closure}: ${closed.detail}`.slice(0, 256) };
  }
}

/** Settled closes the settlement; a contradiction is only reported, never trusted to book a loss over a final settle. */
export async function settleConfirmed(read: ConfirmedIntentRead, close: () => Promise<unknown>, contradicted: (intent: string) => void): Promise<void> {
  switch (read.kind) {
    case 'settled':
      await close();
      return;
    case 'contradicted':
      contradicted(read.intent);
      return;
    case 'unknown':
      return;
    default:
      assertNever(read);
  }
}
