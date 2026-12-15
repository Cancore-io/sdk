/**
 * BUG-1903 on the intent stand: the transactions the participant itself prepares pass every check @cancore/wallet's
 * V2 hashing now makes (no unknown field, no field V2 leaves out, LF 2.1, every node reached from a root, times in
 * Daml's range) and hash to the participant's own hash; the same bytes with one such field added are refused. Interactive submission,
 * prepare only: nothing is committed, the factory is never archived.
 *
 * Skipped without INTENT_STAND_ENV; with it, the keys come from the environment (`set -a; . "$INTENT_STAND_ENV"`).
 */
import { readPreparedTransaction } from '@cancore/wallet/canton';
import { concat, decodePreparedTransaction } from '@cancore/wallet/canton/proto';
import { PreparedTransaction } from '@canton-network/core-ledger-proto';
import { cantonToken, env, ledger } from './stand/canton-ledger';

const live = process.env.INTENT_STAND_ENV ? describe : describe.skip;
const PIN = '#cancore-intent:Intent.RegistryFactoryPin:RegistryFactoryPin';
const FACTORY = '#cancore-intent:Intent.SwapIntent:IntentFactory';
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

live('BUG-1903: a participant-prepared transaction carries no field scheme V2 refuses', () => {
  test('TC-SDK-1903-STAND-01 (BUG-1903): a create-and-archive and an exercise on a disclosed contract hash to the participant’s hash; an unknown field, maxRecordTime, an orphan node or another LF version added to their bytes is refused', async () => {
    const operator = env('INTENT_OPERATOR_PARTY_ID');
    const token = await cantonToken();
    const { connectedSynchronizers } = await ledger<{ connectedSynchronizers: { synchronizerId: string }[] }>(
      `/v2/state/connected-synchronizers?party=${encodeURIComponent(operator)}`, token,
    );
    const [synchronizer] = connectedSynchronizers;
    if (!synchronizer) throw new Error(`the operator ${operator} is connected to no synchronizer`);
    const prepare = (command: unknown, tag: string) => ledger<{ preparedTransaction: string; preparedTransactionHash: string }>('/v2/interactive-submission/prepare', token, {
      commandId: `bug-1903-${tag}-${Date.now()}`, actAs: [operator], readAs: [], commands: [command], packageIdSelectionPreference: [], synchronizerId: synchronizer.synchronizerId,
    });
    const createAndArchive = await prepare({
      CreateAndExerciseCommand: {
        templateId: PIN,
        createArguments: { operator, instrumentId: { admin: env('CNRX_ADMIN_PARTY'), id: 'CNRX' }, allocationFactory: env('STAND_INTENT_FACTORY_CID'), settlementFactory: null, transfer: null },
        choice: 'Archive',
        choiceArgument: {},
      },
    }, 'pin');
    // An exercise on a live contract: the participant lists it among the input contracts.
    const archiveFactory = await prepare({ ExerciseCommand: { templateId: FACTORY, contractId: env('STAND_INTENT_FACTORY_CID'), choice: 'Archive', choiceArgument: {} } }, 'factory');

    for (const prepared of [createAndArchive, archiveFactory]) {
      expect(b64(readPreparedTransaction(prepared.preparedTransaction).hash)).toBe(prepared.preparedTransactionHash);
      const decoded = decodePreparedTransaction(prepared.preparedTransaction);
      const refused = (edit: (tx: PreparedTransaction) => void, message: string | RegExp) => {
        const tampered = PreparedTransaction.clone(decoded);
        edit(tampered);
        expect(() => readPreparedTransaction(b64(PreparedTransaction.toBinary(tampered)))).toThrow(message);
      };
      expect(() => readPreparedTransaction(b64(concat(PreparedTransaction.toBinary(decoded), Uint8Array.of(0x98, 0x06, 0x01))))).toThrow(/99/);
      refused((tx) => { tx.metadata!.maxRecordTime = tx.metadata!.preparationTime; }, 'maxRecordTime is not covered by hashing scheme V2');
      refused((tx) => { tx.transaction!.nodes.push({ ...tx.transaction!.nodes[0]!, nodeId: '999' }); }, 'node 999 is not reachable from any root');
      refused((tx) => { tx.transaction!.version = '2.2'; }, 'hashes LF version 2.1 only');
    }
    const inputs = decodePreparedTransaction(archiveFactory.preparedTransaction).metadata!.inputContracts;
    expect(inputs.map((c) => (c.contract.oneofKind === 'v1' ? c.contract.v1.contractId : ''))).toContain(env('STAND_INTENT_FACTORY_CID'));
  }, 120_000);
});
