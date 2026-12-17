import { type Create, type DamlTransaction_Node, Metadata, PreparedTransaction, type Value } from '@canton-network/core-ledger-proto';
import { hashPreparedTransaction } from '@canton-network/core-tx-visualizer';
import { bytesToHex } from '@noble/hashes/utils.js';
import { concat, decodePreparedTransaction, hashPreparedTransactionV2, int32, multiHashInput } from './hashing';
import { readPreparedTransaction } from './prepared';

type NodeType = Extract<DamlTransaction_Node['versionedNode'], { oneofKind: 'v1' }>['v1']['nodeType'];
const node = (nodeId: string, nodeType: NodeType): DamlTransaction_Node => ({ nodeId, versionedNode: { oneofKind: 'v1', v1: { nodeType } } });
const template = { packageId: 'ab'.repeat(32), moduleName: 'Cancore.Intent.Delivery', entityName: 'DeliveryOrder' };
const party = 'op::1220aa';
const key: NonNullable<Create['key']> = { key: { packageName: 'cancore-intent', templateId: template, key: { sum: { oneofKind: 'party', party } }, hash: new Uint8Array(32) }, maintainers: [party] };
const unit = (): Value => ({ sum: { oneofKind: 'unit', unit: {} } });
const fetchOf = (contractId: string): NodeType => ({
  oneofKind: 'fetch',
  fetch: { lfVersion: '2.1', contractId, packageName: 'cancore-intent', templateId: template, signatories: [party], stakeholders: [party], actingParties: [party], byKey: false },
});

/** Exercise 0 over create 1 and fetch 2, one input contract: every place a V2-uncovered field can sit. */
function transaction(): PreparedTransaction {
  const nodes = [
    node('0', {
      oneofKind: 'exercise',
      exercise: {
        lfVersion: '2.1', contractId: '01'.repeat(34), packageName: 'cancore-intent', templateId: template, signatories: [party], stakeholders: [party],
        actingParties: [party], choiceId: 'Fill', chosenValue: unit(), consuming: true, children: ['1', '2'], choiceObservers: [], byKey: false, externalCallResults: [],
      },
    }),
    node('1', { oneofKind: 'create', create: { lfVersion: '2.1', contractId: '02'.repeat(34), packageName: 'cancore-intent', templateId: template, argument: unit(), signatories: [party], stakeholders: [party] } }),
    node('2', fetchOf('03'.repeat(34))),
  ];
  return PreparedTransaction.create({
    transaction: { version: '2.1', roots: ['0'], nodes, nodeSeeds: [{ nodeId: 0, seed: new Uint8Array(32).fill(1) }, { nodeId: 1, seed: new Uint8Array(32).fill(2) }] },
    metadata: {
      submitterInfo: { actAs: [party], commandId: 'cmd' },
      synchronizerId: 'global-domain::1220dso',
      mediatorGroup: 0,
      transactionUuid: '00000000-0000-4000-8000-000000000000',
      preparationTime: 1_000_000_000_000_000n,
      inputContracts: [{
        contract: { oneofKind: 'v1', v1: { lfVersion: '2.1', contractId: '01'.repeat(34), packageName: 'cancore-intent', templateId: template, argument: unit(), signatories: [party], stakeholders: [party] } },
        createdAt: 1_000_000_000_000_000n,
        eventBlob: new Uint8Array(),
      }],
      globalKeyMapping: [],
    },
  });
}

const v1 = (tx: PreparedTransaction, nodeId: string): NodeType => {
  const versioned = tx.transaction!.nodes.find((n) => n.nodeId === nodeId)!.versionedNode;
  if (versioned.oneofKind !== 'v1') throw new Error('not v1');
  return versioned.v1.nodeType;
};
const edited = (edit: (tx: PreparedTransaction) => void): PreparedTransaction => {
  const tx = transaction();
  edit(tx);
  return tx;
};
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const library = (tx: PreparedTransaction): Promise<string> => hashPreparedTransaction(tx, 'hex');

