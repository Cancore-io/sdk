import { PROOF_KIND_ATTESTATION, repayToFromParty, type CantonIntent, type FillProofJson, type Hex } from '@cancore/contracts';
import type { CantonTransferFactory } from './factories';
import { NODE_KEY, party } from './fixtures';
import { CantonRefusal } from './legs';
import type { PreparedOf } from './operations';
import { checkIntentSettle } from './settle-check';
import type { CantonTransaction, DamlValue, ExerciseNode, TransactionNode } from './transaction';

const KEY = `0x${NODE_KEY}` as Hex;
const ME = party();
const OWNER = 'alice::1220ff';
const OPERATOR = 'cancore-intent-operator::1220ee';
const ADMIN = 'cancore::1220aa';
const INTENT_PKG = 'cd'.repeat(32);
const REG_PKG = 'ab'.repeat(32);
const ORDER_HASH = `0x${'77'.repeat(32)}` as Hex;
// CAN-3132: the registry's guardian G, which a CNRX pin must name and which marks and co-signs every accounted holding.
const G = 'cnrx-guardian::1220c7';
const G_PRIME = 'cnrx-guardian-prime::1220c7';
const GOVERNOR = 'attestor-governor::1220ab';
const FACTORIES: Record<string, readonly CantonTransferFactory[]> = {
  [ADMIN]: [{ packageId: REG_PKG, factory: 'Cnrx.Rules:CnrxRules', holding: 'Cnrx.Holding:CnrxHolding', holdingView: 'holding', offer: 'Cnrx.Transfer:CnrxTransferOffer', serviceChoices: [], allocation: 'Cnrx.Allocation:CnrxAllocationV2', guardian: G }],
};

// 100 CNRX at 30 bps: 100 / 1.003 = 99.7008973081 (Numeric 10, half to even), the rest to the operator.
const PAYOUT = '99.7008973081';
const FEE = '0.2991026919';

