/**
 * BUG-1898 on the intent stand: a transaction the participant itself prepares seeds every create and exercise node
 * with 32 bytes, so @cancore/wallet's checked V2 hashing recomputes the participant's own hash from its bytes; the
 * same bytes with one seed changed in length are refused. Interactive submission, prepare only: nothing is committed.
 *
 * Skipped without INTENT_STAND_ENV; with it, the keys come from the environment (`set -a; . "$INTENT_STAND_ENV"`).
 */
import { readPreparedTransaction } from '@cancore/wallet/canton';
import { concat, decodePreparedTransaction } from '@cancore/wallet/canton/proto';
import { PreparedTransaction } from '@canton-network/core-ledger-proto';
import { cantonToken, env, ledger } from './stand/canton-ledger';

const live = process.env.INTENT_STAND_ENV ? describe : describe.skip;
const PIN = '#cancore-intent:Intent.RegistryFactoryPin:RegistryFactoryPin';
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

live('BUG-1898: node seeds of a participant-prepared transaction', () => {
  test('TC-SDK-1898-STAND-01 (BUG-1898): the participant’s create-and-archive hashes to its own hash under the checked seeds; the same bytes with a seed of 0, 31 or 33 bytes are refused', async () => {
    const operator = env('INTENT_OPERATOR_PARTY_ID');
    const token = await cantonToken();
    const { connectedSynchronizers } = await ledger<{ connectedSynchronizers: { synchronizerId: string }[] }>(
      `/v2/state/connected-synchronizers?party=${encodeURIComponent(operator)}`, token,
    );
    const [synchronizer] = connectedSynchronizers;
    if (!synchronizer) throw new Error(`the operator ${operator} is connected to no synchronizer`);
    // A create node and an exercise node, each seeded by the participant; the pin's factory id is never fetched.
    const createAndArchive = {
      CreateAndExerciseCommand: {
        templateId: PIN,
        createArguments: { operator, instrumentId: { admin: env('CNRX_ADMIN_PARTY'), id: 'CNRX' }, allocationFactory: env('STAND_INTENT_FACTORY_CID'), settlementFactory: null, transfer: null },
        choice: 'Archive',
        choiceArgument: {},
      },
    };
    const prepared = await ledger<{ preparedTransaction: string; preparedTransactionHash: string }>('/v2/interactive-submission/prepare', token, {
      commandId: `bug-1898-${Date.now()}`, actAs: [operator], readAs: [], commands: [createAndArchive], packageIdSelectionPreference: [], synchronizerId: synchronizer.synchronizerId,
    });

    const decoded = decodePreparedTransaction(prepared.preparedTransaction);
    const kinds = decoded.transaction!.nodes.map((n) => (n.versionedNode.oneofKind === 'v1' ? n.versionedNode.v1.nodeType.oneofKind : undefined));
    expect(kinds).toEqual(expect.arrayContaining(['create', 'exercise']));
    expect(decoded.transaction!.nodeSeeds.map((s) => s.seed.length)).toEqual(kinds.filter((k) => k === 'create' || k === 'exercise').map(() => 32));
    expect(b64(readPreparedTransaction(prepared.preparedTransaction).hash)).toBe(prepared.preparedTransactionHash);

    for (const [length, edit] of [[0, () => new Uint8Array(0)], [31, (s: Uint8Array) => s.slice(1)], [33, (s: Uint8Array) => concat(s, 0)]] as const) {
      const tampered = PreparedTransaction.clone(decoded);
      const [first] = tampered.transaction!.nodeSeeds;
      first!.seed = edit(first!.seed);
      expect(() => readPreparedTransaction(b64(PreparedTransaction.toBinary(tampered)))).toThrow(`has a ${length}-byte seed, not 32`);
    }
  }, 120_000);
});
