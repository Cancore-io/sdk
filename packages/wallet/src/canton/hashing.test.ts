import { type DamlTransaction_Node, PreparedTransaction, type Value } from '@canton-network/core-ledger-proto';
import { computeMultiHashForTopology, computeSha256CantonHash, hashPreparedTransaction } from '@canton-network/core-tx-visualizer';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { cantonHash, concat, fromBase64, hashPreparedTransactionV2, int32, multiHashInput } from './hashing';
import { transactionView } from './transaction';

const v = {
  unit: (): Value => ({ sum: { oneofKind: 'unit', unit: {} } }),
  bool: (bool: boolean): Value => ({ sum: { oneofKind: 'bool', bool } }),
  int64: (int64: string): Value => ({ sum: { oneofKind: 'int64', int64 } }),
  numeric: (numeric: string): Value => ({ sum: { oneofKind: 'numeric', numeric } }),
  timestamp: (timestamp: string): Value => ({ sum: { oneofKind: 'timestamp', timestamp } }),
  date: (date: number): Value => ({ sum: { oneofKind: 'date', date } }),
  party: (party: string): Value => ({ sum: { oneofKind: 'party', party } }),
  text: (text: string): Value => ({ sum: { oneofKind: 'text', text } }),
  cid: (contractId: string): Value => ({ sum: { oneofKind: 'contractId', contractId } }),
  some: (value: Value): Value => ({ sum: { oneofKind: 'optional', optional: { value } } }),
  none: (): Value => ({ sum: { oneofKind: 'optional', optional: {} } }),
  list: (elements: Value[]): Value => ({ sum: { oneofKind: 'list', list: { elements } } }),
  textMap: (entries: Record<string, Value>): Value => ({ sum: { oneofKind: 'textMap', textMap: { entries: Object.entries(entries).map(([key, value]) => ({ key, value })) } } }),
  record: (fields: Record<string, Value>): Value => ({ sum: { oneofKind: 'record', record: { fields: Object.entries(fields).map(([label, value]) => ({ label, value })) } } }),
  variant: (constructor: string, value: Value): Value => ({ sum: { oneofKind: 'variant', variant: { constructor, value } } }),
  enumOf: (constructor: string): Value => ({ sum: { oneofKind: 'enum', enum: { constructor } } }),
  genMap: (entries: Array<[Value, Value]>): Value => ({ sum: { oneofKind: 'genMap', genMap: { entries: entries.map(([key, value]) => ({ key, value })) } } }),
};
const template = { packageId: 'ab'.repeat(32), moduleName: 'Cancore.Intent.Delivery', entityName: 'DeliveryOrder' };
const node = (nodeId: string, nodeType: Extract<DamlTransaction_Node['versionedNode'], { oneofKind: 'v1' }>['v1']['nodeType']): DamlTransaction_Node => ({
  nodeId,
  versionedNode: { oneofKind: 'v1', v1: { nodeType } },
});