const intent: CantonIntent = {
  intentCid: '00si', templateId: `${INTENT_PKG}:Intent.SwapIntent:SwapIntent`, orderHash: ORDER_HASH, owner: OWNER, operator: OPERATOR, filler: ME, fillerId: 'cancore-dev-1',
  requestId: 'req-1', asset: { admin: ADMIN, id: 'CNRX' }, amount: '100.0000000000', destination: { chainId: '11155111', token: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}` },
  minReceived: { units: '99', decimals: 6 }, feeRate: '0.0030000000', fillDeadline: '1790000600', refundAfter: '1790004200', orderCreatedAt: '1789999940', allocationCid: '00al', allocation: null,
};
const proof: FillProofJson = {
  kind: PROOF_KIND_ATTESTATION, orderHash: ORDER_HASH, destination: `0x${'00'.repeat(29)}aa36a7`, fillRef: `0x${'f1'.repeat(32)}`, recipient: `0x${'00'.repeat(12)}${'22'.repeat(20)}`,
  outputAsset: `0x${'00'.repeat(12)}${'11'.repeat(20)}`, amountDelivered: '99', filledAt: '1790000100', fillerId: `0x${'fd'.repeat(32)}`, repayTo: repayToFromParty(ME), attempt: 0, setId: 1,
};

const v = {
  party: (p: string): DamlValue => ({ t: 'party', v: p }),
  text: (t: string): DamlValue => ({ t: 'text', v: t }),
  numeric: (n: string): DamlValue => ({ t: 'numeric', v: n }),
  int: (n: string | number): DamlValue => ({ t: 'int64', v: String(n) }),
  cid: (c: string): DamlValue => ({ t: 'contractId', v: c }),
  list: (l: DamlValue[]): DamlValue => ({ t: 'list', v: l }),
  record: (fields: Record<string, DamlValue>): DamlValue => ({ t: 'record', v: fields }),
  some: (x: DamlValue): DamlValue => ({ t: 'optional', v: x }),
  none: (): DamlValue => ({ t: 'optional' }),
  hex: (h: string): DamlValue => ({ t: 'record', v: { hex: { t: 'text', v: h.replace(/^0x/, '') } } }),
};
const account = (p: string) => v.record({ owner: v.some(v.party(p)), provider: v.none(), id: v.text('') });

function damlProof(p: FillProofJson): DamlValue {
  return v.record({
    kind: v.int(p.kind), orderHash: v.hex(p.orderHash), destination: v.hex(p.destination), fillRef: v.hex(p.fillRef), recipient: v.hex(p.recipient), outputAsset: v.hex(p.outputAsset),
    amountDelivered: v.hex(BigInt(p.amountDelivered).toString(16).padStart(64, '0')), filledAt: v.int(p.filledAt), fillerId: v.hex(p.fillerId), repayTo: v.hex(p.repayTo), attempt: v.int(p.attempt), setId: v.int(p.setId),
  });
}
const leg = (id: string, receiver: string, amount: string) =>
  v.record({ transferLegId: v.text(id), sender: account(OWNER), receiver: account(receiver), amount: v.numeric(amount), instrumentId: v.text('CNRX'), meta: v.record({}) });
/** The view meta cnrx-registry 0.2.6 gives an accounted holding: `cnrx/guardian` = its guardian. */
const marked = (mark: DamlValue): DamlValue => v.record({ values: { t: 'textMap', v: { 'cnrx/guardian': mark } } });
/** A holding the settle creates; `meta` null leaves the view without one. */
const holding = (nodeId: string, owner: string, amount: string, locked = false, pkg = REG_PKG, meta: DamlValue | null = marked(v.text(G)), entity = 'Cnrx.Holding:CnrxHolding'): TransactionNode => ({
  nodeId, kind: 'create', contractId: `h-${nodeId}`, packageName: 'cnrx-registry', templateId: `${pkg}:${entity}`,
  argument: v.record({
    holding: v.record({ account: account(owner), instrumentId: v.record({ admin: v.party(ADMIN), id: v.text('CNRX') }), amount: v.numeric(amount), lock: locked ? v.some(v.record({})) : v.none(), ...(meta === null ? {} : { meta }) }),
  }),
  signatories: [ADMIN, owner, G], stakeholders: [ADMIN, owner, G],
});

interface Over {
  root?: Partial<ExerciseNode>;
  proof?: Partial<FillProofJson>;
  entry?: string;
  legs?: DamlValue[];
  credit?: TransactionNode[];
  extra?: TransactionNode[];
  batchTemplate?: string;
  /** The factory the party's receipt allocation runs on. */
  receiptFactory?: string;
  /** The operator's RegistryFactoryPin the settle names; fields replace the honest one's, `null` leaves it undisclosed. */
  pin?: Record<string, DamlValue> | null;
  /** The settle names no factory pin: the field is left out (a 0.4.2 command) or None. */
  unnamedPin?: 'missing' | 'none';
  /** The SwapIntent as the transaction discloses it: left out, or created under another package. */
  noIntent?: boolean;
  intentPackage?: string;
  /** The `settlementFactoryCid` the disclosed SwapIntent stores; `null` leaves the field out. */
  storedFactory?: DamlValue | null;
  /** The contract the batch exercises. */
  batchFactory?: string;
  /** The disclosed SwapIntent's whole argument, in place of the record. */
  intentArgument?: DamlValue;
  /** Contracts disclosed before the intent and the pin. */
  decoys?: CantonTransaction['inputContracts'];
  actAs?: string[];
}

const PIN_CID = '00pin';
const intentContract = (pkg = INTENT_PKG, stored: DamlValue | null = v.cid('00sf')) => ({
  contractId: intent.intentCid, packageName: 'cancore-intent', templateId: `${pkg}:Intent.SwapIntent:SwapIntent`, argument: v.record(stored === null ? {} : { settlementFactoryCid: stored }), signatories: [OWNER, OPERATOR], stakeholders: [OWNER, OPERATOR, ME] });
function namedPin(o: Over): Record<string, DamlValue> {
  if (o.unnamedPin === 'missing') return {};
  return { factoryPin: o.unnamedPin === 'none' ? v.none() : v.some(v.cid(PIN_CID)) };
}
/** The operator's `RegistryFactoryPin` of the give instrument holding the registry's current factories (CAN-3172). */
const pinContract = (over: Record<string, DamlValue> = {}) => ({
  contractId: PIN_CID, packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.RegistryFactoryPin:RegistryFactoryPin`,
  argument: v.record({ operator: v.party(OPERATOR), instrumentId: v.record({ admin: v.party(ADMIN), id: v.text('CNRX') }), allocationFactory: v.some(v.cid('00af')), settlementFactory: v.some(v.cid('00sf')), transfer: v.none(), ...over }),
  signatories: [OPERATOR], stakeholders: [OPERATOR],
});

const OTHER_REG_PKG = 'bc'.repeat(32);
const OTHER_ADMIN = 'other-admin::1220bb';
/** A receipt allocation the settle runs on `templateId` with the party's authority (CAN-3352). */
const allocate = (templateId: string, signatories: string[], interfaceId = `${'99'.repeat(32)}:Splice.Api.Token.AllocationInstructionV2:AllocationFactory`): ExerciseNode => ({
  nodeId: '30', kind: 'exercise', contractId: '00af', packageName: 'registry', templateId, interfaceId,
  choice: 'AllocationFactory_Allocate', chosenValue: v.record({}), actingParties: [ME, OPERATOR], signatories, stakeholders: signatories, consuming: false, children: [],
});

