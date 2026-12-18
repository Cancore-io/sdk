import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildCantonSourceOrder,
  FILL_TICKET_DOMAIN,
  FILL_TICKET_TYPES,
  fillerIdHash,
  repayToFromParty,
  type CantonIntent,
  type CantonParty,
  type CantonSourceIntent,
  type Hex,
  type OrderJson,
  type TicketIssuedEvm,
  type TicketJson,
  type TicketOffer,
} from '@cancore/contracts';
import { allocationTemplateOf, CANTON_ALLOCATION_TEMPLATES, CANTON_TRANSFER_FACTORIES, registriesProblem, type CantonTransferFactory } from '../canton/factories';
import { FillerChains, type ChainConfig } from '../chain';
import { GatewayError } from '../errors';
import { isCantonIntent } from '../protocol/rest';
import type { FillSigner } from '../signer';
import { createRecordingEventSink, createRecordingLogger, createTestTypedDataSigner, FakeChain, FakeClock } from '../testing';
import { checkCantonSource, type CantonSourceReader } from './canton-source';
import { TicketVerifier } from './checks';
import { TicketRefusal } from './refusal';

const PARTY = 'filler-acme::12206c81aa';
const CBTC_ADMIN = 'cbtc-network::12202a83c6f4082217c175e29bc53da5f2703ba2675778ab99217a5a881a949203ff';
/** utility-registry-v0 0.8.2: the package of every committed CBTC allocation devnet holds (backend run 43920493880). */
const DA_ALLOCATION_PKG = '8c654487d9f5fb195fbcdd7b44cd8e365b1ea39c15ae62ce6c7a48343f1210dd';
/** utility-registry-v0 0.9.0: the package devnet prefers for CBTC from 17.11.2026 (backend run 44107640226, CAN-3579). */
const DA_ALLOCATION_PKG_0_9_0 = '106145fd9ef9cb0545dcf0c04e983ed41f5fe5056dcc4c84b6cdf0d14a634408';
const DA_APP_0_9_2 = '1eddd268bdd50d6e262722bea799c9455da032b3f94489e589975151b274b8c0';
const DSO = 'DSO::1220be58c29e65de40bf273be1dc2b266d43a9a002ea5b18955aeef7aac881bb471a';
/** splice-amulet 0.1.24, the Amulet package DevNet runs: the factory, the holdings and the V2 allocation are all of it. */
const AMULET_0_1_24 = '17b6f7c18efec9022dde39a19039783c68490a722e8a5088b22ee034678171a2';
/** splice-amulet 0.1.25: the package DevNet's DSO creates V2 allocations under since 17.11.2026 (CAN-3579). */
const AMULET_0_1_25 = 'c5203dee918350373a993328e345872113bd5f8c8f0f51967014d813e583ae66';
const OPERATOR = 'cancore-intent-operator::1220ee';
const ALLOCATION_TEMPLATE = `${'ab'.repeat(32)}:Cnrx.Allocation:CnrxAllocationV2`;
/** A registry pinned like cnrx-registry: its V2 allocation, a receipt allocation open to any party. */
const registryOf = (openReceipt: boolean): CantonTransferFactory => ({
  packageId: 'ab'.repeat(32), factory: 'Cnrx.Rules:CnrxRules', holding: 'Cnrx.Holding:CnrxHolding', holdingView: 'holding', offer: 'Cnrx.Transfer:CnrxTransferOffer',
  guardian: OPERATOR, serviceChoices: [], allocation: 'Cnrx.Allocation:CnrxAllocationV2', ...(openReceipt ? { openReceipt } : {}),
});

const VECTORS = join(__dirname, '..', '..', '..', '..', 'contracts', 'spec', 'vectors');
const golden = JSON.parse(readFileSync(join(VECTORS, 'canton-order.json'), 'utf8')) as {
  vector: { input: CantonSourceIntent & { createdAt: number; fillDeadline: number }; order: OrderJson; orderHash: Hex };
};

const decimal10 = (v: string): string => {
  const [whole, fraction = ''] = v.split('.');
  return `${whole}.${fraction.padEnd(10, '0')}`;
};