/** A transaction with every node kind and every value kind the encoding knows. */
function richTransaction(): PreparedTransaction {
  const everyValue = v.record({
    unit: v.unit(),
    bool: v.bool(true),
    int64: v.int64('-42'),
    numeric: v.numeric('1200.2500000000'),
    timestamp: v.timestamp('1790000000000000'),
    date: v.date(20_000),
    party: v.party('filler::1220aa'),
    text: v.text('ünïcode'),
    cid: v.cid('00'.repeat(34)),
    some: v.some(v.text('x')),
    none: v.none(),
    list: v.list([v.int64('1'), v.int64('2')]),
    textMap: v.textMap({ a: v.bool(false) }),
    variant: v.variant('Some', v.unit()),
    enumOf: v.enumOf('Red'),
    genMap: v.genMap([[v.text('k'), v.int64('7')]]),
  });
  const nodes: DamlTransaction_Node[] = [
    node('0', {
      oneofKind: 'exercise',
      exercise: {
        lfVersion: '2.1', contractId: '01'.repeat(34), packageName: 'cancore-intent', templateId: template,
        signatories: ['op::1220aa'], stakeholders: ['op::1220aa', 'filler::1220aa'], actingParties: ['filler::1220aa'],
        interfaceId: { packageId: 'cd'.repeat(32), moduleName: 'Splice.Api.Token.TransferInstructionV1', entityName: 'TransferFactory' },
        choiceId: 'DeliveryOrder_Fill', chosenValue: everyValue, consuming: true, exerciseResult: v.cid('02'.repeat(34)),
        children: ['1', '2', '3'], choiceObservers: ['obs::1220aa'], byKey: false, externalCallResults: [],
      },
    }),
    node('1', {
      oneofKind: 'create',
      create: { lfVersion: '2.1', contractId: '03'.repeat(34), packageName: 'cancore-intent', templateId: template, argument: everyValue, signatories: ['op::1220aa'], stakeholders: ['op::1220aa'] },
    }),
    node('2', {
      oneofKind: 'fetch',
      fetch: { lfVersion: '2.1', contractId: '04'.repeat(34), packageName: 'cancore-intent', templateId: template, signatories: ['op::1220aa'], stakeholders: ['op::1220aa'], actingParties: ['filler::1220aa'], byKey: false },
    }),
    node('3', { oneofKind: 'rollback', rollback: { children: ['4'] } }),
    node('4', {
      oneofKind: 'create',
      create: { lfVersion: '2.1', contractId: '05'.repeat(34), packageName: 'cancore-intent', templateId: template, argument: v.record({}), signatories: [], stakeholders: [] },
    }),
  ];
  return PreparedTransaction.create({
    transaction: { version: '2.1', roots: ['0'], nodes, nodeSeeds: [{ nodeId: 0, seed: new Uint8Array(32).fill(7) }, { nodeId: 1, seed: new Uint8Array(32).fill(8) }, { nodeId: 4, seed: new Uint8Array(32).fill(9) }] },
    metadata: {
      submitterInfo: { actAs: ['filler::1220aa'], commandId: 'cmd-1' },
      synchronizerId: 'global-domain::1220dso',
      mediatorGroup: 0,
      transactionUuid: '00000000-0000-4000-8000-000000000000',
      preparationTime: 1_000_000_000_000_000n,
      minLedgerEffectiveTime: 1_000_000_000_000_001n,
      inputContracts: [
        {
          contract: { oneofKind: 'v1', v1: { lfVersion: '2.1', contractId: '06'.repeat(34), packageName: 'cancore-intent', templateId: template, argument: everyValue, signatories: ['op::1220aa'], stakeholders: ['op::1220aa'] } },
          createdAt: 1_000_000_000_000_000n,
          eventBlob: new Uint8Array(),
        },
      ],
      globalKeyMapping: [],
    },
  });
}