describe('BUG-1903: hashing scheme V2 hashes every field it is given, or refuses the transaction', () => {
  test('the honest shape hashes as Digital Asset’s library hashes it', async () => {
    expect(bytesToHex(hashPreparedTransactionV2(transaction()))).toBe(await library(transaction()));
  });

  test('TC-SDK-1903-01: an unknown protobuf field, which no hash covers, is refused at decoding', async () => {
    const bytes = PreparedTransaction.toBinary(transaction());
    // Field 99, varint 1: a field this schema has no name for.
    const tampered = concat(bytes, Uint8Array.of(0x98, 0x06, 0x01));
    // Read leniently, the extra field rides along under the honest hash.
    expect(bytesToHex(hashPreparedTransactionV2(PreparedTransaction.fromBinary(tampered)))).toBe(bytesToHex(hashPreparedTransactionV2(transaction())));
    expect(() => decodePreparedTransaction(b64(tampered))).toThrow(/99/);
    await expect(hashPreparedTransaction(b64(tampered), 'hex')).rejects.toThrow('unknown field 99');
    expect(() => decodePreparedTransaction(b64(bytes))).not.toThrow();
    // The same field inside the metadata: read leniently there, then written back with the message.
    const honest = transaction();
    const metadata = Metadata.fromBinary(concat(Metadata.toBinary(honest.metadata!), Uint8Array.of(0x98, 0x06, 0x01)));
    expect(() => decodePreparedTransaction(b64(PreparedTransaction.toBinary({ ...honest, metadata })))).toThrow(/99/);
  });

  test('TC-SDK-1903-02: a global key mapping, which no LF 2.1 transaction has and scheme V2 does not hash, is refused', () => {
    const tx = edited((t) => { t.metadata!.globalKeyMapping = [{ key: key.key, value: { sum: { oneofKind: 'contractId', contractId: '01'.repeat(34) } } }]; });
    expect(() => hashPreparedTransactionV2(tx)).toThrow('metadata: a global key mapping is not covered by hashing scheme V2');
  });

  test.each<[string, (tx: PreparedTransaction) => void]>([
    ['metadata.maxRecordTime', (tx) => { tx.metadata!.maxRecordTime = 1n; }],
    ['metadata.maxRecordTime of 0', (tx) => { tx.metadata!.maxRecordTime = 0n; }],
    ['create.key', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.key = key; }],
    ['exercise.key', (tx) => { const t = v1(tx, '0'); if (t.oneofKind === 'exercise') t.exercise.key = key; }],
    ['exercise.byKey', (tx) => { const t = v1(tx, '0'); if (t.oneofKind === 'exercise') t.exercise.byKey = true; }],
    ['exercise.externalCallResults', (tx) => { const t = v1(tx, '0'); if (t.oneofKind === 'exercise') t.exercise.externalCallResults = [{ extensionId: 'x', functionId: 'f', config: new Uint8Array(), input: new Uint8Array(), output: new Uint8Array() }]; }],
    ['fetch.key', (tx) => { const t = v1(tx, '2'); if (t.oneofKind === 'fetch') t.fetch.key = key; }],
    ['fetch.byKey', (tx) => { const t = v1(tx, '2'); if (t.oneofKind === 'fetch') t.fetch.byKey = true; }],
    ['an input contract’s key', (tx) => { const c = tx.metadata!.inputContracts[0]!.contract; if (c.oneofKind === 'v1') c.v1.key = key; }],
  ])('TC-SDK-1903-02: %s, which scheme V2 does not hash, is refused as the library refuses it', async (_field, edit) => {
    const tx = edited(edit);
    expect(() => hashPreparedTransactionV2(tx)).toThrow('is not covered by hashing scheme V2');
    await expect(library(tx)).rejects.toThrow('not covered by hashing scheme V2');
  });

  test.each<[string, (tx: PreparedTransaction) => void]>([
    ['the transaction', (tx) => { tx.transaction!.version = '2.2'; }],
    ['a create', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.lfVersion = '2.dev'; }],
    ['an exercise', (tx) => { const t = v1(tx, '0'); if (t.oneofKind === 'exercise') t.exercise.lfVersion = '2'; }],
    ['a fetch', (tx) => { const t = v1(tx, '2'); if (t.oneofKind === 'fetch') t.fetch.lfVersion = '2.2'; }],
    ['an input contract', (tx) => { const c = tx.metadata!.inputContracts[0]!.contract; if (c.oneofKind === 'v1') c.v1.lfVersion = '2.2'; }],
  ])('TC-SDK-1903-03: an LF version other than 2.1 on %s is refused as the library refuses it', async (_where, edit) => {
    const tx = edited(edit);
    expect(() => hashPreparedTransactionV2(tx)).toThrow('hashes LF version 2.1 only');
    await expect(library(tx)).rejects.toThrow('LF version 2.1 only');
  });

  test('TC-SDK-1903-04: a transaction without roots and a node no root reaches are refused as the library refuses them', async () => {
    const rootless = edited((tx) => { tx.transaction!.roots = []; });
    expect(() => hashPreparedTransactionV2(rootless)).toThrow('the transaction has no roots');
    await expect(library(rootless)).rejects.toThrow('no roots');
    // The orphan is a fetch: shown by a view of the transaction, left out of the hash.
    const orphan = edited((tx) => { tx.transaction!.nodes.push(node('3', fetchOf('04'.repeat(34)))); });
    expect(() => hashPreparedTransactionV2(orphan)).toThrow('node 3 is not reachable from any root');
    await expect(library(orphan)).rejects.toThrow('not reachable from any root');
  });

  test('TC-SDK-1903-05: a list of 200 000 values hashes as the library hashes it, with no stack overflow', async () => {
    const tx = edited((t) => {
      const c = v1(t, '1');
      if (c.oneofKind === 'create') c.create.argument = { sum: { oneofKind: 'list', list: { elements: Array.from({ length: 200_000 }, unit) } } };
    });
    expect(bytesToHex(hashPreparedTransactionV2(tx))).toBe(await library(tx));
  }, 30_000);

  const nested = (levels: number, wrap: (value: Value) => Value): Value => {
    let value = unit();
    for (let i = 1; i < levels; i++) value = wrap(value);
    return value;
  };
  test.each<[string, (value: Value) => Value]>([
    ['optional', (value) => ({ sum: { oneofKind: 'optional', optional: { value } } })],
    ['list', (value) => ({ sum: { oneofKind: 'list', list: { elements: [value] } } })],
    ['textMap', (value) => ({ sum: { oneofKind: 'textMap', textMap: { entries: [{ key: 'k', value }] } } })],
    ['record', (value) => ({ sum: { oneofKind: 'record', record: { fields: [{ label: 'f', value }] } } })],
    ['variant', (value) => ({ sum: { oneofKind: 'variant', variant: { constructor: 'V', value } } })],
    ['genMap key', (value) => ({ sum: { oneofKind: 'genMap', genMap: { entries: [{ key: value, value: unit() }] } } })],
    ['genMap value', (value) => ({ sum: { oneofKind: 'genMap', genMap: { entries: [{ key: unit(), value }] } } })],
  ])('TC-SDK-1903-06: a value nested 101 levels through %s hashes as the library hashes it; 102 and 10 000 levels are refused, not a stack overflow', async (_kind, wrap) => {
    const withArgument = (argument: Value) => edited((t) => { const c = v1(t, '1'); if (c.oneofKind === 'create') c.create.argument = argument; });
    const deepest = withArgument(nested(101, wrap));
    expect(bytesToHex(hashPreparedTransactionV2(deepest))).toBe(await library(deepest));
    for (const levels of [102, 10_000]) {
      expect(() => hashPreparedTransactionV2(withArgument(nested(levels, wrap)))).toThrow('a value is nested deeper than 101 levels');
    }
    await expect(library(withArgument(nested(102, wrap)))).rejects.toThrow('nested deeper than 101 levels');
  });

  const rollbackOver = (i: number): NodeType => ({ oneofKind: 'rollback', rollback: { children: [`${i + 1}`] } });
  const exerciseOver = (i: number): NodeType => {
    const t = v1(transaction(), '0');
    if (t.oneofKind !== 'exercise') throw new Error('not an exercise');
    return { oneofKind: 'exercise', exercise: { ...t.exercise, children: [`${i + 1}`] } };
  };
  /** `levels` levels of nodes: a chain of rollbacks or exercises over one fetch. */
  const chain = (levels: number, over: (i: number) => NodeType): PreparedTransaction => edited((tx) => {
    const nodes = Array.from({ length: levels - 1 }, (_, i) => node(`${i}`, over(i)));
    const nodeSeeds = over === exerciseOver ? nodes.map((_, i) => ({ nodeId: i, seed: new Uint8Array(32).fill(i % 256) })) : [];
    tx.transaction = { version: '2.1', roots: ['0'], nodes: [...nodes, node(`${levels - 1}`, fetchOf('03'.repeat(34)))], nodeSeeds };
  });
  test.each([['rollbacks', rollbackOver], ['exercises', exerciseOver]] as const)('TC-SDK-1903-07: %s 100 levels deep hash as the library hashes them; 101 levels and 9 000 levels are refused, not a stack overflow', async (_kind, over) => {
    expect(bytesToHex(hashPreparedTransactionV2(chain(100, over)))).toBe(await library(chain(100, over)));
    expect(() => hashPreparedTransactionV2(chain(101, over))).toThrow('nodes are nested deeper than 100 levels');
    await expect(library(chain(101, over))).rejects.toThrow('nested deeper than 100 levels');
    expect(() => hashPreparedTransactionV2(chain(9_000, over))).toThrow('nodes are nested deeper than 100 levels');
  }, 30_000);

  const wide = (count: number): PreparedTransaction => edited((tx) => {
    const nodes = Array.from({ length: count }, (_, i) => node(`${i}`, fetchOf('03'.repeat(34))));
    tx.transaction = { version: '2.1', roots: nodes.map((n) => n.nodeId), nodes, nodeSeeds: [] };
  });
  test('TC-SDK-1903-08: 10 000 nodes hash as the library hashes them; 10 001 are refused before any is hashed, as the library refuses them', async () => {
    expect(bytesToHex(hashPreparedTransactionV2(wide(10_000)))).toBe(await library(wide(10_000)));
    expect(() => hashPreparedTransactionV2(wide(10_001))).toThrow('the transaction has 10001 nodes, more than 10000');
    await expect(library(wide(10_001))).rejects.toThrow('the limit is 10000');
  }, 30_000);

  test.each<[string, (tx: PreparedTransaction) => void, string, string]>([
    ['a node id that is not decimal', (tx) => { tx.transaction!.nodes[2]!.nodeId = '02'; }, '"02" is not a node id', 'INVALID_NODE_ID'],
    ['a node id past int32', (tx) => { tx.transaction!.nodes[2]!.nodeId = '2147483648'; }, '"2147483648" is not a node id', 'INVALID_NODE_ID'],
    ['an empty rollback', (tx) => { tx.transaction!.nodes[2]!.versionedNode = node('2', { oneofKind: 'rollback', rollback: { children: [] } }).versionedNode; }, 'rollback node 2 has no children', 'MISSING_FIELD'],
    ['a missing template id', (tx) => { const t = v1(tx, '2'); if (t.oneofKind === 'fetch') t.fetch.templateId = undefined; }, 'an identifier is missing', 'MISSING_FIELD'],
    ['missing submitter info', (tx) => { tx.metadata!.submitterInfo = undefined; }, 'the metadata has no submitter info', 'MISSING_FIELD'],
    ['a preparation time past 9999', (tx) => { tx.metadata!.preparationTime = 253_402_300_800_000_000n; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['a preparation time of 2^63 (negative as int64, before 0001)', (tx) => { tx.metadata!.preparationTime = 2n ** 63n; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['an input contract created before 0001', (tx) => { tx.metadata!.inputContracts[0]!.createdAt = 2n ** 64n - 62_135_596_800_000_001n; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['a timestamp value past 9999', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.argument = { sum: { oneofKind: 'timestamp', timestamp: '253402300800000000' } }; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['a contract id of odd length, whose last digit no byte would carry', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.contractId = '0'.repeat(67); }, 'not a hex contract id', 'INVALID_HEX'],
    ['a date value past 9999', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.argument = { sum: { oneofKind: 'date', date: 2_932_897 } }; }, 'is outside the range of a Daml date', 'INVALID_VALUE'],
    ['a date value before 0001', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.argument = { sum: { oneofKind: 'date', date: -719_163 } }; }, 'is outside the range of a Daml date', 'INVALID_VALUE'],
    ['a min ledger effective time past 9999', (tx) => { tx.metadata!.minLedgerEffectiveTime = 253_402_300_800_000_000n; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['a max ledger effective time before 0001', (tx) => { tx.metadata!.maxLedgerEffectiveTime = 2n ** 64n - 62_135_596_800_000_001n; }, 'is outside the range of a Daml timestamp', 'INVALID_VALUE'],
    ['a contract id whose high digit is not hex, which would encode as the id one digit lower', (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.contractId = 'g2' + '02'.repeat(33); }, 'not a hex contract id', 'INVALID_HEX'],
    ['a mediator group past int32, which would wrap to a negative group', (tx) => { tx.metadata!.mediatorGroup = 2 ** 31; }, '2147483648 is not an int32', 'INVALID_VALUE'],
    ['a mediator group below int32, which would wrap to a positive group', (tx) => { tx.metadata!.mediatorGroup = -(2 ** 31) - 1; }, '-2147483649 is not an int32', 'INVALID_VALUE'],
    ...['0:', '0`'].map((digits): [string, (tx: PreparedTransaction) => void, string, string] => [
      `a contract id with ${digits[1]}, the character next to the hex digits, which would encode as another id`,
      (tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.contractId = digits + '02'.repeat(33); }, 'not a hex contract id', 'INVALID_HEX',
    ]),
  ])('TC-SDK-1903-09: %s is refused, as the library refuses it', async (_what, edit, message, code) => {
    const tx = edited(edit);
    expect(() => hashPreparedTransactionV2(tx)).toThrow(message);
    await expect(library(tx)).rejects.toMatchObject({ code });
  });

  test('TC-SDK-1903-10: the edges of Daml’s time and date range and the largest node id hash as the library hashes them, and a contract id of megabytes is read without a stack overflow', async () => {
    const edges = edited((tx) => {
      tx.metadata!.preparationTime = 253_402_300_799_999_999n;
      tx.metadata!.inputContracts[0]!.createdAt = 2n ** 64n - 62_135_596_800_000_000n;
      const t = v1(tx, '1');
      if (t.oneofKind === 'create') t.create.argument = { sum: { oneofKind: 'list', list: { elements: [{ sum: { oneofKind: 'date', date: -719_162 } }, { sum: { oneofKind: 'date', date: 2_932_896 } }] } } };
      tx.transaction!.nodes[2]!.nodeId = '2147483647';
      const e = v1(tx, '0');
      if (e.oneofKind === 'exercise') e.exercise.children = ['1', '2147483647'];
    });
    expect(bytesToHex(hashPreparedTransactionV2(edges))).toBe(await library(edges));
    const huge = edited((tx) => { const t = v1(tx, '1'); if (t.oneofKind === 'create') t.create.argument = { sum: { oneofKind: 'contractId', contractId: 'ab'.repeat(5_000_000) } }; });
    expect(hashPreparedTransactionV2(huge)).toHaveLength(32);
  }, 30_000);

  test('TC-SDK-1903-11: a wallet reading a prepared transaction meets the hash’s limits before its view walks the nodes', () => {
    // 10 001 nodes, the last one reusing id 0: the view would refuse the repeat, the hash refuses the count first.
    const tx = wide(10_001);
    tx.transaction!.nodes[10_000]!.nodeId = '0';
    expect(() => readPreparedTransaction(b64(PreparedTransaction.toBinary(tx)))).toThrow('the transaction has 10001 nodes, more than 10000');
  }, 30_000);

  test.each([1.5, Number.NaN, -(2 ** 31) - 1, 2 ** 31])('TC-SDK-1903-13: int32(%p) is refused, not truncated or wrapped', (value) => {
    expect(() => int32(value)).toThrow(`${value} is not an int32`);
  });

  test('TC-SDK-1903-12: the topology multihash input of 300 000 hashes is built without a stack overflow', () => {
    const hashes = Array.from({ length: 300_000 }, (_, i) => Uint8Array.of(i >> 16, (i >> 8) & 0xff, i & 0xff));
    const input = multiHashInput(hashes);
    expect(input).toHaveLength(4 + 300_000 * 7);
    expect(bytesToHex(input.subarray(0, 11))).toBe('000493e000000003000000');
  }, 30_000);
});