/** The intent wire of a Canton-source request, as `GET /v1/filler/canton/intents/{orderHash}` serves it. */
function intentOf(input: CantonSourceIntent, orderHash: Hex, legs: { payout: string; fee: string }, refundAfter: string): CantonIntent {
  const units = (BigInt(Math.round(Number(input.minReceived) * 10 ** input.wantDecimals))).toString();
  return {
    intentCid: '00si',
    templateId: `${'cd'.repeat(32)}:Intent.SwapIntent:SwapIntent`,
    orderHash,
    owner: input.ownerPartyId,
    operator: OPERATOR,
    filler: PARTY,
    fillerId: input.fillerId,
    requestId: input.requestId,
    asset: { admin: input.instrumentAdmin, id: input.instrumentId },
    amount: decimal10(input.amount),
    destination: { chainId: String(input.destinationChainId), token: input.wantToken.toLowerCase() as Hex, recipient: input.recipient.toLowerCase() as Hex },
    minReceived: { units, decimals: input.wantDecimals },
    // As the JSON Ledger API writes a Decimal: ten fraction digits.
    feeRate: decimal10(input.feeRate),
    fillDeadline: String(input.fillDeadline),
    refundAfter,
    orderCreatedAt: String(input.createdAt),
    allocationCid: '00al',
    allocation: {
      contractId: '00al',
      templateId: ALLOCATION_TEMPLATE,
      admin: input.instrumentAdmin,
      authorizer: input.ownerPartyId,
      committed: true, lockedHoldingGuardian: OPERATOR,
      settlementId: `cancore-intent/${orderHash.slice(2)}`,
      executors: [OPERATOR, input.ownerPartyId],
      settlementDeadline: refundAfter,
      legs: [
        { legId: 'payout', side: 'SENDER', otherside: PARTY, amount: legs.payout, instrumentId: input.instrumentId },
        { legId: 'fee', side: 'SENDER', otherside: OPERATOR, amount: legs.fee, instrumentId: input.instrumentId },
      ],
    },
    settlementFactory: { contractId: '00sf', live: true },
  };
}

const ACTIVE: CantonParty = { party: PARTY, publicKey: null, registry: { state: 'ACTIVE', proposalCid: null, entryCid: '00en' } };

function reader(intent: CantonIntent | Error, party: CantonParty | Error = ACTIVE): CantonSourceReader & { asked: Hex[] } {
  const asked: Hex[] = [];
  return {
    asked,
    intent: async (orderHash) => {
      asked.push(orderHash);
      if (intent instanceof Error) throw intent;
      return structuredClone(intent);
    },
    party: async () => {
      if (party instanceof Error) throw party;
      return party;
    },
  };
}

// 1250.5 CNRX at 30 bps, divided as the ledger divides (Numeric 10, half to even): 1250.5 / 1.003.
const GOLDEN_LEGS = { payout: '1246.7597208375', fee: '3.7402791625' };

function golden3(mutate: (i: CantonIntent) => void = () => undefined, party: CantonParty | Error = ACTIVE, openReceipt = true) {
  const { input, order, orderHash } = golden.vector;
  const intent = intentOf(input, orderHash, GOLDEN_LEGS, String(input.fillDeadline + 3_600));
  mutate(intent);
  const ticket = { orderHash, fillerId: fillerIdHash('acme'), deliveryKey: `0x${'0d'.repeat(20)}`, repayTo: repayToFromParty(PARTY), attempt: 0, validFrom: '1', validUntil: '2' } as TicketJson;
  const r = reader(intent, party);
  const passed: string[] = [];
  const run = (overrides: { ticket?: Partial<TicketJson>; order?: Partial<OrderJson>; requiredProofWindowSec?: number } = {}) =>
    checkCantonSource(
      {
        order: { ...order, ...overrides.order },
        ticket: { ...ticket, ...overrides.ticket },
        party: PARTY,
        fillerId: 'acme',
        requiredProofWindowSec: overrides.requiredProofWindowSec ?? 2_700,
        reader: r,
        registries: { [input.instrumentAdmin]: [registryOf(openReceipt)] },
      },
      (check) => void passed.push(check),
    );
  return { run, passed, reader: r, orderHash };
}