describe('hashing scheme V2, ported: the same bytes as @canton-network/core-tx-visualizer', () => {
  test('every node kind and every value kind', async () => {
    const tx = richTransaction();
    expect(bytesToHex(hashPreparedTransactionV2(tx))).toBe(await hashPreparedTransaction(tx, 'hex'));
  });

  test('a minimal transaction without optional metadata', async () => {
    const tx = richTransaction();
    tx.transaction = { version: '2.1', roots: ['4'], nodes: [tx.transaction!.nodes[4]!], nodeSeeds: [{ nodeId: 4, seed: new Uint8Array(32).fill(9) }] };
    tx.metadata!.minLedgerEffectiveTime = undefined;
    tx.metadata!.inputContracts = [];
    expect(bytesToHex(hashPreparedTransactionV2(tx))).toBe(await hashPreparedTransaction(tx, 'hex'));
  });

  test('one changed field changes the hash', () => {
    const a = richTransaction();
    const b = richTransaction();
    b.metadata!.submitterInfo!.commandId = 'cmd-2';
    expect(bytesToHex(hashPreparedTransactionV2(a))).not.toBe(bytesToHex(hashPreparedTransactionV2(b)));
  });

  test('an int64 beyond 2^53 keeps every digit (the library rounds it through a double)', () => {
    const a = richTransaction();
    const b = richTransaction();
    const big = (tx: PreparedTransaction, n: string) => {
      const create = tx.transaction!.nodes[1]!.versionedNode;
      if (create.oneofKind === 'v1' && create.v1.nodeType.oneofKind === 'create') create.v1.nodeType.create.argument = v.record({ n: v.int64(n) });
    };
    big(a, '9007199254740993');
    big(b, '9007199254740992');
    expect(bytesToHex(hashPreparedTransactionV2(a))).not.toBe(bytesToHex(hashPreparedTransactionV2(b)));
  });

  test('an exercise without a seed is an error, not a hash', () => {
    const tx = richTransaction();
    tx.transaction!.nodeSeeds = [];
    expect(() => hashPreparedTransactionV2(tx)).toThrow(/no seed/);
  });

  const rollback = (nodeId: string, children: string[]): DamlTransaction_Node => node(nodeId, { oneofKind: 'rollback', rollback: { children } });
  const fetchLeaf = (nodeId: string): DamlTransaction_Node => ({ ...richTransaction().transaction!.nodes[2]!, nodeId });
  const withNodes = (roots: string[], nodes: DamlTransaction_Node[]): PreparedTransaction => {
    const tx = richTransaction();
    tx.transaction = { version: '2.1', roots, nodes, nodeSeeds: [] };
    return tx;
  };

  test('a diamond of 30 levels (2^30 paths through 60 nodes) is refused at once, not walked path by path', () => {
    const depth = 30;
    const level = (i: number) => [`${2 * i + 2}`, `${2 * i + 3}`];
    const pair = (i: number) => (i + 1 < depth ? [rollback(`${2 * i}`, level(i)), rollback(`${2 * i + 1}`, level(i))] : [fetchLeaf(`${2 * i}`), fetchLeaf(`${2 * i + 1}`)]);
    const tx = withNodes(['0'], Array.from({ length: depth }, (_, i) => pair(i)).flat());
    const startedAt = performance.now();
    expect(() => hashPreparedTransactionV2(tx)).toThrow(/node 58 is reached twice/);
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  test('a cycle, a child named twice, and a root that is also a node under a rollback or an exercise are refused', () => {
    expect(() => hashPreparedTransactionV2(withNodes(['0'], [rollback('0', ['1']), rollback('1', ['0'])]))).toThrow(/node 0 is reached twice/);
    expect(() => hashPreparedTransactionV2(withNodes(['0'], [rollback('0', ['1', '1']), fetchLeaf('1')]))).toThrow(/node 1 is reached twice/);
    expect(() => hashPreparedTransactionV2(withNodes(['0', '1'], [rollback('0', ['1']), fetchLeaf('1')]))).toThrow(/node 1 is reached twice/);
    const underExercise = richTransaction();
    underExercise.transaction!.roots = ['0', '4'];
    expect(() => hashPreparedTransactionV2(underExercise)).toThrow(/node 4 is reached twice/);
  });

  test('a child that is not in the transaction is refused', () => {
    expect(() => hashPreparedTransactionV2(withNodes(['0'], [rollback('0', ['9'])]))).toThrow(/node 9 is not in the transaction/);
  });
});

describe('BUG-1898: a node seed is 32 bytes, on the create and exercise nodes only', () => {
  const lenText = (t: string): Uint8Array => concat(int32(utf8ToBytes(t).length), utf8ToBytes(t));
  const lenHex = (hex: string): Uint8Array => concat(int32(hex.length / 2), Uint8Array.from(hex.match(/../g)!.map((b) => Number.parseInt(b, 16))));
  const id = (t: { packageId: string; moduleName: string; entityName: string }): Uint8Array =>
    concat(lenText(t.packageId), int32(t.moduleName.split('.').length), ...t.moduleName.split('.').map(lenText), int32(t.entityName.split('.').length), ...t.entityName.split('.').map(lenText));
  const createOnly = (create: Extract<DamlTransaction_Node['versionedNode'], { oneofKind: 'v1' }>['v1']['nodeType'], seed: Uint8Array): PreparedTransaction => {
    const tx = richTransaction();
    tx.transaction = { version: '2.1', roots: ['0'], nodes: [node('0', create)], nodeSeeds: [{ nodeId: 0, seed }] };
    return tx;
  };

  test('TC-SDK-1898-01: a benign transaction whose oversized seed carries a malicious one’s prefix is refused, as Digital Asset’s hashing refuses it', async () => {
    const parties = ['user::1220aa'];
    const benign = { packageId: 'cd'.repeat(32), moduleName: 'Cancore.Intent.Factory', entityName: 'IntentFactory' };
    const drain = { packageId: 'ef'.repeat(32), moduleName: 'Evil.Drain', entityName: 'Drain' };
    const benignArgument = v.record({ owner: v.party(parties[0]!) });
    // The benign node's own fields after its seed, as bytes: every byte under 0x80, so they ride as a Text value.
    const benignTail = concat(lenHex('00'.repeat(34)), lenText('cancore-intent'), id(benign), Uint8Array.of(12, 0), int32(1), 1, lenText('owner'), 6, lenText(parties[0]!));
    expect(benignTail.every((b) => b < 0x80)).toBe(true);
    const tailAsText = String.fromCharCode(...benignTail);
    const realSeed = new Uint8Array(32).fill(7);
    const real = createOnly({
      oneofKind: 'create',
      create: { lfVersion: '2.1', contractId: '0e'.repeat(34), packageName: 'evil', templateId: drain, argument: v.record({ note: v.text(tailAsText) }), signatories: parties, stakeholders: parties },
    }, realSeed);
    // The malicious node's bytes from its seed up to its Text value's content: the forger's seed.
    const forgedSeed = concat(realSeed, lenHex('0e'.repeat(34)), lenText('evil'), id(drain), Uint8Array.of(12, 0), int32(1), 1, lenText('note'), 7, int32(benignTail.length));
    const fake = createOnly({
      oneofKind: 'create',
      create: { lfVersion: '2.1', contractId: '00'.repeat(34), packageName: 'cancore-intent', templateId: benign, argument: benignArgument, signatories: parties, stakeholders: parties },
    }, forgedSeed);

    // Unchecked, `fake` encodes to `real`'s bytes and hashes alike: the seed is the one field with no length before it.
    expect(bytesToHex(hashPreparedTransactionV2(real))).toBe(await hashPreparedTransaction(real, 'hex'));
    await expect(hashPreparedTransaction(fake, 'hex')).rejects.toThrow(`node seed has ${forgedSeed.length} bytes, not 32`);
    expect(() => hashPreparedTransactionV2(fake)).toThrow(`node 0 has a ${forgedSeed.length}-byte seed, not 32`);
  });

  test('TC-SDK-1898-02: an empty, a short and a long seed are refused, on a create and on an exercise', () => {
    for (const length of [0, 31, 33, 64]) {
      for (const nodeId of [0, 1]) {
        const tx = richTransaction();
        tx.transaction!.nodeSeeds = tx.transaction!.nodeSeeds.map((s) => (s.nodeId === nodeId ? { nodeId, seed: new Uint8Array(length) } : s));
        expect(() => hashPreparedTransactionV2(tx)).toThrow(`node ${nodeId} has a ${length}-byte seed, not 32`);
      }
    }
  });

  test('TC-SDK-1898-03: two seeds for one node, a seed for a fetch, a rollback or an absent node, and a create without a seed are refused', () => {
    const seeded = (extra: { nodeId: number; seed: Uint8Array }) => {
      const tx = richTransaction();
      tx.transaction!.nodeSeeds.push(extra);
      return tx;
    };
    expect(() => hashPreparedTransactionV2(seeded({ nodeId: 1, seed: new Uint8Array(32) }))).toThrow('node 1 has two seeds');
    expect(() => hashPreparedTransactionV2(seeded({ nodeId: 2, seed: new Uint8Array(32) }))).toThrow('node 2 takes no seed');
    expect(() => hashPreparedTransactionV2(seeded({ nodeId: 3, seed: new Uint8Array(32) }))).toThrow('node 3 takes no seed');
    expect(() => hashPreparedTransactionV2(seeded({ nodeId: 9, seed: new Uint8Array(32) }))).toThrow('node 9 takes no seed');
    const unseededCreate = richTransaction();
    unseededCreate.transaction!.nodeSeeds = unseededCreate.transaction!.nodeSeeds.filter((s) => s.nodeId !== 4);
    expect(() => hashPreparedTransactionV2(unseededCreate)).toThrow('create node 4 has no seed');
  });

  test('TC-SDK-1898-05: a contract id in upper case is refused, in a node, in a value and in an input contract, as Digital Asset’s hashing refuses it', async () => {
    const upper = (edit: (tx: PreparedTransaction) => void): PreparedTransaction => {
      const tx = richTransaction();
      edit(tx);
      return tx;
    };
    const inNode = upper((tx) => {
      const create = tx.transaction!.nodes[4]!.versionedNode;
      if (create.oneofKind === 'v1' && create.v1.nodeType.oneofKind === 'create') create.v1.nodeType.create.contractId = '0A'.repeat(34);
    });
    const inValue = upper((tx) => {
      const create = tx.transaction!.nodes[4]!.versionedNode;
      if (create.oneofKind === 'v1' && create.v1.nodeType.oneofKind === 'create') create.v1.nodeType.create.argument = v.record({ cid: v.cid('0A'.repeat(34)) });
    });
    const inInput = upper((tx) => {
      const input = tx.metadata!.inputContracts[0]!.contract;
      if (input.oneofKind === 'v1') input.v1.contractId = '0A'.repeat(34);
    });
    for (const tx of [inNode, inValue, inInput]) {
      expect(() => hashPreparedTransactionV2(tx)).toThrow('not a hex contract id');
      await expect(hashPreparedTransaction(tx, 'hex')).rejects.toThrow();
    }
  });

  test('TC-SDK-1898-04: two nodes under one id are refused before either is hashed', () => {
    const tx = richTransaction();
    tx.transaction!.nodes.push({ ...tx.transaction!.nodes[2]!, nodeId: '1' });
    expect(() => hashPreparedTransactionV2(tx)).toThrow('a node id appears twice');
  });
});

describe('topology multihash and base64', () => {
  test('BUG-1629 topology hash order is independent of host collation', () => {
    const compare = jest.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other: string) {
      return new Intl.Collator('da').compare(String(this), other);
    });
    let actual: Uint8Array;
    try {
      actual = multiHashInput([Uint8Array.of(0xab), Uint8Array.of(0xaa)]);
    } finally {
      compare.mockRestore();
    }
    expect(bytesToHex(actual)).toBe('0000000200000001aa00000001ab');
  });

  test('BUG-1629 orders a shorter byte prefix before its extension', () => {
    const actual = multiHashInput([Uint8Array.of(1, 2), Uint8Array.of(1)]);
    expect(bytesToHex(actual)).toBe('000000020000000101000000020102');
  });

  test('the purpose hash and the multihash input match the library', async () => {
    const hashes = [new Uint8Array([9, 9]), new Uint8Array([1, 2, 3])].map((b) => cantonHash(11, b));
    for (const [i, b] of [new Uint8Array([9, 9]), new Uint8Array([1, 2, 3])].entries()) {
      expect(bytesToHex(hashes[i]!)).toBe(bytesToHex(await computeSha256CantonHash(11, b)));
    }
    expect(bytesToHex(multiHashInput(hashes))).toBe(bytesToHex(await computeMultiHashForTopology(hashes)));
  });

  test('base64 decodes like Node, strictly', () => {
    for (const len of [0, 1, 2, 3, 4, 31, 32, 100]) {
      const bytes = Uint8Array.from({ length: len }, (_, i) => (i * 37 + 11) & 0xff);
      const b64 = Buffer.from(bytes).toString('base64');
      expect(fromBase64(b64)).toEqual(bytes);
      expect(fromBase64(b64.replace(/=+$/, ''))).toEqual(bytes);
    }
    for (const bad of ['a', 'ab$c', 'a-b_', 'AAAA===', 'AA=A', 'AA=', 'AAA==', 'AAAA=', 'AAAA==', 'AAAA====', 'AAA=====', '========']) expect(() => fromBase64(bad)).toThrow(/not base64/);
  });

  // CodeQL on sdk#276: `/=+$/` backtracks quadratically on a run of `=` that does not end the string, and the
  // topology check decodes what the server sends.
  // A regex replace is where the backtracking lives; the decoder trims padding by index (RX-4, sdk#276 audit r3).
  // test, match, replace and search all run through RegExp.prototype.exec, so the spy sits there (RX-4, audit r4).
  // A regex gated on a length class, a padding suffix or the input size escapes one input (RX-4, audit r5): every class
  // is walked, and the only regex allowed is the linear alphabet check. The toThrow(regex) matcher calls exec itself,
  // so the error is caught inside the spy window and asserted after it.
  test('a run of padding is refused with no regex but the alphabet check, on every length class and suffix', () => {
    const alphabet = /[^A-Za-z0-9+/]/.source;
    for (const run of [8, 100_000]) {
      for (const middle of ['', 'A', 'AA', 'AAA']) {
        for (const suffix of ['', '=', '==', '===']) {
          const exec = jest.spyOn(RegExp.prototype, 'exec');
          let message = '';
          let sources: string[] = [];
          try {
            try {
              fromBase64(`${'='.repeat(run)}${middle}${suffix}`);
            } catch (e) {
              message = String(e);
            }
            sources = exec.mock.contexts.map((r) => (r as RegExp).source);
          } finally {
            exec.mockRestore();
          }
          expect({ run, middle, suffix, message, foreign: sources.filter((s) => s !== alphabet) }).toEqual({ run, middle, suffix, message: 'TypeError: not base64', foreign: [] });
        }
      }
    }
  });
});