function honest(o: Over = {}): CantonTransaction {
  const credit = o.credit ?? [holding('10', ME, PAYOUT), holding('11', OPERATOR, FEE)];
  const batch: TransactionNode = {
    nodeId: '3', kind: 'exercise', contractId: o.batchFactory ?? '00sf', packageName: 'cnrx-registry', templateId: o.batchTemplate ?? `${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`,
    interfaceId: `${'99'.repeat(32)}:Splice.Api.Token.AllocationV2:SettlementFactory`, choice: 'SettlementFactory_SettleBatch',
    chosenValue: v.record({ transferLegs: v.list(o.legs ?? [leg('payout', ME, PAYOUT), leg('fee', OPERATOR, FEE)]) }),
    actingParties: [OPERATOR, OWNER], signatories: [ADMIN, G], stakeholders: [ADMIN, G], consuming: false, children: ['4', ...credit.map((n) => n.nodeId)],
  };
  // The owner's locked give is archived: the owner signs it, the party does not.
  const give: TransactionNode = {
    nodeId: '4', kind: 'exercise', contractId: '00give', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Holding:CnrxHolding`, choice: 'Archive',
    chosenValue: v.record({}), actingParties: [ADMIN, OWNER], signatories: [ADMIN, OWNER], stakeholders: [ADMIN, OWNER], consuming: true, children: [],
  };
  // assertFillerEntry: the party reads its entry through FillerRegistryEntry_PublicFetch, `controller reader`.
  const fetchEntry: TransactionNode = {
    nodeId: '1', kind: 'exercise', contractId: '00en', packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.FillerRegistry:FillerRegistryEntry`, choice: 'FillerRegistryEntry_PublicFetch',
    chosenValue: v.record({ reader: v.party(ME) }), actingParties: [ME], signatories: [OPERATOR, ME], stakeholders: [OPERATOR, ME], consuming: false, children: [],
  };
  // What SwapIntent_SettleWithProof reads: the factory pin and the fill book, which the party is no stakeholder of, and the
  // attestor registry, whose fetch carries the party as actor when its readers name it.
  const reads: TransactionNode[] = [
    { nodeId: '6', kind: 'fetch', contractId: PIN_CID, packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.RegistryFactoryPin:RegistryFactoryPin`, actingParties: [OPERATOR], signatories: [OPERATOR], stakeholders: [OPERATOR] },
    { nodeId: '7', kind: 'fetch', contractId: '00areg', packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.AttestorRegistry:AttestorRegistry`, actingParties: [ME], signatories: [GOVERNOR], stakeholders: [GOVERNOR, ME] },
    { nodeId: '8', kind: 'fetch', contractId: '00book', packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.SwapIntent:FillBook`, actingParties: [OPERATOR], signatories: [OPERATOR, GOVERNOR], stakeholders: [OPERATOR, GOVERNOR] },
  ];
  // allocateVia: the party's receipt allocation, created by the registry's factory with the party as its actor.
  const receipt: TransactionNode = { nodeId: '5', kind: 'create', contractId: '00ra', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Allocation:CnrxAllocationV2`, argument: v.record({}), signatories: [ADMIN, ME], stakeholders: [ADMIN, ME] };
  const allocateReceipt: TransactionNode = { ...allocate(o.receiptFactory ?? `${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G]), nodeId: '2', actingParties: [ME], children: ['5'] };
  const extra = o.extra ?? [];
  const nested = new Set(extra.flatMap((n) => (n.kind === 'exercise' ? n.children : [])));
  const root: ExerciseNode = {
    nodeId: '0', kind: 'exercise', contractId: intent.intentCid, packageName: 'cancore-intent', templateId: intent.templateId, choice: 'SwapIntent_SettleWithProof',
    chosenValue: v.record({ proof: damlProof({ ...proof, ...o.proof }), bundle: v.list([]), fillerEntryCid: v.cid(o.entry ?? '00en'), ...namedPin(o) }),
    actingParties: [ME], signatories: [OWNER, OPERATOR], stakeholders: [OWNER, OPERATOR, ME], consuming: true, children: ['6', '1', '7', '8', '2', '3', ...extra.filter((n) => !nested.has(n.nodeId)).map((n) => n.nodeId)],
    ...o.root,
  };
  const nodes = [root, ...reads, fetchEntry, allocateReceipt, receipt, batch, give, ...credit, ...extra];
  return { commandId: 'c', actAs: o.actAs ?? [ME], roots: ['0'], nodes: Object.fromEntries(nodes.map((n) => [n.nodeId, n])), inputContracts: [...(o.decoys ?? []), ...(o.noIntent ? [] : [{ ...intentContract(o.intentPackage, o.storedFactory), ...(o.intentArgument ? { argument: o.intentArgument } : {}) }]), ...(o.pin === null ? [] : [pinContract(o.pin)])], synchronizerId: 's', preparationTime: '0' };
}

const summary = { orderHash: ORDER_HASH, intentCid: '00si', asset: { admin: ADMIN, id: 'CNRX' }, amount: PAYOUT, executeBefore: '1790004200', payee: ME, giveAmount: '100.0', fee: { receiver: OPERATOR, amount: FEE } };
const prepared = (s: Partial<typeof summary> = {}) => ({ summary: { ...summary, ...s } }) as unknown as PreparedOf<'intent.settle'>;
const check = checkIntentSettle({ publicKey: KEY, party: ME, intent, feeBps: 30n, proof, entryCid: '00en', factories: FACTORIES });
const checkTwoRegistries = checkIntentSettle({
  publicKey: KEY, party: ME, intent, feeBps: 30n, proof, entryCid: '00en',
  factories: { ...FACTORIES, [OTHER_ADMIN]: [{ ...(FACTORIES[ADMIN]?.[0] as CantonTransferFactory), packageId: OTHER_REG_PKG }] },
});
const refused = (run: () => unknown, detail: RegExp) => {
  expect(run).toThrow(CantonRefusal);
  expect(run).toThrow(detail);
};

describe('intent.settle: SwapIntent_SettleWithProof of the node’s own delivery (CAN-2321)', () => {
  test('the honest settle passes', () => {
    expect(() => check(prepared(), [honest()])).not.toThrow();
  });

  test('BUG-1644 requires the allocation interface as well as the pinned registry', () => {
    const node = allocate(`${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G], '');
    expect(() => check(prepared(), [honest({ extra: [node] })])).toThrow(/AllocationFactory interface/);
  });

  test('TC-SDK-3352-03: a receipt allocation through the pinned registry’s factory passes', () => {
    expect(() => check(prepared(), [honest({ extra: [allocate(`${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G])] })])).not.toThrow();
  });

  test('TC-SDK-3352-04 (BUG-1611): a receipt allocation through a package outside the pin is refused, even signed by the instrument admin and G', () => {
    expect(() => check(prepared(), [honest({ extra: [allocate(`${'97'.repeat(32)}:Cnrx.Allocation:CnrxAllocationRulesV3`, [ADMIN, G])] })])).toThrow(/allocation factory .* is not of a pinned registry/);
  });

  test('TC-SDK-3172-05: a 0.4.2 settle names no pin and runs the factory stored at Open: passes', () => {
    expect(() => check(prepared(), [honest({ unnamedPin: 'missing', pin: null })])).not.toThrow();
  });

  test.each<[string, () => unknown, RegExp]>([
    ['a summary for another intent', () => check(prepared({ intentCid: '00xx' }), [honest()]), /another intent/],
    ['a stated payee other than the party', () => check(prepared({ payee: 'other::1220' }), [honest()]), /payee/],
    ['a stated payout one unit short', () => check(prepared({ amount: '99.700897308' }), [honest()]), /stated payout/],
    ['a stated fee to someone else', () => check(prepared({ fee: { receiver: ME, amount: FEE } }), [honest()]), /fee leg/],
    ['executeBefore past refundAfter', () => check(prepared({ executeBefore: '1790004201' }), [honest()]), /executeBefore/],
    ['acting as the operator too', () => check(prepared(), [honest({ actAs: [ME, OPERATOR] })]), /acts as another party/],
    ['another choice on the intent', () => check(prepared(), [honest({ root: { choice: 'SwapIntent_Cancel' } })]), /not SwapIntent_SettleWithProof/],
    ['TC-SDK-3172-15: both packages vetted — a 0.4.2-form settle on an intent another package created', () => check(prepared(), [honest({ unnamedPin: 'missing', pin: null, intentPackage: 'ee'.repeat(32) })]), /another package than the one that created the intent/],
    ['TC-SDK-3172-16: the intent is not disclosed with the transaction', () => check(prepared(), [honest({ noIntent: true })]), /another package than the one that created the intent/],
    ['TC-SDK-3172-05: a 0.4.2 settle (no pin) whose batch is not of a pinned registry', () => check(prepared(), [honest({ unnamedPin: 'missing', pin: null, batchTemplate: `${'ee'.repeat(32)}:Cnrx.Allocation:CnrxAllocationRules` })]), /not of a pinned registry/],
    ['the intent of another package', () => check(prepared(), [honest({ root: { templateId: `${'ee'.repeat(32)}:Intent.SwapIntent:SwapIntent` } })]), /not SwapIntent_SettleWithProof/],
    ['another intent contract', () => check(prepared(), [honest({ root: { contractId: '00other' } })]), /another contract/],
    ['a proof of someone else’s fill', () => check(prepared(), [honest({ proof: { fillRef: `0x${'f2'.repeat(32)}` } })]), /proof.fillRef/],
    ['a proof paying another repayTo', () => check(prepared(), [honest({ proof: { repayTo: repayToFromParty('other::1220') } })]), /proof.repayTo/],
    ['a proof of another amount', () => check(prepared(), [honest({ proof: { amountDelivered: '98' } })]), /amountDelivered/],
    ['a proof of another attempt', () => check(prepared(), [honest({ proof: { attempt: 1 } })]), /proof.attempt/],
    ['a proof under another set', () => check(prepared(), [honest({ proof: { setId: 2 } })]), /proof.setId/],
    ['another registry entry', () => check(prepared(), [honest({ entry: '00evil' })]), /registry entry/],
    ['the net leg paid to another party', () => check(prepared(), [honest({ legs: [leg('payout', 'other::1220', PAYOUT), leg('fee', OPERATOR, FEE)] })]), /payout leg pays another party/],
    ['the fee leg paid to the party', () => check(prepared(), [honest({ legs: [leg('payout', ME, PAYOUT), leg('fee', ME, FEE)] })]), /fee leg pays another party/],
    ['a third leg', () => check(prepared(), [honest({ legs: [leg('payout', ME, PAYOUT), leg('fee', OPERATOR, FEE), leg('extra', 'mallory::1220', '1.0')] })]), /3 legs/],
    ['a settlement factory of an unpinned registry', () => check(prepared(), [honest({ batchTemplate: `${'98'.repeat(32)}:Evil:Rules` })]), /not of a pinned registry/],
    ['TC-SDK-3352-01: a receipt allocation through a factory of another package', () => check(prepared(), [honest({ extra: [allocate(`${'98'.repeat(32)}:Evil:AllocationFactory`, [OPERATOR])] })]), /allocation factory .* is not of a pinned registry/],
    ['TC-SDK-3352-02: a receipt allocation through a factory of another admin’s registry', () => checkTwoRegistries(prepared(), [honest({ extra: [allocate(`${OTHER_REG_PKG}:Other.Rules:Rules`, [OTHER_ADMIN])] })]), /allocation factory .* is not of a pinned registry/],
    ['the party credited less than the payout', () => check(prepared(), [honest({ credit: [holding('10', ME, '99.0'), holding('11', OPERATOR, FEE)] })]), /credited 99/],
    ['the party credited a locked holding', () => check(prepared(), [honest({ credit: [holding('10', ME, PAYOUT, true), holding('11', OPERATOR, FEE)] })]), /locked/],
    [
      'a holding of the party consumed',
      () =>
        check(prepared(), [
          honest({
            extra: [{ nodeId: '20', kind: 'exercise', contractId: '00mine', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Holding:CnrxHolding`, choice: 'Archive', chosenValue: v.record({}), actingParties: [ME], signatories: [ADMIN, ME], stakeholders: [ADMIN, ME], consuming: true, children: [] }],
          }),
        ]),
      /consumes Cnrx.Holding:CnrxHolding 00mine of the party/,
    ],
    ['two transactions', () => check(prepared(), [honest(), honest()]), /one transaction/],
  ])('%s is refused', (_name, run, detail) => refused(run, detail));
});

