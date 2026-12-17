/**
 * BUG-1905 on the intent stand: a transaction the participant itself prepares that is not an intent root is never
 * signed under an intent signing policy — not with the operation left out, not under an operation name the wallet
 * does not know, not as a bare hash without its bytes. The same leg without a policy is signed, so the refusal is
 * the policy's. Interactive submission, prepare only: nothing is committed.
 *
 * Skipped without INTENT_STAND_ENV; with it, the keys come from the environment (`set -a; . "$INTENT_STAND_ENV"`).
 */
import { describe, expect, jest, test } from '@jest/globals';
import { IntentTransactionRefusedError, type IntentSigningPolicy } from '@cancore/wallet/canton';
import { signLegs, UnexpectedLegError, type HashSigner, type OperationLeg } from '@cancore/wallet/operations';
import { cantonToken, env, ledger } from './stand/canton-ledger';

const live = process.env.INTENT_STAND_ENV ? describe : describe.skip;
const PIN = '#cancore-intent:Intent.RegistryFactoryPin:RegistryFactoryPin';

live('BUG-1905: an intent signing policy over a participant-prepared transaction', () => {
  test('TC-SDK-1905-STAND-01 (BUG-1905): the participant’s create-and-archive is refused under a policy with no operation, an unknown operation or no prepared bytes, and signed without one', async () => {
    const operator = env('INTENT_OPERATOR_PARTY_ID');
    const admin = env('CNRX_ADMIN_PARTY');
    const token = await cantonToken();
    const { connectedSynchronizers } = await ledger<{ connectedSynchronizers: { synchronizerId: string }[] }>(
      `/v2/state/connected-synchronizers?party=${encodeURIComponent(operator)}`, token,
    );
    const [synchronizer] = connectedSynchronizers;
    if (!synchronizer) throw new Error(`the operator ${operator} is connected to no synchronizer`);
    // A create node and an exercise node as two roots, none an intent choice; the pin's factory id is never fetched.
    const createAndArchive = {
      CreateAndExerciseCommand: {
        templateId: PIN,
        createArguments: { operator, instrumentId: { admin, id: 'CNRX' }, allocationFactory: env('STAND_INTENT_FACTORY_CID'), settlementFactory: null, transfer: null },
        choice: 'Archive',
        choiceArgument: {},
      },
    };
    const prepared = await ledger<{ preparedTransaction: string; preparedTransactionHash: string }>('/v2/interactive-submission/prepare', token, {
      commandId: `bug-1905-${Date.now()}`, actAs: [operator], readAs: [], commands: [createAndArchive], packageIdSelectionPreference: [], synchronizerId: synchronizer.synchronizerId,
    });

    const key: HashSigner & { signPreparedHash: jest.Mock<(hash: string) => Promise<string>> } = {
      signMessage: jest.fn(async () => 'never'),
      signPreparedHash: jest.fn(async (hash: string) => `sig:${hash}`),
    };
    const leg: OperationLeg = { legId: 'leg-0', kind: 'transfer', hash: prepared.preparedTransactionHash, preparedTransaction: prepared.preparedTransaction };
    const intentPolicy: IntentSigningPolicy = { owner: operator, admin };

    await expect(signLegs(key, [leg], { intentPolicy })).rejects.toThrow(IntentTransactionRefusedError);
    await expect(signLegs(key, [leg], { intentPolicy })).rejects.toThrow(/expected one root action|root is not a choice of an allowed cancore-intent package/);
    await expect(signLegs(key, [leg], { operation: 'intent.renew', intentPolicy })).rejects.toThrow(UnexpectedLegError);
    await expect(signLegs(key, [{ legId: leg.legId, kind: leg.kind, hash: leg.hash }], { intentPolicy })).rejects.toThrow(UnexpectedLegError);
    expect(key.signPreparedHash).not.toHaveBeenCalled();

    await expect(signLegs(key, [leg])).resolves.toEqual([{ legId: 'leg-0', signature: `sig:${prepared.preparedTransactionHash}` }]);
  }, 120_000);
});