describe('the plain view of a decoded transaction', () => {
  test('nodes, values and metadata as plain data', () => {
    const view = transactionView(richTransaction());
    expect(view).toMatchObject({ commandId: 'cmd-1', actAs: ['filler::1220aa'], roots: ['0'], preparationTime: '1000000000000000', minLedgerEffectiveTime: '1000000000000001' });
    const root = view.nodes['0']!;
    expect(root).toMatchObject({ kind: 'exercise', choice: 'DeliveryOrder_Fill', templateId: `${'ab'.repeat(32)}:Cancore.Intent.Delivery:DeliveryOrder`, actingParties: ['filler::1220aa'], children: ['1', '2', '3'], result: { t: 'contractId', v: '02'.repeat(34) } });
    expect(root.kind === 'exercise' && root.interfaceId).toBe(`${'cd'.repeat(32)}:Splice.Api.Token.TransferInstructionV1:TransferFactory`);
    expect(root.kind === 'exercise' && root.chosenValue).toMatchObject({
      t: 'record',
      v: {
        int64: { t: 'int64', v: '-42' },
        numeric: { t: 'numeric', v: '1200.2500000000' },
        party: { t: 'party', v: 'filler::1220aa' },
        some: { t: 'optional', v: { t: 'text', v: 'x' } },
        none: { t: 'optional' },
        list: { t: 'list', v: [{ t: 'int64', v: '1' }, { t: 'int64', v: '2' }] },
        textMap: { t: 'textMap', v: { a: { t: 'bool', v: false } } },
        variant: { t: 'variant', constructor: 'Some', v: { t: 'unit' } },
        enumOf: { t: 'enum', constructor: 'Red' },
        genMap: { t: 'genMap', v: [[{ t: 'text', v: 'k' }, { t: 'int64', v: '7' }]] },
      },
    });
    expect(view.nodes['2']).toMatchObject({ kind: 'fetch', actingParties: ['filler::1220aa'] });
    expect(view.nodes['3']).toEqual({ nodeId: '3', kind: 'rollback', children: ['4'] });
    expect(view.inputContracts[0]).toMatchObject({ contractId: '06'.repeat(34), signatories: ['op::1220aa'] });
  });

  test('a node id that appears twice is refused', () => {
    const tx = richTransaction();
    tx.transaction!.nodes.push({ ...tx.transaction!.nodes[1]! });
    expect(() => transactionView(tx)).toThrow(/appears twice/);
  });

  test.each(['__proto__', 'toString', 'constructor', '', '-1', '01', '1.0', ' 1', '2147483648', '99999999999'])('BUG-1936: a node id %j that is not a Canton NodeId is refused, never stored', (nodeId) => {
    const tx = richTransaction();
    tx.transaction!.nodes.push({ ...tx.transaction!.nodes[1]!, nodeId });
    expect(() => transactionView(tx)).toThrow(/is not a node id/);
  });

  test('BUG-1936: two __proto__ nodes are refused, neither the duplicate check nor Object.keys can be bypassed', () => {
    const tx = richTransaction();
    tx.transaction!.nodes.push({ ...tx.transaction!.nodes[1]!, nodeId: '__proto__' }, { ...tx.transaction!.nodes[2]!, nodeId: '__proto__' });
    expect(() => transactionView(tx)).toThrow(/is not a node id/);
  });

  test('BUG-1936: the largest Int32 node id is read, the nodes have no prototype', () => {
    const tx = richTransaction();
    tx.transaction!.nodes.push({ ...tx.transaction!.nodes[2]!, nodeId: '2147483647' });
    const view = transactionView(tx);
    expect(Object.getPrototypeOf(view.nodes)).toBeNull();
    expect(Object.keys(view.nodes)).toContain('2147483647');
    expect('toString' in view.nodes).toBe(false);
  });

  // Each contract differs in its content, so only the contract id makes two of them one: the attack is X and X' under one id.
  const disclosedUnder = (contractId: string, k: number) => {
    const copy = structuredClone(richTransaction().metadata!.inputContracts[0]!);
    if (copy.contract.oneofKind === 'v1')
      Object.assign(copy.contract.v1, { contractId, packageName: `pkg-${k}`, templateId: { ...template, entityName: `T${k}` }, argument: v.int64(String(k)), signatories: [`s${k}::1220aa`], stakeholders: [`s${k}::1220aa`] });
    return copy;
  };
  const idAt = (n: number) => n.toString(16).padStart(2, '0').repeat(34);
  const copyPlacements: Array<[string, string[]]> = [];
  for (let length = 2; length <= 5; length++)
    for (let first = 0; first < length; first++)
      for (let second = first + 1; second < length; second++) {
        const ids = Array.from({ length }, (_, k) => idAt(0x10 + k));
        ids[second] = ids[first]!;
        copyPlacements.push([`${length} contracts, copies at ${first} and ${second}`, ids]);
      }

  test.each(copyPlacements)('BUG-1958: two disclosed contracts under one contract id are refused — %s', (_, ids) => {
    const tx = richTransaction();
    tx.metadata!.inputContracts = ids.map(disclosedUnder);
    expect(() => transactionView(tx)).toThrow(/two disclosed contracts under one contract id/);
  });

  test('BUG-1958: disclosed contracts under different contract ids are read, even ids that differ only in the last byte', () => {
    const [a, b] = [idAt(0x06), idAt(0x07)];
    const nearA = `${a.slice(0, -2)}07`;
    const tx = richTransaction();
    tx.metadata!.inputContracts = [a, b, nearA].map(disclosedUnder);
    expect(transactionView(tx).inputContracts.map((c) => c.contractId)).toEqual([a, b, nearA]);
  });

  test('BUG-1958: two disclosed contracts of an unknown version are refused for their version', () => {
    const tx = richTransaction();
    const unknown = { ...tx.metadata!.inputContracts[0]!, contract: { oneofKind: undefined } };
    tx.metadata!.inputContracts = [unknown, unknown];
    expect(() => transactionView(tx)).toThrow(/unsupported input contract version/);
  });
});