describe('BUG-1960: the batch runs the settlement factory the intent stores; on 0.5.x, the one the settle’s pin holds', () => {
  const rotated = { settlementFactory: v.some(v.cid('00rotated')) };

  test('TC-BUG-1960-01: the operator rotated the pin, the owner has not renewed: the settle on the stored factory passes', () => {
    expect(() => check(prepared(), [honest({ pin: rotated })])).not.toThrow();
  });

  test('TC-BUG-1960-02: a 0.5.x settle runs the pin’s factory and leaves a stale stored one unread: passes', () => {
    expect(() => check(prepared(), [honest({ batchFactory: '00rotated', pin: rotated })])).not.toThrow();
  });

  test.each<[string, Over, RegExp]>([
    ['TC-BUG-1960-03: the batch runs neither the stored factory nor the pin’s', { batchFactory: '00third', pin: rotated }, /another settlement factory than the intent stores or the settle’s factory pin holds/],
    ['TC-BUG-1960-04: a 0.4.2 settle (no pin) on another factory than the stored one', { batchFactory: '00rotated', unnamedPin: 'missing', pin: null }, /another settlement factory than the intent stores$/],
    ['TC-BUG-1960-05: the disclosed intent stores no settlement factory', { storedFactory: null }, /no field settlementFactoryCid/],
    ['TC-BUG-1960-06: the stored factory is not a contract id, the pin holds another', { storedFactory: v.text('00sf'), pin: rotated }, /another settlement factory than the intent stores or the settle’s factory pin holds/],
    [
      'TC-BUG-1960-07: another disclosed contract, listed first, stores the batch’s factory while the intent stores another',
      { batchFactory: '00decoy-sf', decoys: [{ ...intentContract(INTENT_PKG, v.cid('00decoy-sf')), contractId: '00decoy' }] },
      /another settlement factory than the intent stores or the settle’s factory pin holds/,
    ],
    ['TC-BUG-1960-08: the disclosed intent is a text map with the same labels', { intentArgument: { t: 'textMap', v: { settlementFactoryCid: v.cid('00sf') } } as DamlValue }, /no field settlementFactoryCid/],
  ])('%s is refused', (_name, over, detail) => refused(() => check(prepared(), [honest(over)]), detail));
});