async function refusal(promise: Promise<unknown>): Promise<TicketRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TicketRefusal) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('V-C1…V-C7 on the golden Canton-source order (CAN-1863, CAN-3408)', () => {
  test('a committed intent that names this filler passes every check, in order', async () => {
    const g = golden3();
    await g.run();
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
    expect(g.reader.asked).toEqual([golden.vector.orderHash]);
  });

  test('V-C3: the hash recomputed from the intent fields is the canton-order.json orderHash', async () => {
    const { input, orderHash } = golden.vector;
    expect(buildCantonSourceOrder({ ...input, minReceived: '1200250000', wantDecimals: 0 }).orderHash).toBe(orderHash);
    await expect(golden3().run()).resolves.toBeUndefined();
  });

  test('a fee rate at 0 leaves one leg: the whole give to the filler', async () => {
    const { input } = golden.vector;
    const zero = { ...input, feeRate: '0' };
    const built = buildCantonSourceOrder(zero);
    const intent = intentOf(zero, built.orderHash, { payout: '1250.5', fee: '0' }, String(input.fillDeadline + 3_600));
    intent.allocation!.legs = intent.allocation!.legs.slice(0, 1);
    const passed: string[] = [];
    await checkCantonSource(
      {
        order: built.order as unknown as OrderJson,
        ticket: { orderHash: built.orderHash, repayTo: repayToFromParty(PARTY) } as TicketJson,
        party: PARTY, fillerId: 'acme', requiredProofWindowSec: 2_700, reader: reader(intent),
        registries: { [input.instrumentAdmin]: [registryOf(true)] },
      },
      (check) => void passed.push(check),
    );
    expect(passed).toHaveLength(7);
  });

  type Case = [name: string, mutate: (i: CantonIntent) => void, check: string, reason: string, run?: Parameters<ReturnType<typeof golden3>['run']>[0], party?: CantonParty | Error];
  const cases: Case[] = [
    ['V-C1: no live intent names this filler (UNKNOWN_TICKET)', () => undefined, 'V-C1', 'ESCROW_NOT_OPEN'],
    ['V-C1: the intent names another filler party', (i) => void (i.filler = 'other::1220ff'), 'V-C1', 'ESCROW_MISMATCH'],
    ['V-C1: the intent names another fillerId', (i) => void (i.fillerId = 'other'), 'V-C1', 'ESCROW_MISMATCH'],
    ['V-C1: the contract is not a SwapIntent', (i) => void (i.templateId = `${'cd'.repeat(32)}:Intent.DeliveryReceipt:DeliveryOrder`), 'V-C1', 'ESCROW_MISMATCH'],
    ['V-C1: the read answers for another order', (i) => void (i.orderHash = `0x${'ee'.repeat(32)}`), 'V-C1', 'ESCROW_MISMATCH'],
    ['V-C2: another amount than the offer', (i) => void (i.amount = '1250.4'), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another instrument', (i) => void (i.asset = { ...i.asset, id: 'CC' }), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another destination chain', (i) => void (i.destination = { ...i.destination, chainId: '56' }), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another recipient', (i) => void (i.destination = { ...i.destination, recipient: `0x${'99'.repeat(20)}` }), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another minReceived', (i) => void (i.minReceived = { ...i.minReceived, units: '1200249999' }), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another fee rate', (i) => void (i.feeRate = '0.004'), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another fillDeadline', (i) => void (i.fillDeadline = String(Number(i.fillDeadline) - 1)), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another orderCreatedAt', (i) => void (i.orderCreatedAt = String(Number(i.orderCreatedAt) + 1)), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another owner', (i) => void (i.owner = 'mallory::1220ab'), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: another requestId', (i) => void (i.requestId = 'req-other'), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C2: a fee rate the order cannot carry', (i) => void (i.feeRate = '0.00305'), 'V-C2', 'ESCROW_MISMATCH'],
    ['V-C3: the offered order is the intent, but the ticket names another hash', () => undefined, 'V-C3', 'ESCROW_MISMATCH'],
    ['V-C4: the allocation is not live', (i) => void (i.allocation = null), 'V-C4', 'ESCROW_NOT_OPEN'],
    ['V-C4: the allocation read is not allocationCid', (i) => void (i.allocation!.contractId = '00xx'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: an allocation template that is not pinned', (i) => void (i.allocation!.templateId = `${'99'.repeat(32)}:Cnrx.Allocation:CnrxAllocationV2`), 'V-C4', 'ESCROW_MISMATCH'],
    ['BUG-1613 V-C4: missing locked holding evidence', (i) => { delete i.allocation!.lockedHoldingGuardian; }, 'V-C4', 'ESCROW_MISMATCH'],
    ['BUG-1613 V-C4: another guardian', (i) => void (i.allocation!.lockedHoldingGuardian = 'another'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: not committed (the owner could withdraw before refundAfter)', (i) => void (i.allocation!.committed = false), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: authorized by another party than the owner', (i) => void (i.allocation!.authorizer = 'mallory::1220ab'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: another set of executors (the owner alone)', (i) => void (i.allocation!.executors = [i.owner]), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: another set of executors (the filler among them)', (i) => void (i.allocation!.executors = [i.operator, i.owner, PARTY]), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: another set of executors (a third party for the owner)', (i) => void (i.allocation!.executors = [i.operator, 'mallory::1220ab']), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: settlementDeadline is not refundAfter', (i) => void (i.allocation!.settlementDeadline = String(Number(i.refundAfter) + 1)), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: no settlement deadline', (i) => void (i.allocation!.settlementDeadline = null), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: another settlement', (i) => void (i.allocation!.settlementId = 'cancore-intent/other'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: the net leg pays another party', (i) => void (i.allocation!.legs[0]!.otherside = 'other-filler::1220cc'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: the fee leg pays the filler instead of the operator', (i) => void (i.allocation!.legs[1]!.otherside = PARTY), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: the net leg is one unit short', (i) => void (i.allocation!.legs[0]!.amount = '1246.7597208374'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: a third leg', (i) => void i.allocation!.legs.push({ legId: 'extra', side: 'SENDER', otherside: 'mallory::1220ab', amount: '0.1', instrumentId: 'CNRX' }), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: the net leg on the receiving side', (i) => void (i.allocation!.legs[0]!.side = 'RECEIVER'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C4: a leg of another instrument', (i) => void (i.allocation!.legs[1]!.instrumentId = 'CC'), 'V-C4', 'ESCROW_MISMATCH'],
    ['V-C5: ticket.repayTo is not the hash of this party', () => undefined, 'V-C5', 'TICKET_MISMATCH', { ticket: { repayTo: repayToFromParty('other::1220') } }],
    ['V-C5: the registry entry is only proposed', () => undefined, 'V-C5', 'OTHER', undefined, { ...ACTIVE, registry: { state: 'PROPOSED', proposalCid: '00pp', entryCid: null } }],
    ['V-C5: the registry entry was removed', () => undefined, 'V-C5', 'OTHER', undefined, { ...ACTIVE, registry: { state: 'REMOVED', proposalCid: null, entryCid: null } }],
    ['V-C5: another party is registered for the fillerId', () => undefined, 'V-C5', 'OTHER', undefined, { ...ACTIVE, party: 'other::1220' }],
    ['V-C5: the registry cannot be read (N-12)', () => undefined, 'V-C5', 'OTHER', undefined, new GatewayError('CANTON_UNAVAILABLE', true, 'down')],
    ['V-C6: refundAfter − fillDeadline one second short of the proof window', () => undefined, 'V-C6', 'PROOF_WINDOW_TOO_SHORT', { requiredProofWindowSec: 3_601 }],
    ['BUG-1940 V-C6: refundAfter is not unix seconds', (i) => void (i.refundAfter = i.allocation!.settlementDeadline = '1e12'), 'V-C6', 'ESCROW_MISMATCH'],
    ['V-C7 TC-SDK-3408-01: the registry rotated the settlement factory the owner approved', (i) => void (i.settlementFactory = { contractId: '00sf', live: false }), 'V-C7', 'OTHER'],
    ['V-C7 TC-SDK-3408-02: a filler-gateway before CAN-3408 says nothing of the factory', (i) => void delete i.settlementFactory, 'V-C7', 'OTHER'],
    ['V-C7 TC-SDK-3408-03: the factory is null', (i) => void (i.settlementFactory = null), 'V-C7', 'OTHER'],
  ];

  // A rest parameter: jest reads a callback with more parameters than the row has columns as a `done` test.
  test.each(cases)('%s', async (...row: Case) => {
    const [name, mutate, check, reason, run, party] = row;
    const g = golden3(mutate, party ?? ACTIVE);
    if (name.startsWith('V-C1: no live intent')) g.reader.intent = async () => Promise.reject(new GatewayError('UNKNOWN_TICKET', false, 'none'));
    const overrides = name.startsWith('V-C3') ? { ticket: { orderHash: `0x${'ee'.repeat(32)}` as Hex }, order: {} } : run;
    if (name.startsWith('V-C3')) {
      // The read answers for the ticket's hash, and the order offered is the intent's own: only the label lies.
      g.reader.intent = async () => ({ ...intentOf(golden.vector.input, golden.vector.orderHash, GOLDEN_LEGS, String(golden.vector.input.fillDeadline + 3_600)), orderHash: `0x${'ee'.repeat(32)}` });
    }
    const r = await refusal(g.run(overrides));
    expect({ check: r.check, reason: r.reason }).toEqual({ check, reason });
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7'].slice(0, ['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7'].indexOf(check)));
  });

  test.each([
    ['INTENT_REFUNDED', 'refunded', 'SwapIntent_Cancel'],
    ['INTENT_SETTLED', 'settled', 'SwapIntent_SettleWithProof'],
  ])('TC-SDK-3131-07: V-C1 on an intent filler-gateway reports closed (%s) names the closure, not an unverifiable read', async (code, closure, choice) => {
    const g = golden3();
    g.reader.intent = async () => Promise.reject(new GatewayError(code, true, `closed by ${choice} in update 1220cafe`));
    const r = await refusal(g.run());
    expect(r).toMatchObject({ check: 'V-C1', reason: 'ESCROW_NOT_OPEN', detail: `the SwapIntent is ${closure}: filler-gateway ${code}: closed by ${choice} in update 1220cafe` });
  });

  test('V-C1: a read that fails is unverifiable, never passed (N-12)', async () => {
    const g = golden3();
    g.reader.intent = async () => Promise.reject(new GatewayError('CANTON_UNAVAILABLE', true, 'participant down'));
    const r = await refusal(g.run());
    expect(r).toMatchObject({ check: 'V-C1', reason: 'ESCROW_NOT_OPEN', detail: expect.stringMatching(/^unverifiable/) });
  });

  test('V-C5 (T-9): a registry not pinned as paying any party through a receipt allocation declines payout-not-ready', async () => {
    const g = golden3(undefined, ACTIVE, false);
    const r = await refusal(g.run());
    expect(r).toMatchObject({ check: 'V-C5', reason: 'OTHER', detail: expect.stringMatching(/^payout-not-ready: .*T-9/) });
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4']);
  });

  test('V-C5 (T-9) TC-SDK-3587-01: the pinned dev CNRX registry and DA Utilities 0.9.2 (CBTC) pay any party; 0.8.2 commits no allocation', () => {
    const pinned = (admin: string) => CANTON_TRANSFER_FACTORIES[admin]?.map((f) => f.openReceipt === true);
    expect(pinned('cancore::12204f383aca6af056f6d83c9b5758fbc53c27a743e2f9d591e61bc657202172524b')).toEqual([true, true, true]);
    expect(pinned(CBTC_ADMIN)).toEqual([true, true, false]);
  });

  test('the read is shape-checked before any check: a non-string field is BAD_RESPONSE, not a TypeError', () => {
    const { input, orderHash } = golden.vector;
    const ok = intentOf(input, orderHash, GOLDEN_LEGS, '1');
    expect(isCantonIntent(ok)).toBe(true);
    expect(isCantonIntent({ ...ok, allocation: { ...ok.allocation!, lockedHoldingGuardian: 1 } })).toBe(false);
    expect(isCantonIntent({ ...ok, allocation: { ...ok.allocation!, lockedHoldingGuardian: '' } })).toBe(false);
    expect(isCantonIntent({ ...ok, allocation: { ...ok.allocation!, lockedHoldingGuardian: null } })).toBe(false);
    expect(isCantonIntent({ ...ok, allocation: null })).toBe(true);
    expect(isCantonIntent({ ...ok, amount: 1250.5 })).toBe(false);
    expect(isCantonIntent({ ...ok, allocation: { ...ok.allocation!, legs: [{ ...ok.allocation!.legs[0]!, amount: 1 }] } })).toBe(false);
    expect(isCantonIntent({ ...ok, allocation: { ...ok.allocation!, executors: [1] } })).toBe(false);
    expect(isCantonIntent({ ...ok, minReceived: { units: '1', decimals: '6' } })).toBe(false);
    const { settlementFactory: _f, ...noFactory } = ok;
    expect(isCantonIntent(noFactory)).toBe(true);
    expect(isCantonIntent({ ...ok, settlementFactory: null })).toBe(true);
    expect(isCantonIntent({ ...ok, settlementFactory: { contractId: '00sf', live: 'true' } })).toBe(false);
    expect(isCantonIntent({ ...ok, settlementFactory: { live: true } })).toBe(false);
  });

  /** V-C4 of the golden order against `registry`, the intent mutated first; the checks passed and the refusal, if any. */
  async function againstRegistry(registry: CantonTransferFactory, mutate: (i: CantonIntent) => void = () => undefined) {
    const { input, order, orderHash } = golden.vector;
    const intent = intentOf(input, orderHash, GOLDEN_LEGS, String(input.fillDeadline + 3_600));
    mutate(intent);
    const passed: string[] = [];
    const run = checkCantonSource(
      {
        order, ticket: { orderHash, repayTo: repayToFromParty(PARTY) } as TicketJson, party: PARTY, fillerId: 'acme', requiredProofWindowSec: 2_700,
        reader: reader(intent), registries: { [input.instrumentAdmin]: [registry] },
      },
      (check) => void passed.push(check),
    );
    return { passed, error: await run.then(() => undefined, (e: unknown) => e) };
  }

  test('BUG-1613 V-C4: a CNRX pin that names no guardian refuses an intent without evidence, never matching undefined to undefined', async () => {
    const { guardian: _g, ...unguarded } = registryOf(true);
    const { passed, error } = await againstRegistry(unguarded, (i) => void delete i.allocation!.lockedHoldingGuardian);
    expect(error).toBeInstanceOf(TicketRefusal);
    expect(error).toMatchObject({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
    expect(passed).toEqual(['V-C1', 'V-C2', 'V-C3']);
  });

  test('CAN-3866: the allocation exactly as backend allocationWire serves it, with and without the producer evidence', async () => {
    // backend apps/trading/src/filler-canton/filler-intent.ts allocationWire, plus lockedHoldingGuardian only on a proven set.
    const WIRE_KEYS = ['admin', 'authorizer', 'committed', 'contractId', 'executors', 'legs', 'settlementDeadline', 'settlementId', 'templateId'];
    const { input, orderHash } = golden.vector;
    const { lockedHoldingGuardian: _l, ...served } = intentOf(input, orderHash, GOLDEN_LEGS, '1').allocation!;
    expect(Object.keys(served).sort()).toEqual(WIRE_KEYS);

    const full = await againstRegistry(registryOf(true));
    expect(full).toEqual({ passed: ['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7'], error: undefined });
    // A missing holding or a mixed set makes the producer omit the field: the same body as an older backend.
    const omitted = await againstRegistry(registryOf(true), (i) => void delete i.allocation!.lockedHoldingGuardian);
    expect(omitted.error).toMatchObject({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
    const foreign = await againstRegistry(registryOf(true), (i) => void (i.allocation!.lockedHoldingGuardian = 'guardian-prime::1220'));
    expect(foreign.error).toMatchObject({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
  });

  test('the registries come from the reader (CantonOperations.registries) when the input names none: a stand registrar', async () => {
    const { input, order, orderHash } = golden.vector;
    const intent = intentOf(input, orderHash, GOLDEN_LEGS, String(input.fillDeadline + 3_600));
    const ticket = { orderHash, repayTo: repayToFromParty(PARTY) } as TicketJson;
    const run = (registries?: Record<string, CantonTransferFactory[]>) =>
      checkCantonSource({ order, ticket, party: PARTY, fillerId: 'acme', requiredProofWindowSec: 2_700, reader: { ...reader(intent), ...(registries ? { registries } : {}) } }, () => undefined);
    await expect(run({ [input.instrumentAdmin]: [registryOf(true)] })).resolves.toBeUndefined();
    // Without it, the published pins: the stand's registrar is not among them.
    const r = await refusal(run());
    expect(r).toMatchObject({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
  });

  test('V-C6: exactly the required window passes', async () => {
    await expect(golden3().run({ requiredProofWindowSec: 3_600 })).resolves.toBeUndefined();
  });
});

describe('V-C4 and V-C5 on a DA Utilities CBTC give (CAN-3587)', () => {
  /** A CBTC intent of the golden terms, its give committed in the allocation `templateId`; checked against the published pins unless `registries` names others. */
  function cbtc(templateId: string, registries?: Readonly<Record<string, readonly CantonTransferFactory[]>>) {
    const input = { ...golden.vector.input, instrumentAdmin: CBTC_ADMIN, instrumentId: 'CBTC' };
    const built = buildCantonSourceOrder(input);
    const intent = intentOf(input, built.orderHash, GOLDEN_LEGS, String(input.fillDeadline + 3_600));
    intent.allocation!.templateId = templateId;
    const passed: string[] = [];
    const run = () =>
      checkCantonSource(
        {
          order: built.order as unknown as OrderJson,
          ticket: { orderHash: built.orderHash, repayTo: repayToFromParty(PARTY) } as TicketJson,
          party: PARTY, fillerId: 'acme', requiredProofWindowSec: 2_700, reader: reader(intent),
          ...(registries ? { registries } : {}),
        },
        (check) => void passed.push(check),
      );
    return { run, passed };
  }

  test('TC-SDK-3587-02: a committed AllocationV2 of utility-registry-v0 passes V-C1…V-C7 on the published pin', async () => {
    const g = cbtc(`${DA_ALLOCATION_PKG}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`);
    await g.run();
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
  });

  test('TC-SDK-3587-08: a committed AllocationV2 of utility-registry-v0 0.9.0 passes V-C1…V-C7 on the published pin', async () => {
    const g = cbtc(`${DA_ALLOCATION_PKG_0_9_0}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`);
    await g.run();
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
  });

  test.each([
    ['TC-SDK-3587-03: the AllocationV2 template under the app package, not utility-registry-v0', `${DA_APP_0_9_2}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`],
    ['TC-SDK-3587-04: a DvpLegAllocation of utility-registry-v0, not the committed V2 allocation', `${DA_ALLOCATION_PKG}:Utility.Registry.V0.Holding.Allocation:DvpLegAllocation`],
    ['TC-SDK-3587-05: a CNRX allocation template under the CBTC admin', `${'ab'.repeat(32)}:Cnrx.Allocation:CnrxAllocationV2`],
  ])('%s is refused at V-C4', async (_name, templateId) => {
    const g = cbtc(templateId);
    const r = await refusal(g.run());
    expect({ check: r.check, reason: r.reason }).toEqual({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3']);
  });

  test('TC-SDK-3587-06: a DA pin not marked as paying any party declines V-C5 payout-not-ready', async () => {
    const closed = { [CBTC_ADMIN]: (CANTON_TRANSFER_FACTORIES[CBTC_ADMIN] ?? []).map((f) => ({ ...f, openReceipt: false })) };
    const g = cbtc(`${DA_ALLOCATION_PKG}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`, closed);
    const r = await refusal(g.run());
    expect(r).toMatchObject({ check: 'V-C5', reason: 'OTHER', detail: expect.stringMatching(/^payout-not-ready: .*T-9/) });
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4']);
  });

  test('TC-SDK-3587-07: the allocation template is read from allocationPackageId, falling back to packageId', () => {
    expect(CANTON_ALLOCATION_TEMPLATES[CBTC_ADMIN]).toEqual([DA_ALLOCATION_PKG_0_9_0, DA_ALLOCATION_PKG].map((p) => `${p}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`));
    expect(allocationTemplateOf(registryOf(true))).toBe(ALLOCATION_TEMPLATE);
    const [da] = CANTON_TRANSFER_FACTORIES[CBTC_ADMIN] ?? [];
    expect(registriesProblem({ [CBTC_ADMIN]: [{ ...da, allocationPackageId: 'utility-registry-v0' }] })).toMatch(/allocationPackageId: expected 64 lowercase hex/);
    expect(registriesProblem({ [CBTC_ADMIN]: [da] })).toBeUndefined();
  });
});

describe('V-C4 and V-C5 on a CC (Amulet) give (CAN-3579)', () => {
  /** A CC intent of the golden terms, its give committed in the allocation `templateId`; checked against the published pins. */
  function cc(templateId: string) {
    const input = { ...golden.vector.input, instrumentAdmin: DSO, instrumentId: 'Amulet' };
    const built = buildCantonSourceOrder(input);
    const intent = intentOf(input, built.orderHash, GOLDEN_LEGS, String(input.fillDeadline + 3_600));
    intent.allocation!.templateId = templateId;
    const passed: string[] = [];
    const run = () =>
      checkCantonSource(
        {
          order: built.order as unknown as OrderJson,
          ticket: { orderHash: built.orderHash, repayTo: repayToFromParty(PARTY) } as TicketJson,
          party: PARTY, fillerId: 'acme', requiredProofWindowSec: 2_700, reader: reader(intent),
        },
        (check) => void passed.push(check),
      );
    return { run, passed };
  }

  test('TC-SDK-3579-01: a committed AmuletAllocationV2 of splice-amulet 0.1.24 passes V-C1…V-C7 on the published pin', async () => {
    const g = cc(`${AMULET_0_1_24}:Splice.AmuletAllocationV2:AmuletAllocationV2`);
    await g.run();
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
  });

  test.each([
    ['TC-SDK-3579-02: the V1 AmuletAllocation, which the V2 factory never creates', `${AMULET_0_1_24}:Splice.AmuletAllocation:AmuletAllocation`],
    ['TC-SDK-3579-03: AmuletAllocationV2 under another package', `${'cd'.repeat(32)}:Splice.AmuletAllocationV2:AmuletAllocationV2`],
    ['TC-SDK-3579-04: the CBTC allocation template under the DSO', `${DA_ALLOCATION_PKG}:Utility.Registry.V0.Holding.AllocationV2:AllocationV2`],
  ])('%s is refused at V-C4', async (_name, templateId) => {
    const g = cc(templateId);
    const r = await refusal(g.run());
    expect({ check: r.check, reason: r.reason }).toEqual({ check: 'V-C4', reason: 'ESCROW_MISMATCH' });
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3']);
  });

  test('TC-SDK-3579-06: a committed AmuletAllocationV2 of splice-amulet 0.1.25 passes V-C1…V-C7 on the published pin', async () => {
    const g = cc(`${AMULET_0_1_25}:Splice.AmuletAllocationV2:AmuletAllocationV2`);
    await g.run();
    expect(g.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
  });

  test('TC-SDK-3579-05: the DSO pin names the V2 allocation of 0.1.25 and 0.1.24 and pays any party through a receipt allocation', () => {
    expect(CANTON_ALLOCATION_TEMPLATES[DSO]).toEqual([AMULET_0_1_25, AMULET_0_1_24].map((p) => `${p}:Splice.AmuletAllocationV2:AmuletAllocationV2`));
    expect(CANTON_TRANSFER_FACTORIES[DSO]?.map((f) => f.openReceipt === true)).toEqual([true, true]);
    expect(registriesProblem({ [DSO]: CANTON_TRANSFER_FACTORIES[DSO] ?? [] })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The verifier: a Canton source runs V-C1…V-C7 in place of V-E1…V-E4
// ---------------------------------------------------------------------------

const FILL_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TICKET_KEY: Hex = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const DST_ROUTER: Hex = '0x1111111111111111111111111111111111111111';
const TOKEN: Hex = '0x00000000000000000000000000000000000000aa';
const fill: FillSigner = { ...createTestTypedDataSigner(FILL_KEY), signTransaction: async () => '0x02' };
const ticketSigner = createTestTypedDataSigner(TICKET_KEY);

async function verifierSetup(canton: { reader?: CantonSourceReader; party?: string } = {}) {
  const clock = new FakeClock();
  const nowS = Math.floor(clock.now() / 1000);
  // The dev CNRX registrar: its allocation template is the one the verifier pins (CANTON_ALLOCATION_TEMPLATES).
  const [admin, [template]] = Object.entries(CANTON_ALLOCATION_TEMPLATES)[0] as [string, string[]];
  const input: CantonSourceIntent = {
    ...golden.vector.input,
    instrumentAdmin: admin,
    destinationChainId: '1',
    wantToken: TOKEN,
    wantDecimals: 0,
    minReceived: '99',
    createdAt: nowS - 60,
    fillDeadline: nowS + 600,
  };
  const built = buildCantonSourceOrder(input);
  const order = built.order as unknown as OrderJson;
  const orderHash = built.orderHash;
  const intent = intentOf(input, orderHash, GOLDEN_LEGS, String(nowS + 600 + 3_600));
  intent.minReceived = { units: '99', decimals: 0 };
  intent.allocation!.templateId = template!;
  intent.allocation!.lockedHoldingGuardian = CANTON_TRANSFER_FACTORIES[admin]![0]!.guardian!;
  const dst = new FakeChain(1n, 'eth');
  dst.router(DST_ROUTER).ticketSigners.add(ticketSigner.address);
  dst.token(TOKEN).setBalance(fill.address, 1_000n).approve(fill.address, DST_ROUTER, 1_000n);
  dst.nativeBalances.set(fill.address.toLowerCase(), 10n ** 16n);
  const validFrom = String(nowS);
  const validUntil = String(nowS + 300);
  const offer: TicketOffer = {
    type: 'ticket.offer', id: 'g-1', fillerId: 'acme', sentAt: clock.now(), sig: '0x', orderHash, attempt: 0, order, amountOut: '99', validFrom, validUntil, acceptBy: clock.now() + 5_000,
  };
  const ticket = { orderHash, fillerId: fillerIdHash('acme'), deliveryKey: fill.address.toLowerCase(), repayTo: repayToFromParty(PARTY), attempt: 0, validFrom, validUntil };
  const ticketSig = await ticketSigner.signTypedData({ domain: FILL_TICKET_DOMAIN, types: FILL_TICKET_TYPES, primaryType: 'FillTicket', message: ticket });
  const issued = { type: 'ticket.issued', form: 'evm', fillerId: 'acme', sentAt: clock.now(), sig: '0x', orderHash, attempt: 0, ticket, ticketSig } as unknown as TicketIssuedEvm;
  const logger = createRecordingLogger();
  const config: ChainConfig = { router: DST_ROUTER, openConfirmations: 3, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: 2_700, sendGuardSec: 30, minGasWei: 10n ** 15n };
  const chains = new FillerChains({ 'eip155:1': [dst] }, { 'eip155:1': config }, logger);
  const r = canton.reader ?? reader(intent);
  const verifier = new TicketVerifier({
    chains, fillSigners: { 'eip155:1': fill }, fillerId: 'acme', ticketSigners: [ticketSigner.address], deltaIssueMs: 3_000, clock, events: createRecordingEventSink(), logger,
    ...('party' in canton ? (canton.party ? { cantonParty: canton.party } : {}) : { cantonParty: PARTY }),
    ...(canton.reader === undefined && 'reader' in canton ? {} : { cantonSource: r }),
  });
  return { verifier, input: { offer, issued, issuedAtMs: clock.now() }, dst, orderHash, intent, logger };
}

describe('TicketVerifier on a Canton source (CAN-1863)', () => {
  test('V-C1…V-C7 run in place of V-E1…V-E4; V-T1 and V-E5 are read on the destination', async () => {
    const h = await verifierSetup();
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: true });
    expect(result.checks.map((c) => c.check)).toEqual(['form', 'V-T4', 'V-T2', 'V-T3', 'V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7', 'V-T1', 'V-E5']);
  });

  test('TC-SDK-3408-04: a rotated settlement factory declines the ticket before any delivery and warns the node operator', async () => {
    const h = await verifierSetup();
    h.intent.settlementFactory = { contractId: '00sf', live: false };
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason: 'OTHER', detail: expect.stringMatching(/^V-C7: payout-not-ready: .*00sf/) });
    expect(result.checks.map((c) => c.check)).not.toContain('V-T1');
    expect(h.logger.entries.filter((l) => l.level === 'warn' && l.message === 'tickets: issued ticket refused')).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ check: 'V-C7', reason: 'OTHER' }) }),
    ]);
  });

  test('TC-SDK-3408-05: a routine decline stays an info line, not a warning', async () => {
    const h = await verifierSetup();
    h.intent.allocation!.committed = false;
    await h.verifier.verify(h.input);
    expect(h.logger.entries.filter((l) => l.message === 'tickets: issued ticket refused').map((l) => l.level)).toEqual(['info']);
  });

  test('a delivery already on the destination router: V-E5 on the intent orderHash', async () => {
    const h = await verifierSetup();
    h.dst.router(DST_ROUTER).filled.set(h.orderHash, 50n);
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: false, reason: 'OTHER', detail: expect.stringMatching(/^V-E5: already-filled/) });
  });

  test('a failed V-C stops the checks: no V-T1, no V-E5, and the decline carries its code', async () => {
    const h = await verifierSetup();
    h.intent.allocation!.executors = [h.intent.owner];
    const result = await h.verifier.verify(h.input);
    expect(result).toMatchObject({ ok: false, reason: 'ESCROW_MISMATCH', detail: expect.stringMatching(/^V-C4:/) });
    expect(result.checks.map((c) => c.check)).not.toContain('V-T1');
  });

  test('a node without a Canton reader declines a Canton source at form, never signs blind', async () => {
    const h = await verifierSetup({ reader: undefined });
    await expect(h.verifier.verify(h.input)).resolves.toMatchObject({ ok: false, reason: 'OTHER', detail: expect.stringMatching(/^form:/) });
  });
});