describe('intent.settle of a CNRX registry with a guardian G: G accounts for every holding the party is credited (CAN-3132)', () => {
  const credit = (meta: DamlValue | null, entity?: string) => [holding('10', ME, PAYOUT, false, REG_PKG, meta, entity), holding('11', OPERATOR, FEE, false, REG_PKG, meta, entity)];
  const settleWith = (entry: Partial<CantonTransferFactory>) =>
    checkIntentSettle({ publicKey: KEY, party: ME, intent, feeBps: 30n, proof, entryCid: '00en', factories: { [ADMIN]: [{ ...(FACTORIES[ADMIN]?.[0] as CantonTransferFactory), ...entry }] } });

  test('TC-SDK-3132-04: the payout marked with G, through an allocation factory G co-signs, counts', () => {
    expect(() => check(prepared(), [honest({ credit: credit(marked(v.text(G))), extra: [allocate(`${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G])] })])).not.toThrow();
  });

  test.each([
    ['marked with another guardian G\'', marked(v.text(G_PRIME))],
    ['without a mark (unaccounted)', v.record({ values: { t: 'textMap', v: {} } })],
    ['without any meta', null],
    ['with a meta without values', v.record({})],
    ['marked with a value that is not text', marked(v.party(G))],
  ])('TC-SDK-3132-05: the payout %s is refused', (_name, meta) => {
    refused(() => check(prepared(), [honest({ credit: credit(meta) })]), /credited h-10, which the registry’s guardian cnrx-guardian::1220c7 does not account for/);
  });

  test('TC-SDK-3132-06: a receipt allocation through a factory anchored on G\' is refused', () => {
    refused(
      () => check(prepared(), [honest({ extra: [allocate(`${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G_PRIME])] })]),
      /allocation factory .* is not of a pinned registry/,
    );
  });

  test.each([
    ['without G', [ADMIN]],
    ['without the admin', [G]],
  ])('BUG-1613: a settlement factory signed %s is refused', (_name, signatories) => {
    const tx = honest();
    const batch = tx.nodes['3'];
    if (batch?.kind !== 'exercise') throw new Error('fixture has no settlement batch');
    batch.signatories = signatories;
    refused(() => check(prepared(), [tx]), /settlement factory .* lacks the signature of its admin or guardian/);
  });

  test('BUG-1613: a payout marked with G that G does not sign is refused', () => {
    const tx = honest();
    const payout = tx.nodes['10'];
    if (payout?.kind !== 'create') throw new Error('fixture has no payout holding');
    payout.signatories = [ADMIN, ME];
    refused(() => check(prepared(), [tx]), /credited h-10, which the registry’s guardian cnrx-guardian::1220c7 does not account for/);
  });

  test('TC-SDK-3132-07: a CNRX pin that names no guardian refuses the settle — fail-closed, even for G-marked holdings', () => {
    // The receipt runs on a factory that needs no guardian, so the refusal is the pin's missing G, not the allocation check's.
    refused(() => settleWith({ guardian: undefined })(prepared(), [honest({ receiptFactory: `${REG_PKG}:Other.Rules:Rules` })]), /the pin names no guardian for the CNRX registry of cancore::1220aa/);
  });

  test('TC-SDK-3132-08: a registry that is not cnrx-registry needs no guardian and credits a holding whatever its mark', () => {
    const other = settleWith({ guardian: undefined, factory: 'Other.Rules:Rules', holding: 'Other.Holding:Holding' });
    const factory = `${REG_PKG}:Other.Rules:Rules`;
    expect(() => other(prepared(), [honest({ credit: credit(marked(v.text(G_PRIME)), 'Other.Holding:Holding'), batchTemplate: factory, receiptFactory: factory })])).not.toThrow();
  });
});

describe('intent.settle of a registry whose holdings live in a package of their own (CAN-3301)', () => {
  // DA Utilities keeps `Holding` in utility-registry-holding-v0, apart from the app package that runs the batch.
  const HOLDING_PKG = 'ef'.repeat(32);
  const split = { [ADMIN]: [{ ...(FACTORIES[ADMIN]?.[0] as CantonTransferFactory), holdingPackageId: HOLDING_PKG }] };
  const checkSplit = checkIntentSettle({ publicKey: KEY, party: ME, intent, feeBps: 30n, proof, entryCid: '00en', factories: split });
  const credited = (pkg: string) => [holding('10', ME, PAYOUT, false, pkg), holding('11', OPERATOR, FEE, false, pkg)];

  test('TC-SDK-3301-01: the payout credited as a holding of the registry’s holding package counts', () => {
    expect(() => checkSplit(prepared(), [honest({ credit: credited(HOLDING_PKG) })])).not.toThrow();
  });

  test('TC-SDK-3301-02: a holding of the app package is no payout of a registry that keeps holdings apart', () => {
    refused(() => checkSplit(prepared(), [honest({ credit: credited(REG_PKG) })]), /credited 0, not 99\.7008973081/);
  });
});

describe('intent.settle: the party’s authority reaches only its entry’s fetch and the pinned registry’s factories (BUG-1906)', () => {
  const ATTACKER = 'mallory::1220dd';
  /** What a rogue root runs after the batch: `extra`, children of the settle. */
  const after = (...extra: TransactionNode[]) => honest({ extra });
  const spendPayout: TransactionNode = {
    nodeId: '41', kind: 'exercise', contractId: 'h-10', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Holding:CnrxHolding`, choice: 'Archive',
    chosenValue: v.record({}), actingParties: [ADMIN, ME, G], signatories: [ADMIN, ME, G], stakeholders: [ADMIN, ME, G], consuming: true, children: [],
  };
  const toAttacker = { ...holding('42', ATTACKER, PAYOUT), signatories: [ADMIN, ATTACKER, G] };

  test('BUG-1906: the honest settle — entry fetch, receipt allocation, batch — passes', () => {
    expect(() => check(prepared(), [honest()])).not.toThrow();
  });

  test('BUG-1906: a transfer of the fresh payout to another party, run as the party on the pinned registry’s factory, is refused', () => {
    const transfer: TransactionNode = {
      nodeId: '40', kind: 'exercise', contractId: '00rules', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Rules:CnrxRules`,
      interfaceId: `${'99'.repeat(32)}:Splice.Api.Token.TransferInstructionV1:TransferFactory`, choice: 'TransferFactory_Transfer',
      chosenValue: v.record({}), actingParties: [ME], signatories: [ADMIN, G], stakeholders: [ADMIN, G], consuming: false, children: ['41', '42'],
    };
    refused(() => check(prepared(), [after(transfer, spendPayout, toAttacker)]), /party's authority reaches Cnrx.Rules:CnrxRules.TransferFactory_Transfer/);
  });

  test('BUG-1906: the fresh payout spent again under the pinned registry’s own allocation factory is not credited', () => {
    const allocation = { ...allocate(`${REG_PKG}:Cnrx.Allocation:CnrxAllocationRules`, [ADMIN, G]), nodeId: '40', actingParties: [ME], children: ['41', '42'] };
    refused(() => check(prepared(), [after(allocation, spendPayout, toAttacker)]), /spends h-10, a holding it credits the party/);
  });

  test('BUG-1906: a contract the party would sign besides the registry’s is refused', () => {
    const evil: TransactionNode = { nodeId: '40', kind: 'create', contractId: '00evil', packageName: 'evil', templateId: `${'ee'.repeat(32)}:Evil:FullControl`, argument: v.record({}), signatories: [ME, ATTACKER], stakeholders: [ME, ATTACKER] };
    refused(() => check(prepared(), [after(evil)]), /makes the party sign Evil:FullControl 00evil/);
  });

  test.each<[string, Partial<ExerciseNode>]>([
    ['a choice acting as the party', { actingParties: [ME], signatories: [ATTACKER] }],
    ['a choice acting as the party together with another', { actingParties: [ATTACKER, ME], signatories: [ATTACKER] }],
    ['a choice on a contract the party signs', { actingParties: [ATTACKER], signatories: [ME, ATTACKER] }],
    ['a consuming choice acting as the party together with another', { actingParties: [ATTACKER, ME], signatories: [ATTACKER], consuming: true }],
    ['a choice on a contract the party signs after another', { actingParties: [ATTACKER], signatories: [ATTACKER, ME] }],
    ['the public fetch of a registry entry other than the party’s', { packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.FillerRegistry:FillerRegistryEntry`, choice: 'FillerRegistryEntry_PublicFetch', contractId: '00other-entry', actingParties: [ME], signatories: [OPERATOR, ME] }],
    ['the fetch of the party’s own entry under a package not named cancore-intent', { packageName: 'evil', templateId: `${INTENT_PKG}:Intent.FillerRegistry:FillerRegistryEntry`, choice: 'FillerRegistryEntry_PublicFetch', contractId: '00en', actingParties: [ME], signatories: [OPERATOR, ME] }],
    ['a cancore-intent choice on the party’s own entry other than its fetch', { packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.FillerRegistry:FillerRegistryEntry`, choice: 'FillerRegistryEntry_Deactivate', contractId: '00en', actingParties: [ME], signatories: [OPERATOR, ME] }],
  ])('BUG-1906: %s, outside the registry’s factories, is refused', (_name, over) => {
    const proxy: TransactionNode = {
      nodeId: '40', kind: 'exercise', contractId: '00proxy', packageName: 'evil', templateId: `${'ee'.repeat(32)}:Evil:Proxy`, choice: 'Proxy_Run',
      chosenValue: v.record({}), actingParties: [], signatories: [], stakeholders: [ME, ATTACKER], consuming: false, children: [], ...over,
    };
    refused(() => check(prepared(), [after(proxy)]), /party's authority reaches/);
  });

  test('BUG-1906: a contract the party would sign below the public fetch of its own entry is refused', () => {
    const evil: TransactionNode = { nodeId: '40', kind: 'create', contractId: '00evil', packageName: 'evil', templateId: `${'ee'.repeat(32)}:Evil:FullControl`, argument: v.record({}), signatories: [ME, ATTACKER], stakeholders: [ME, ATTACKER] };
    const tx = honest();
    (tx.nodes['1'] as ExerciseNode).children = ['40'];
    Object.assign(tx.nodes, { '40': evil });
    refused(() => check(prepared(), [tx]), /makes the party sign Evil:FullControl 00evil/);
  });

  test('BUG-1906: a non-consuming event log on the fresh payout, under the batch, does not spend it', () => {
    const log: TransactionNode = {
      nodeId: '40', kind: 'exercise', contractId: 'h-10', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Holding:CnrxHolding`, choice: 'EventLog_HoldingsChange',
      chosenValue: v.record({}), actingParties: [ADMIN], signatories: [ADMIN, ME, G], stakeholders: [ADMIN, ME, G], consuming: false, children: [],
    };
    const tx = honest();
    (tx.nodes['3'] as ExerciseNode).children.push('40');
    Object.assign(tx.nodes, { '40': log });
    expect(() => check(prepared(), [tx])).not.toThrow();
  });

  test('BUG-1906: the fresh payout consumed under the batch by another party, by a choice other than Archive, is not credited', () => {
    const expire: TransactionNode = { ...(spendPayout as ExerciseNode), choice: 'Holding_Expire', actingParties: [ADMIN], signatories: [ADMIN, G] };
    const tx = honest();
    (tx.nodes['3'] as ExerciseNode).children.push('41');
    Object.assign(tx.nodes, { '41': expire });
    refused(() => check(prepared(), [tx]), /spends h-10, a holding it credits the party/);
  });

  test('BUG-1906: a fresh holding of another owner spent in the same settle is not the party’s spent payout', () => {
    const spendFee: TransactionNode = {
      nodeId: '40', kind: 'exercise', contractId: 'h-11', packageName: 'cnrx-registry', templateId: `${REG_PKG}:Cnrx.Holding:CnrxHolding`, choice: 'Archive',
      chosenValue: v.record({}), actingParties: [ADMIN, OPERATOR, G], signatories: [ADMIN, OPERATOR, G], stakeholders: [ADMIN, OPERATOR, G], consuming: true, children: [],
    };
    const tx = honest();
    (tx.nodes['3'] as ExerciseNode).children.push('40');
    Object.assign(tx.nodes, { '40': spendFee });
    expect(() => check(prepared(), [tx])).not.toThrow();
  });

  test('BUG-1906: the party’s authority in a choice below a choice that does not carry it is still found', () => {
    const outer: TransactionNode = {
      nodeId: '40', kind: 'exercise', contractId: '00book', packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.SwapIntent:FillBook`, choice: 'FillBook_RecordWithCutoff',
      chosenValue: v.record({}), actingParties: [OPERATOR], signatories: [OPERATOR], stakeholders: [OPERATOR], consuming: true, children: ['42', '41'],
    };
    const read: TransactionNode = { nodeId: '42', kind: 'fetch', contractId: '00book', packageName: 'cancore-intent', templateId: `${INTENT_PKG}:Intent.SwapIntent:FillBook`, actingParties: [OPERATOR], signatories: [OPERATOR], stakeholders: [OPERATOR] };
    const evil: TransactionNode = { nodeId: '41', kind: 'create', contractId: '00evil', packageName: 'evil', templateId: `${'ee'.repeat(32)}:Evil:FullControl`, argument: v.record({}), signatories: [ME], stakeholders: [ME] };
    refused(() => check(prepared(), [after(outer, read, evil)]), /makes the party sign Evil:FullControl/);
  });

  test('BUG-1906: a root of a package not named cancore-intent is refused', () => {
    refused(() => check(prepared(), [honest({ root: { packageName: 'evil-intent' } })]), /the root is evil-intent Intent.SwapIntent:SwapIntent/);
  });
});

describe('intent.settle of a registry without a guardian (CC, CBTC): the batch is the registry’s own settlement factory (BUG-1906)', () => {
  const OTHER_FACTORY = `${REG_PKG}:Other.Rules:Rules`;
  const other = checkIntentSettle({
    publicKey: KEY, party: ME, intent, feeBps: 30n, proof, entryCid: '00en',
    factories: { [ADMIN]: [{ ...(FACTORIES[ADMIN]?.[0] as CantonTransferFactory), guardian: undefined, factory: 'Other.Rules:Rules', holding: 'Other.Holding:Holding' }] },
  });
  const otherSettle = (batch: Partial<ExerciseNode>) => {
    const credit = [holding('10', ME, PAYOUT, false, REG_PKG, null, 'Other.Holding:Holding'), holding('11', OPERATOR, FEE, false, REG_PKG, null, 'Other.Holding:Holding')];
    const tx = honest({ credit, batchTemplate: OTHER_FACTORY, receiptFactory: OTHER_FACTORY });
    Object.assign(tx.nodes['3'] as ExerciseNode, { signatories: [ADMIN], ...batch });
    return tx;
  };

  test('BUG-1906: the batch on the admin’s factory through the SettlementFactory interface passes', () => {
    expect(() => other(prepared(), [otherSettle({})])).not.toThrow();
  });

  test.each<[string, Partial<ExerciseNode>, RegExp]>([
    ['a batch the admin does not sign', { signatories: [OPERATOR] }, /settlement factory .* lacks the signature of its admin or guardian/],
    ['a batch not run through the SettlementFactory interface', { interfaceId: undefined }, /does not exercise the SettlementFactory interface/],
  ])('BUG-1906: %s is refused', (_name, batch, detail) => {
    refused(() => other(prepared(), [otherSettle(batch)]), detail);
  });
});
