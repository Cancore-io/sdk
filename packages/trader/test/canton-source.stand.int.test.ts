/**
 * Canton → EVM end to end on the shared intent stand (operator decision Н-1,
 * meta docs/runbooks/intent-stand.md): CAN-1863 (V-C1…V-C7 before the
 * receipt), CAN-2321 (the payout by SwapIntent_SettleWithProof) and CAN-3408
 * (V-C7: no delivery for an intent whose settlement factory the registry no
 * longer holds). CAN-1863 INT-03…06 hold single checks to the stand's own
 * reads: V-C3 against the stand router, V-C5 with a registry not pinned as
 * paying, V-C1 while the participant is down, V-C6 at its exact bound.
 * CAN-2321 INT-06: the filler's first settle submit answer is lost on the
 * way back; the payout of INT-01 comes from its retry. CAN-3131: filler-gateway
 * tells the SDK why an intent is gone — the operator's SwapIntent_Cancel closes
 * the filler's settlement as refunded with one alert, the payout of INT-01 reads
 * as settled. Every
 * component is the stand's own — Canton participant with cancore-intent and
 * cnrx-registry, trading and filler-gateway (decision T-1: the party's
 * operations go through Cancore), the attestor daemons, anvil with the
 * deployed CancoreRouter. Nothing is faked.
 *
 * 1. A filler on the stand's filler id logs in with its Canton party.
 * 2. The stand user opens a Canton-source intent the way a Cancore user does:
 *    POST /v1/intents/quote (the SDK filler answers the quote.request), the
 *    pick of the stand filler, then the wallet operation intent.open — trading
 *    tickets only a picked order. The reads of test 1 open IntentFactory_Open
 *    directly as the custodial owner over the JSON Ledger API.
 * 3. trading tickets it to the picked filler (CAN-2326); the SDK runs V-C1…V-C7
 *    against GET /v1/filler/canton/intents/{orderHash}, receipts, fills on anvil.
 * 4. The attestors sign, filler-gateway delivers settle.attestations, the SDK
 *    runs intent.settle: checks the prepared SwapIntent_SettleWithProof, signs
 *    it with the party key, trading submits.
 * 5. The intent is gone, the party holds the payout.
 *
 *   CANCORE_INTENT_STAND_ENV=<out>/intent-stand.env npx jest --selectProjects int --runInBand packages/trader/test/canton-source.stand.int.test.ts
 *
 * Skipped, with the cause named, only when no stand env file is named at all
 * (this repository's CI). Once one is named — the intent-stand job — a missing
 * key or runtime fails the suite: on the stand a skip is never a pass
 * (CONTRIBUTING §2). Every key in it is a stand-only test value.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { buildCantonSourceOrder, CANCORE_ROUTER_ABI, cantonInclusiveFeeSplit, fillerIdHash, repayToFromParty, type CantonParty, type Hex, type OrderJson } from '@cancore/contracts';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { createCantonOperations, type CantonOperations, type CantonPartySigner } from '../src/filler/canton/operations';
import { registriesProblem, type CantonTransferFactory } from '../src/filler/canton/factories';
import { scaled } from '../src/filler/canton/checks';
import { encodeFunctionCall, entryOf, type AbiEntry } from '../src/filler/chain/abi';
import { createFiller, type Filler } from '../src/filler/filler';
import { GatewayError } from '../src/filler/errors';
import type { StageEvent } from '../src/filler/events';
import { cantonClosure } from '../src/filler/settlement/refusals';
import type { EvmRpc } from '../src/filler/rpc';
import type { HttpFetch, WebSocketFactory } from '../src/filler/runtime';
import { createRecordingEventSink, createRecordingLogger, createTestFillSigner, createTestTypedDataSigner, InMemoryFillerStore } from '../src/filler/testing';
import { checkCantonSource, intentOrder } from '../src/filler/tickets/canton-source';
import { TicketRefusal } from '../src/filler/tickets/refusal';
import { attestationsOf, ledgerEffects } from './stand/attestors';
import { standToken } from './stand/keycloak';
import { IntentTransactionRefusedError, registryPackagesOf, verifyPreparedTransaction, type IntentSigningPolicy } from '@cancore/wallet/canton';
import { concat, decodePreparedTransaction } from '@cancore/wallet/canton/proto';
import { type DamlTransaction_NodeSeed, PreparedTransaction } from '@canton-network/core-ledger-proto';

const ENV_FILE = process.env.CANCORE_INTENT_STAND_ENV ?? process.env.INTENT_STAND_ENV;
const KEYS = [
  'FILLER_GATEWAY_WS_URL', 'FILLER_GATEWAY_SIGNER', 'TICKET_SIGNERS', 'EVM_RPC_URL', 'INTENT_ROUTER_ADDRESS',
  'CANTON_JSON_API_URL', 'CANTON_TOKEN_URL', 'CANTON_CLIENT_ID', 'CANTON_CLIENT_SECRET', 'CANTON_PARTICIPANT_UID', 'CANTON_ORIGIN_ID',
  'CNRX_ADMIN_PARTY', 'CANTON_TRANSFER_FACTORIES_JSON',
  'STAND_FILLER_ID', 'STAND_FILLER_MESSAGE_KEY', 'STAND_FILLER_EVM_KEY', 'STAND_FILLER_CANTON_PARTY', 'STAND_FILLER_CANTON_PARTY_KEY', 'STAND_FILLER_REGISTRY_ENTRY_CID',
  'STAND_OWNER_PARTY', 'STAND_ROUTE_OUTPUT_TOKEN', 'STAND_ROUTE_OUTPUT_DECIMALS', 'STAND_INTENT_FACTORY_CID',
  'TRADING_URL', 'GATEWAY_URL', 'STAND_USER_TOKEN_URL', 'STAND_USER_CLIENT_ID', 'STAND_USER_CLIENT_SECRET', 'STAND_USER_NAME', 'STAND_USER_PASSWORD',
  'INTENT_OPERATOR_PARTY_ID', 'INTENT_BOOK_GUARDIAN_PARTY', 'INTENT_ATTESTOR_GOVERNOR_PARTY', 'INTENT_ATTESTOR_REGISTRY_CID', 'INTENT_ATTESTOR_SET_COMMITMENT',
] as const;
type StandKey = (typeof KEYS)[number];

function readStand(): { env: Record<StandKey, string> } | { skip: string } | { broken: string } {
  if (!ENV_FILE) return { skip: 'CANCORE_INTENT_STAND_ENV is not set: no intent stand (decision Н-1, the intent-stand job)' };
  const file: Record<string, string> = Object.fromEntries(
    readFileSync(ENV_FILE, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^["']|["']$/g, '')]),
  );
  const value = (k: string) => process.env[k] ?? file[k];
  const missing = KEYS.filter((k) => !value(k));
  if (missing.length > 0) return { broken: `${ENV_FILE} lacks ${missing.join(', ')}` };
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket !== 'function') return { broken: 'no global WebSocket (Node ≥ 22)' };
  return { env: Object.fromEntries(KEYS.map((k) => [k, value(k) as string])) as Record<StandKey, string> };
}

const stand = readStand();
if ('skip' in stand) console.warn(`canton-source.stand.int.test.ts skipped: ${stand.skip}`);
// A stand that was asked for and is not usable fails, it never skips.
if ('broken' in stand) {
  test('the intent stand env is complete (CAN-1863)', () => {
    throw new Error(`the intent stand is not usable: ${stand.broken}`);
  });
}
const live = 'env' in stand ? describe : describe.skip;
const E = ('env' in stand ? stand.env : {}) as Record<StandKey, string>;

const INTENT = '#cancore-intent:Intent.SwapIntent';
const BOOK_ROOT = '#cancore-intent:Intent.BookRoot:BookRoot';
const FILL_ROOT = '#cancore-intent:Intent.BookRoot:FillRoot';
const CNRX = '#cnrx-registry:Cnrx';
const FACTORY_PIN = '#cancore-intent:Intent.RegistryFactoryPin:RegistryFactoryPin';
const BURN_MINT = '#splice-api-token-burn-mint-v1:Splice.Api.Token.BurnMintV1:BurnMintFactory';
// SwapIntent validTerms: refundAfter − fillDeadline ∈ [30 min, 4 h].
const MIN_PROOF_WINDOW_S = 30 * 60;
const GIVE = '10.0';

// -- The JSON Ledger API v2 of the stand participant ----------------------------------------

let token: { value: string; until: number } | undefined;
async function bearer(): Promise<string> {
  if (token && Date.now() < token.until) return token.value;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: E.CANTON_CLIENT_ID, client_secret: E.CANTON_CLIENT_SECRET, scope: 'openid' });
  const res = await fetch(E.CANTON_TOKEN_URL, { method: 'POST', body });
  if (!res.ok) throw new Error(`token endpoint ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { access_token: string; expires_in?: number };
  token = { value: json.access_token, until: Date.now() + Math.max(0, (json.expires_in ?? 90) - 30) * 1000 };
  return token.value;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${E.CANTON_JSON_API_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${await bearer()}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} ${res.status}: ${text.slice(0, 600)}`);
  return (text ? JSON.parse(text) : null) as T;
}

interface Created {
  contractId: string;
  templateId: string;
  createArgument: Record<string, unknown>;
}

async function active(party: string, templateId: string, pred: (a: Record<string, unknown>) => boolean = () => true): Promise<Created[]> {
  const { offset } = await api<{ offset: number }>('/v2/state/ledger-end');
  const res = await api<unknown>('/v2/state/active-contracts', {
    filter: { filtersByParty: { [party]: { cumulative: [{ identifierFilter: { TemplateFilter: { value: { templateId, includeCreatedEventBlob: false } } } }] } } },
    verbose: false,
    activeAtOffset: offset,
  });
  return (Array.isArray(res) ? res : [res])
    .map((r) => (r as { contractEntry?: { JsActiveContract?: { createdEvent?: Created } } })?.contractEntry?.JsActiveContract?.createdEvent)
    .filter((c): c is Created => c !== undefined && pred(c.createArgument));
}

let commands = 0;
async function submit(actAs: string[], command: Record<string, unknown> | Record<string, unknown>[], readAs: string[] = []): Promise<Created[]> {
  const res = await api<{ transactionTree?: { eventsById?: Record<string, unknown> } }>('/v2/commands/submit-and-wait-for-transaction-tree', {
    commands: Array.isArray(command) ? command : [command],
    commandId: `can-1863-${Date.now()}-${commands++}`,
    actAs,
    readAs,
  });
  return Object.values(res.transactionTree?.eventsById ?? {})
    .map((e) => (e as { CreatedTreeEvent?: { value?: Created } }).CreatedTreeEvent?.value)
    .filter((c): c is Created => c !== undefined);
}
const exercise = (templateId: string, contractId: string, choice: string, choiceArgument: unknown) => ({ ExerciseCommand: { templateId, contractId, choice, choiceArgument } });
const createdOf = (events: Created[], suffix: string) => events.find((c) => c.templateId.endsWith(suffix))?.contractId;
const hexOf = (v: unknown) => `0x${String(typeof v === 'string' ? v : (v as { hex?: string })?.hex ?? '').replace(/^0x/, '')}`.toLowerCase();
const ledgerHex = (h: string) => ({ hex: h.replace(/^0x/, '').toLowerCase() });
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

// -- trading, as the stand user (Keycloak password grant, the gateway's own client) ---------------

/** trading serves the user API with its own JWT guard; the gateway is tried when trading refuses the token or the path. */
async function userApi<T>(path: string, body: unknown): Promise<T> {
  let last = '';
  for (const base of [E.TRADING_URL, E.GATEWAY_URL]) {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await standToken('user')}` }, body: JSON.stringify(body) });
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : null) as T;
    last = `${base}${path}: ${res.status} ${text.slice(0, 600)}`;
    if (res.status !== 401 && res.status !== 404) break;
  }
  throw new Error(`POST ${last}`);
}

interface Pick {
  orderHash: Hex;
  feeBps: number;
  inputAmount: string;
  amountOut: string;
  fillDeadline: number;
  refundAfter: number | null;
}

/** quote → pick of the stand filler → intent.open, as the stand user whose account party is the custodial owner. */
async function openAsUser(recipient: Hex): Promise<Pick> {
  // trading forwards outputAsset as given and quote.request admits only a lowercase address.
  const quote = await userApi<{ quoteId: string; offers: Array<{ fillerId: string; amountOut: string }> }>('/v1/intents/quote', {
    src: 'canton:devnet', dst: 'eip155:11155111', inputToken: { admin: E.CNRX_ADMIN_PARTY, id: 'CNRX' },
    inputAmount: scaled(GIVE).toString(), outputAsset: E.STAND_ROUTE_OUTPUT_TOKEN.toLowerCase(), recipient,
  });
  const offer = quote.offers.find((o) => o.fillerId === E.STAND_FILLER_ID);
  if (!offer) throw new Error(`the quote has no offer of ${E.STAND_FILLER_ID}: ${JSON.stringify(quote)}`);
  const pick = await userApi<Pick>(`/v1/intents/quote/${quote.quoteId}/pick`, { fillerId: E.STAND_FILLER_ID });
  const shard = pick.orderHash.slice(2, 3);
  // settle needs the operator's FillBook of the shard: open it now, not in the middle of the payout.
  await Promise.all([bookOf('IntentBook', shard), bookOf('FillBook', shard)]);
  const prepared = await userApi<{ operationId: string; legs: unknown[] }>('/wallet/operations/prepare', { type: 'intent.open', params: { quoteId: quote.quoteId } });
  // The custodial owner confirms intent.open with no signature of its own (OWNER_CONFIRMED).
  await userApi('/wallet/operations/submit', { operationId: prepared.operationId, signatures: [] });
  return { ...pick, orderHash: pick.orderHash.toLowerCase() as Hex };
}

/**
 * The registrar's CnrxPause as a context entry: cnrx-registry 0.2.4 (CAN-2730) refuses burn/mint and allocate
 * without it under `cnrx/pause`.
 */
async function cnrxPauseContext(): Promise<Record<string, unknown>> {
  const admin = E.CNRX_ADMIN_PARTY;
  const [pause] = await active(admin, `${CNRX}.Pause:CnrxPause`, (a) => a.admin === admin);
  if (!pause) throw new Error('the stand has no CnrxPause of the registrar');
  return { 'cnrx/pause': { tag: 'AV_ContractId', value: pause.contractId } };
}

/** CNRX the registrar mints to the owner, free: the give the open commits. */
async function mintGive(owner: string, amount: string): Promise<string[]> {
  const admin = E.CNRX_ADMIN_PARTY;
  const [rules] = await active(admin, `${CNRX}.Rules:CnrxRules`, (a) => a.admin === admin);
  const [supply] = await active(admin, `${CNRX}.Supply:CnrxSupply`, (a) => (a.instrumentId as { admin: string }).admin === admin);
  if (!rules || !supply) throw new Error('the stand has no CnrxRules / CnrxSupply of the registrar');
  const events = await submit([admin, owner], exercise(BURN_MINT, rules.contractId, 'BurnMintFactory_BurnMint', {
    expectedAdmin: admin,
    instrumentId: { admin, id: 'CNRX' },
    inputHoldingCids: [],
    outputs: [{ owner, amount, context: { values: {} } }],
    extraActors: [owner],
    extraArgs: {
      context: { values: { 'cnrx/supply': { tag: 'AV_ContractId', value: supply.contractId }, ...(await cnrxPauseContext()) } },
      meta: { values: {} },
    },
  }));
  return events.filter((c) => c.templateId.endsWith(':CnrxHolding')).map((c) => c.contractId);
}

/** The operator's book of a shard, opened out of its root when there is none (as the stand's own cases do). */
async function bookOf(kind: 'IntentBook' | 'FillBook', shard: string): Promise<string> {
  const operator = E.INTENT_OPERATOR_PARTY_ID;
  const [book] = await active(operator, `${INTENT}:${kind}`, (a) => a.operator === operator && a.shard === shard && (kind === 'IntentBook' || a.governor === E.INTENT_ATTESTOR_GOVERNOR_PARTY));
  if (book) return book.contractId;
  const [root] = kind === 'IntentBook' ? await active(operator, BOOK_ROOT, (a) => a.operator === operator) : await active(operator, FILL_ROOT, (a) => a.operator === operator && a.governor === E.INTENT_ATTESTOR_GOVERNOR_PARTY);
  if (!root) throw new Error(`no ${kind === 'IntentBook' ? 'BookRoot' : 'FillRoot'} of the operator on the stand`);
  const events = await submit([operator], exercise(kind === 'IntentBook' ? BOOK_ROOT : FILL_ROOT, root.contractId, kind === 'IntentBook' ? 'BookRoot_OpenIntentBook' : 'FillRoot_OpenFillBook', { shard }));
  const cid = createdOf(events, `:${kind}`);
  if (!cid) throw new Error(`opening the ${kind} of shard ${shard} created none`);
  return cid;
}

/**
 * The operator's live RegistryFactoryPin of CNRX whose allocation and settlement factory are the registrar's
 * CnrxAllocationRules, as cancore-intent 0.5.0+ Open requires (CAN-3172). Read at the call, not taken from the stand
 * env: trading may rotate the operator's pins on any step (CAN-3505). A canton-delivery Dispatch rotates them to a
 * transfer-only pin, since trading cannot read the registrar's CnrxAllocationRules to carry them over, so the pin is
 * created when none is live, as meta's operatorFactoryPin does at bring-up; a second live pin of the operator is safe.
 */
async function cnrxFactoryPin(): Promise<string> {
  const admin = E.CNRX_ADMIN_PARTY;
  const operator = E.INTENT_OPERATOR_PARTY_ID;
  const [rules] = await active(admin, `${CNRX}.Allocation:CnrxAllocationRules`, (a) => a.admin === admin);
  if (!rules) throw new Error('the stand has no CnrxAllocationRules of the registrar');
  const [pin] = await active(operator, FACTORY_PIN, (a) => {
    const instrument = a.instrumentId as { admin?: string; id?: string };
    return a.operator === operator && instrument.admin === admin && instrument.id === 'CNRX'
      && a.allocationFactory === rules.contractId && a.settlementFactory === rules.contractId;
  });
  if (pin) return pin.contractId;
  const createArguments = { operator, instrumentId: { admin, id: 'CNRX' }, allocationFactory: rules.contractId, settlementFactory: rules.contractId, transfer: null };
  const created = createdOf(await submit([operator], { CreateCommand: { templateId: FACTORY_PIN, createArguments } }), ':RegistryFactoryPin');
  if (!created) throw new Error('pinning CnrxAllocationRules for the operator created no RegistryFactoryPin');
  return created;
}

/** IntentFactory_Open by the custodial owner: the give committed to the stand filler, the intent created. */
async function openIntent(deadlines: { fillDeadline: number; refundAfter: number }) {
  const owner = E.STAND_OWNER_PARTY;
  const [factory] = await active(E.INTENT_OPERATOR_PARTY_ID, `${INTENT}:IntentFactory`, () => true).then((all) => all.filter((f) => f.contractId === E.STAND_INTENT_FACTORY_CID));
  if (!factory) throw new Error('STAND_INTENT_FACTORY_CID is not a live IntentFactory of the operator');
  const minFee = Number(factory.createArgument.minFeeRate ?? 0);
  const feeRate = minFee > 0.003 ? String(minFee) : '0.003';
  const nowS = Math.floor(Date.now() / 1000);
  const requestId = `qr_${randomUUID()}`;
  const decimals = Number(E.STAND_ROUTE_OUTPUT_DECIMALS);
  const minUnits = 10n ** BigInt(decimals); // one whole output token
  const recipient = `0x${'b0'.repeat(20)}`;
  const built = buildCantonSourceOrder({
    ownerPartyId: owner, requestId, instrumentAdmin: E.CNRX_ADMIN_PARTY, instrumentId: 'CNRX', amount: GIVE, destinationChainId: '11155111',
    wantToken: E.STAND_ROUTE_OUTPUT_TOKEN, wantDecimals: 0, minReceived: minUnits.toString(), recipient,
    createdAt: nowS - 5, fillDeadline: deadlines.fillDeadline, feeRate, cantonOriginId: E.CANTON_ORIGIN_ID, fillerId: E.STAND_FILLER_ID,
  });
  const shard = built.orderHash.slice(2, 3);
  const [holdings, intentBookCid] = await Promise.all([mintGive(owner, GIVE), bookOf('IntentBook', shard)]);
  // settle needs the operator's FillBook of the shard: open it now, not in the middle of the payout.
  await bookOf('FillBook', shard);
  const fields = {
    owner, requestId, orderHash: ledgerHex(built.orderHash), amount: GIVE,
    destination: { tag: 'Evm', value: { chainId: '11155111', token: ledgerHex(E.STAND_ROUTE_OUTPUT_TOKEN), recipient: ledgerHex(recipient) } },
    minReceived: { units: minUnits.toString(), decimals: String(decimals) },
    feeRate, fillDeadline: iso(deadlines.fillDeadline), refundAfter: iso(deadlines.refundAfter), orderCreatedAt: iso(nowS - 5),
    filler: E.STAND_FILLER_CANTON_PARTY, fillerId: E.STAND_FILLER_ID,
    bookGuardian: E.INTENT_BOOK_GUARDIAN_PARTY, attestorGovernor: E.INTENT_ATTESTOR_GOVERNOR_PARTY, attestorSetId: '1',
    attestorSetCommitment: ledgerHex(E.INTENT_ATTESTOR_SET_COMMITMENT),
    inputHoldingCids: holdings, allocExtraArgs: { context: { values: await cnrxPauseContext() }, meta: { values: {} } },
    fillerEntryCid: E.STAND_FILLER_REGISTRY_ENTRY_CID, intentBookCid, attestorRegistryCid: E.INTENT_ATTESTOR_REGISTRY_CID,
    factoryPin: await cnrxFactoryPin(),
  };
  const events = await submit([owner], exercise(`${INTENT}:IntentFactory`, factory.contractId, 'IntentFactory_Open', fields), [E.INTENT_OPERATOR_PARTY_ID, E.CNRX_ADMIN_PARTY, E.INTENT_ATTESTOR_GOVERNOR_PARTY]);
  const intentCid = createdOf(events, ':SwapIntent');
  if (!intentCid) throw new Error('IntentFactory_Open created no SwapIntent');
  return { orderHash: built.orderHash.toLowerCase() as Hex, order: built.order, intentCid, feeBps: BigInt(built.order.feeBps as string) };
}

/**
 * CAN-3408: the registrar rotates its settlement factory. The live CnrxAllocationRules is archived and an identical one
 * created in one transaction, so there is never a second live one, and registry-api, which answers with the
 * registrar's only live CnrxAllocationRules, names the new one from then on. An intent opened before keeps the old
 * one as the settlement factory its owner approved. The specs after this one read the factory and the operator's pin
 * at each call, so they follow the rotation; a pin trading cannot vouch for is never created here.
 */
async function rotateCnrxSettlementFactory(): Promise<{ retired: string; current: string }> {
  const admin = E.CNRX_ADMIN_PARTY;
  const ALLOCATION_RULES = `${CNRX}.Allocation:CnrxAllocationRules`;
  const [rules] = await active(admin, ALLOCATION_RULES, (a) => a.admin === admin);
  if (!rules) throw new Error('the stand has no CnrxAllocationRules of the registrar');
  const guardian = String(rules.createArgument.guardian);
  const rotation = [
    exercise(ALLOCATION_RULES, rules.contractId, 'Archive', {}),
    { CreateCommand: { templateId: ALLOCATION_RULES, createArguments: rules.createArgument } },
  ];
  const current = createdOf(await submit([admin, guardian], rotation), ':CnrxAllocationRules');
  if (!current) throw new Error('the rotation created no CnrxAllocationRules');
  return { retired: rules.contractId, current };
}

/** The party's free CNRX, in Numeric-10 units. */
async function freeCnrx(party: string): Promise<bigint> {
  const holdings = await active(party, `${CNRX}.Holding:CnrxHolding`);
  let total = 0n;
  for (const h of holdings) {
    const view = (h.createArgument.holding ?? h.createArgument) as { account?: { owner?: string }; owner?: string; amount: string; lock?: unknown };
    const owner = view.account?.owner ?? view.owner;
    if (owner === party && (view.lock === null || view.lock === undefined)) total += scaled(String(view.amount));
  }
  return total;
}

// -- The filler ---------------------------------------------------------------------------

const httpRpc = (url: string): EvmRpc => {
  let id = 0;
  return {
    label: 'stand-anvil',
    async request<T>({ method, params = [] }: { method: string; params?: readonly unknown[] }): Promise<T> {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      const body = (await response.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
      if (body.error) throw body.error;
      return body.result as T;
    },
  };
};

const globalWebSocket: WebSocketFactory = (url, h, protocols) => {
  const Ws = (globalThis as unknown as { WebSocket: new (url: string, protocols: string[]) => { onopen: () => void; onmessage: (e: { data: unknown }) => void; onclose: (e: { code: number; reason: string }) => void; onerror: (e: unknown) => void; send(t: string): void; close(c?: number, r?: string): void } }).WebSocket;
  const ws = new Ws(url, [...protocols]);
  ws.onopen = () => h.onOpen();
  ws.onmessage = (e) => typeof e.data === 'string' && h.onMessage(e.data);
  ws.onclose = (e) => h.onClose(e.code, e.reason);
  ws.onerror = (e) => h.onError(e);
  return { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) };
};

function partySigner(seedHex: string): CantonPartySigner {
  const seed = hexToBytes(seedHex.replace(/^0x/, ''));
  return { publicKey: `0x${bytesToHex(ed25519.getPublicKey(seed))}` as Hex, signHash: async (hash) => `0x${bytesToHex(ed25519.sign(hash, seed))}` as Hex };
}

function registries(): Record<string, CantonTransferFactory[]> {
  const parsed = JSON.parse(E.CANTON_TRANSFER_FACTORIES_JSON) as Record<string, CantonTransferFactory[]>;
  const problem = registriesProblem(parsed);
  if (problem) throw new Error(`CANTON_TRANSFER_FACTORIES_JSON${problem}`);
  return parsed;
}

/**
 * The filler's own one-time setup on the destination: the router may pull the output token from its
 * EVM key (V-E5 holds the allowance to amountOut).
 */
async function approveRouter(rpc: EvmRpc, key: Hex, token: string, router: string): Promise<void> {
  const signer = createTestFillSigner(key);
  const word = (v: string | bigint) => (typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '').toLowerCase()).padStart(64, '0');
  const allowance = BigInt(await rpc.request<string>({ method: 'eth_call', params: [{ to: token, data: `0xdd62ed3e${word(signer.address)}${word(router)}` }, 'latest'] }));
  if (allowance >= 2n ** 255n) return;
  const nonce = BigInt(await rpc.request<string>({ method: 'eth_getTransactionCount', params: [signer.address, 'pending'] }));
  const raw = await signer.signTransaction({
    chainId: BigInt(await rpc.request<string>({ method: 'eth_chainId' })), nonce, to: token as Hex,
    data: `0x095ea7b3${word(router)}${word(2n ** 256n - 1n)}` as Hex, value: 0n, gasLimit: 100_000n, maxFeePerGas: 50_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
  });
  const tx = await rpc.request<Hex>({ method: 'eth_sendRawTransaction', params: [raw] });
  for (let i = 0; i < 60; i++) {
    const receipt = await rpc.request<{ status: string } | null>({ method: 'eth_getTransactionReceipt', params: [tx] });
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error(`approve(router) reverted: ${tx}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`approve(router) not mined: ${tx}`);
}

const until = async <T>(what: string, read: () => Promise<T | undefined>, timeoutMs: number, why: () => string = () => ''): Promise<T> => {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`timed out: ${what}${last ? ` (last error: ${String(last)})` : ''}\n${why()}`);
};

live('Canton → EVM on the intent stand: V-C1…V-C7 (CAN-1863) and SwapIntent_SettleWithProof (CAN-2321)', () => {
  jest.setTimeout(20 * 60_000);
  const DST = 'eip155:11155111' as const;
  let QUOTED_OUT = 0n;
  // Built on first use: a skipped suite still runs this body, without the stand's keys.
  let party: CantonPartySigner | undefined;
  const signerOf = () => (party ??= partySigner(E.STAND_FILLER_CANTON_PARTY_KEY));
  const store = new InMemoryFillerStore();
  const events = createRecordingEventSink();
  const logger = createRecordingLogger();
  let filler: Filler;
  let withdrawable = { fillDeadline: 0, refundAfter: 0 };
  let expiring: Awaited<ReturnType<typeof openIntent>> | Error = new Error('not opened');
  /** Every `canton.submit` the filler sent, in order: the first one's answer is lost on the way back (TC-SDK-2321-INT-06). */
  const submits: Array<{ operationId: string; answered: boolean }> = [];
  const losingFirstSubmitAnswer: HttpFetch = async (url, request) => {
    const response = await fetch(url, { method: request.method, headers: { ...request.headers }, ...(request.body !== undefined ? { body: request.body } : {}) });
    if (new URL(url).pathname !== '/v1/filler/canton/submit') return response;
    const operationId = String((JSON.parse(request.body ?? '{}') as { operationId?: unknown }).operationId);
    const answered = submits.length > 0;
    submits.push({ operationId, answered });
    // The submit reached Cancore; the connection drops before its answer does.
    if (!answered) throw new TypeError('fetch failed: the connection to filler-gateway dropped');
    return response;
  };

  beforeAll(async () => {
    QUOTED_OUT = 10n ** BigInt(Math.max(0, Number(E.STAND_ROUTE_OUTPUT_DECIMALS) - 2));
    const policy = { router: E.INTENT_ROUTER_ADDRESS as Hex, openConfirmations: 1, maxHeadLagBlocks: 5, minTicketTtlSec: 60, requiredProofWindowSec: MIN_PROOF_WINDOW_S, sendGuardSec: 10, minGasWei: 10n ** 15n };
    filler = createFiller({
      gatewayUrl: E.FILLER_GATEWAY_WS_URL,
      fillerId: E.STAND_FILLER_ID,
      gatewaySigner: E.FILLER_GATEWAY_SIGNER as Hex,
      ticketSigners: E.TICKET_SIGNERS.split(',').map((s) => s.trim() as Hex),
      quoteSigner: createTestTypedDataSigner(E.STAND_FILLER_MESSAGE_KEY as Hex),
      fillSigners: { [DST]: createTestFillSigner(E.STAND_FILLER_EVM_KEY as Hex) },
      rpc: { [DST]: [httpRpc(E.EVM_RPC_URL)] },
      chains: { [DST]: policy },
      tickets: { deltaIssueMs: 3_000 },
      canton: {
        party: E.STAND_FILLER_CANTON_PARTY,
        partySigner: signerOf(),
        participantUid: E.CANTON_PARTICIPANT_UID,
        destination: { minTicketTtlSec: 60, requiredProofWindowSec: MIN_PROOF_WINDOW_S, sendGuardSec: 10 },
        registries: registries(),
      },
      store,
      events,
      logger,
      webSocket: globalWebSocket,
      fetch: losingFirstSubmitAnswer,
    });
    // The stand filler prices the Canton-source route only: 0.01 of the output token for any give, under
    // the "too good" ceiling of the reference price (FS-4), firm a minute past the quote's own life
    // (windowCloseAt + quoteTtlMs): a shorter validUntil is skipped as short-ttl.
    filler.onQuoteRequest(async (request) =>
      request.route.src === 'canton:devnet' && request.route.dst === DST
        ? { amountOut: QUOTED_OUT, validUntil: BigInt(Math.ceil((request.windowCloseAt + request.quoteTtlMs) / 1000) + 60) }
        : null,
    );
    filler.onReconfirm(async () => true);
    filler.onTicketOffer(async () => 'accept');
    await approveRouter(httpRpc(E.EVM_RPC_URL), E.STAND_FILLER_EVM_KEY as Hex, E.STAND_ROUTE_OUTPUT_TOKEN, E.INTENT_ROUTER_ADDRESS);
    await filler.start();
    // BUG-1685: refundAfter comes MIN_PROOF_WINDOW_S after a near fillDeadline; the specs below run while it nears.
    const nowS = Math.floor(Date.now() / 1000);
    withdrawable = { fillDeadline: nowS + 120, refundAfter: nowS + 120 + MIN_PROOF_WINDOW_S };
    expiring = await openIntent(withdrawable).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  });

  afterAll(async () => {
    await filler?.stop();
  });

  /** What the SDK filler did, for a red run: its stages and declines, and its warnings. */
  const diagnostics = () =>
    [
      ...events.events.filter((e) => e.type === 'stage' || e.type === 'declined').map((e) => JSON.stringify(e, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))),
      ...logger.entries.filter((l) => l.level !== 'debug').slice(-40).map((l) => `${l.level} ${l.message} ${JSON.stringify(l.fields ?? {})}`),
    ].join('\n');

  const checked = (orderHash: string) =>
    events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === 'ticket.checked' && String(e.orderHash).toLowerCase() === orderHash);

  /** The filler's Canton reads over its own REST login; `over` swaps the registries it pins or the fetch it reads through. */
  const opsOf = (over: { registries?: Record<string, CantonTransferFactory[]>; fetch?: HttpFetch } = {}): CantonOperations =>
    createCantonOperations({
      gatewayUrl: E.FILLER_GATEWAY_WS_URL, fillerId: E.STAND_FILLER_ID, gatewaySigner: E.FILLER_GATEWAY_SIGNER as Hex,
      messageSigner: createTestTypedDataSigner(E.STAND_FILLER_MESSAGE_KEY as Hex), partySigner: signerOf(), participantUid: E.CANTON_PARTICIPANT_UID,
      registries: over.registries ?? registries(), ...(over.fetch ? { fetch: over.fetch } : {}),
    });

  /** V-C1…V-C7 of `opened` as the ticket of the stand filler, read through `reader`: the refusal, if any, and the checks passed. */
  const runChecks = async (opened: Awaited<ReturnType<typeof openIntent>>, reader: CantonOperations = opsOf()) => {
    const passed: string[] = [];
    const ticket = { orderHash: opened.orderHash, repayTo: repayToFromParty(E.STAND_FILLER_CANTON_PARTY) };
    const result = await checkCantonSource(
      { order: opened.order as never, ticket: ticket as never, party: E.STAND_FILLER_CANTON_PARTY, fillerId: E.STAND_FILLER_ID, requiredProofWindowSec: MIN_PROOF_WINDOW_S, reader },
      (c) => void passed.push(c),
    ).catch((e: unknown) => e);
    return { result, passed };
  };

  test('TC-SDK-1863-INT-01 TC-SDK-1863-INT-02: the reads V-C1…V-C7 take are the stand participant’s, and refuse what is not committed to this filler', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S + 60 });
    const ops = createCantonOperations({
      gatewayUrl: E.FILLER_GATEWAY_WS_URL, fillerId: E.STAND_FILLER_ID, gatewaySigner: E.FILLER_GATEWAY_SIGNER as Hex,
      messageSigner: createTestTypedDataSigner(E.STAND_FILLER_MESSAGE_KEY as Hex), partySigner: signerOf(), participantUid: E.CANTON_PARTICIPANT_UID, registries: registries(),
    });
    const ticket = { orderHash: opened.orderHash, repayTo: repayToFromParty(E.STAND_FILLER_CANTON_PARTY) };
    const passed: string[] = [];
    const run = (order: typeof opened.order, orderHash = opened.orderHash) =>
      checkCantonSource(
        { order: order as never, ticket: { ...ticket, orderHash } as never, party: E.STAND_FILLER_CANTON_PARTY, fillerId: E.STAND_FILLER_ID, requiredProofWindowSec: MIN_PROOF_WINDOW_S, reader: ops },
        (check) => void passed.push(check),
      );
    // The live intent, as the participant holds it, passes every check.
    await run(opened.order);
    expect(passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
    // An offer that differs from the committed terms by one base unit: V-C2.
    await expect(run({ ...opened.order, minReceived: String(BigInt(opened.order.minReceived as string) + 1n) })).rejects.toMatchObject({ check: 'V-C2', reason: 'ESCROW_MISMATCH' });
    // No intent on the ledger names this filler for that hash: V-C1, through filler-gateway's 404.
    const missing = `0x${'0'.repeat(63)}1` as Hex;
    const refusal = await run(opened.order, missing).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(TicketRefusal);
    expect(refusal).toMatchObject({ check: 'V-C1', reason: 'ESCROW_NOT_OPEN' });
  });

  test('TC-SDK-3408-STAND-01: an intent whose settlement factory the registry no longer holds is refused at V-C7, one on the live factory passes', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const deadlines = { fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S + 60 };
    const rotated = await openIntent(deadlines);
    const { retired } = await rotateCnrxSettlementFactory();
    const live = await openIntent(deadlines);
    const ok = await runChecks(live);
    expect(ok.result).toBeUndefined();
    expect(ok.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);

    const refused = await runChecks(rotated);
    expect(refused.result).toBeInstanceOf(TicketRefusal);
    expect(refused.result).toMatchObject({ check: 'V-C7', reason: 'OTHER', alert: true, detail: expect.stringContaining(`settlement factory ${retired} is no longer the registry’s`) });
    expect(refused.passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6']);
  });

  test('TC-SDK-1863-INT-03: V-C3 on a live intent — the order rebuilt from the fields Cancore reads off the ledger hashes to its orderHash, as the stand router computes it', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S + 60 });
    const read = await opsOf().intent(opened.orderHash);
    const rebuilt = intentOrder(read, String(opened.order.originChainId));
    expect(rebuilt.orderHash.toLowerCase()).toBe(opened.orderHash);
    const call = encodeFunctionCall(entryOf(CANCORE_ROUTER_ABI as unknown as readonly AbiEntry[], 'function', 'sourceOrderHash'), [rebuilt.order]);
    const onChain = await httpRpc(E.EVM_RPC_URL).request<string>({ method: 'eth_call', params: [{ to: E.INTENT_ROUTER_ADDRESS, data: call }, 'latest'] });
    expect(onChain.toLowerCase()).toBe(opened.orderHash);
  });

  test('TC-SDK-1863-INT-04: the instrument’s registry is not pinned as paying any party — V-C5 declines payout-not-ready', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S + 60 });
    const pinned = registries();
    const noReceipt = Object.fromEntries(Object.entries(pinned).map(([admin, list]) => [admin, list.map((r) => ({ ...r, openReceipt: false }))]));
    const { result, passed } = await runChecks(opened, opsOf({ registries: noReceipt }));
    expect(result).toBeInstanceOf(TicketRefusal);
    expect(result).toMatchObject({ check: 'V-C5', reason: 'OTHER', detail: expect.stringContaining('payout-not-ready') });
    expect(passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4']);
  });

  test('TC-SDK-1863-INT-05: Cancore cannot read the intent (the participant is down) — V-C1 declines rather than pass unverified (N-12)', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S + 60 });
    // filler-gateway's answer while the participant is down; every other route is the stand's own.
    const participantDown: HttpFetch = async (url, request) =>
      new URL(url).pathname.startsWith('/v1/filler/canton/intents/')
        ? { status: 503, headers: { get: () => null }, text: async () => JSON.stringify({ type: 'error', code: 'CANTON_UNAVAILABLE', message: 'the participant is not reachable' }) }
        : fetch(url, { method: request.method, headers: { ...request.headers }, ...(request.body !== undefined ? { body: request.body } : {}) });
    const { result, passed } = await runChecks(opened, opsOf({ fetch: participantDown }));
    expect(result).toBeInstanceOf(TicketRefusal);
    expect(result).toMatchObject({ check: 'V-C1', reason: 'ESCROW_NOT_OPEN', detail: expect.stringContaining('unverifiable') });
    expect(passed).toEqual([]);
  });

  test('TC-SDK-1863-INT-06: refundAfter − fillDeadline exactly the filler’s proof window — V-C6 passes', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S });
    const { result, passed } = await runChecks(opened);
    expect(result).toBeUndefined();
    expect(passed).toEqual(['V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7']);
  });

  // Past refundAfter by more than the participant's clock skew: SwapIntent_Withdraw asserts ledger time > refundAfter.
  const WITHDRAW_SKEW_MS = 20_000;
  test(
    "TC-SDK-1685-STAND-01 (BUG-1685) TC-SDK-1898-STAND-01 (BUG-1898): the participant's own prepared SwapIntent_Withdraw of the owner passes @cancore/wallet's intent.refund policy with its 32-byte node seeds; the same bytes for another owner, or with any seed changed in length, are refused",
    async () => {
      const opened = expiring;
      if (opened instanceof Error) throw opened;
      const wait = withdrawable.refundAfter * 1000 + WITHDRAW_SKEW_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const withdraw = exercise(`${INTENT}:SwapIntent`, opened.intentCid, 'SwapIntent_Withdraw', { extraArgs: { context: { values: {} }, meta: { values: {} } } });
      const readAs = [E.INTENT_OPERATOR_PARTY_ID, E.CNRX_ADMIN_PARTY];
      const { connectedSynchronizers } = await api<{ connectedSynchronizers: { synchronizerId: string }[] }>(
        `/v2/state/connected-synchronizers?party=${encodeURIComponent(E.STAND_OWNER_PARTY)}`,
      );
      const [synchronizer] = connectedSynchronizers;
      if (!synchronizer) throw new Error(`the stand owner ${E.STAND_OWNER_PARTY} is connected to no synchronizer`);
      const prepared = await api<{ preparedTransaction: string; preparedTransactionHash: string }>('/v2/interactive-submission/prepare', {
        commandId: `bug-1685-${randomUUID()}`, actAs: [E.STAND_OWNER_PARTY], readAs, commands: [withdraw], packageIdSelectionPreference: [],
        synchronizerId: synchronizer.synchronizerId,
      });
      try {
        // The stand owner is a participant-hosted party with no external key, so the check runs on the bytes signLegs would sign.
        const refundPolicy: IntentSigningPolicy = {
          owner: E.STAND_OWNER_PARTY, admin: E.CNRX_ADMIN_PARTY, roots: ['withdraw'], registries: registryPackagesOf(registries()),
        };
        const verify = (policy: IntentSigningPolicy) => verifyPreparedTransaction(prepared.preparedTransaction, prepared.preparedTransactionHash, policy);
        expect(verify(refundPolicy)).toBe('withdraw');
        expect(() => verify({ ...refundPolicy, owner: E.INTENT_OPERATOR_PARTY_ID })).toThrow(IntentTransactionRefusedError);
        expect(() => verify({ ...refundPolicy, admin: E.INTENT_OPERATOR_PARTY_ID })).toThrow(/is not the registry's of/);
        // BUG-1898: the participant seeds every create and exercise with exactly 32 bytes, which the hash now demands.
        const decoded = decodePreparedTransaction(prepared.preparedTransaction);
        const seeds = decoded.transaction!.nodeSeeds;
        expect(seeds.length).toBeGreaterThan(1);
        expect(seeds.map((s) => s.seed.length)).toEqual(seeds.map(() => 32));
        const reseeded = (edit: (seed: DamlTransaction_NodeSeed) => Uint8Array) => {
          const copy = PreparedTransaction.clone(decoded);
          copy.transaction!.nodeSeeds = copy.transaction!.nodeSeeds.map((s, i) => (i === 0 ? { ...s, seed: edit(s) } : s));
          return Buffer.from(PreparedTransaction.toBinary(copy)).toString('base64');
        };
        for (const [edit, length] of [[(s: DamlTransaction_NodeSeed) => concat(s.seed, Uint8Array.of(0)), 33], [(s: DamlTransaction_NodeSeed) => s.seed.slice(1), 31], [() => new Uint8Array(0), 0]] as const) {
          expect(() => verifyPreparedTransaction(reseeded(edit), prepared.preparedTransactionHash, refundPolicy)).toThrow(`has a ${length}-byte seed, not 32`);
        }
      } finally {
        // The owner takes the give back, so the stand owner's CNRX does not stay locked in the allocation.
        await submit([E.STAND_OWNER_PARTY], withdraw, readAs);
      }
      expect(await active(E.INTENT_OPERATOR_PARTY_ID, `${INTENT}:SwapIntent`, (a) => hexOf(a.orderHash) === opened.orderHash)).toHaveLength(0);
    },
    (MIN_PROOF_WINDOW_S + 15 * 60) * 1000,
  );

  test('TC-SDK-1863-INT-07 TC-SDK-2321-INT-01: ticketed, checked V-C1…V-C7, filled on anvil, paid by SwapIntent_SettleWithProof', async () => {
    const before = await freeCnrx(E.STAND_FILLER_CANTON_PARTY);
    const opened = await openAsUser(`0x${'b0'.repeat(20)}`);
    expect(opened.amountOut).toBe(QUOTED_OUT.toString());
    await until('IntentFactory_Open of intent.open created the SwapIntent', async () => {
      const intents = await active(E.INTENT_OPERATOR_PARTY_ID, `${INTENT}:SwapIntent`, (a) => hexOf(a.orderHash) === opened.orderHash);
      return intents.length > 0 ? true : undefined;
    }, 2 * 60_000);

    // The receipt only after every check passed, V-C1…V-C7 among them (T-22).
    await until('the ticket of the Canton-source intent is receipted', async () => {
      const state = (await store.withOrder(opened.orderHash, (tx) => tx.getTicket(0)))?.state;
      return state === 'receipted' || state === 'filled' ? true : undefined;
    }, 5 * 60_000, diagnostics);
    expect(checked(opened.orderHash).map((e) => [e.detail?.check, e.detail?.status])).toEqual(
      ['form', 'V-T4', 'V-T2', 'V-T3', 'V-C1', 'V-C2', 'V-C3', 'V-C4', 'V-C5', 'V-C6', 'V-C7', 'V-T1', 'V-E5'].map((c) => [c, 'passed']),
    );

    const fill = await until('the fill on anvil is confirmed', async () => {
      const f = await store.withOrder(opened.orderHash, (tx) => tx.getFill(0));
      return f?.state === 'confirmed' ? f : undefined;
    }, 5 * 60_000, diagnostics);
    expect(fill.chain).toBe(DST);

    const settlement = await until('SwapIntent_SettleWithProof is submitted', async () => {
      const s = await store.withOrder(opened.orderHash, (tx) => tx.getSettlement());
      return s?.state === 'confirmed' || s?.state === 'settled' ? s : undefined;
    }, 8 * 60_000, diagnostics);
    expect(settlement.chain).toMatch(/^canton:/);

    // On the ledger: the intent is consumed, the party holds the net of the give.
    expect(await active(E.INTENT_OPERATOR_PARTY_ID, `${INTENT}:SwapIntent`, (a) => hexOf(a.orderHash) === opened.orderHash)).toHaveLength(0);
    const { payout } = cantonInclusiveFeeSplit(BigInt(opened.inputAmount), BigInt(opened.feeBps));
    expect((await freeCnrx(E.STAND_FILLER_CANTON_PARTY)) - before).toBe(payout);
    const registered: CantonParty = await filler.canton!.party();
    expect(registered.registry.state).toBe('ACTIVE');
  });

  test('TC-ATT-2146-04 (CAN-2146): every attestor signs the Canton-source fill of TC-SDK-2321-INT-01 with repayTo = keccak256 of the stand filler’s party, and the committed SwapIntent_SettleWithProof carries their bundle', async () => {
    const settledOrders = [...new Set(events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === 'settle.confirmed').map((e) => String(e.orderHash).toLowerCase() as Hex))];
    expect(settledOrders).toHaveLength(1);
    const orderHash = settledOrders[0]!;
    const settlement = await store.withOrder(orderHash, (tx) => tx.getSettlement());
    if (!settlement?.updateId) throw new Error(`the settlement of ${orderHash} has no update id\n${diagnostics()}`);

    const repayTo = repayToFromParty(E.STAND_FILLER_CANTON_PARTY).toLowerCase();
    const attestations = await attestationsOf(BigInt(E.CANTON_ORIGIN_ID).toString(), orderHash);
    expect(attestations.map(({ attestor, proof }) => ({ attestor, orderHash: proof.orderHash.toLowerCase(), repayTo: proof.repayTo.toLowerCase() }))).toEqual(
      attestations.map(({ attestor }) => ({ attestor, orderHash, repayTo })),
    );

    const settle = (await ledgerEffects(api, settlement.updateId, E.INTENT_OPERATOR_PARTY_ID)).find((e) => e.ExercisedEvent?.choice === 'SwapIntent_SettleWithProof')?.ExercisedEvent;
    if (!settle) throw new Error(`update ${settlement.updateId} holds no SwapIntent_SettleWithProof`);
    const { proof, bundle } = settle.choiceArgument as { proof: { orderHash: unknown; repayTo: unknown }; bundle: Array<{ pubKey: string; sig: string }> };
    expect([hexOf(proof.orderHash), hexOf(proof.repayTo)]).toEqual([orderHash, repayTo]);
    const sigEntry = (pubKey: string, sig: string) => `${pubKey.replace(/^0x/i, '').toLowerCase()}:${sig.replace(/^0x/i, '').toLowerCase()}`;
    const daemonEntries = attestations.map((a) => sigEntry(a.pubKey ?? '', a.signature));
    expect(bundle.length).toBeGreaterThan(0);
    expect(daemonEntries).toEqual(expect.arrayContaining(bundle.map((entry) => sigEntry(entry.pubKey, entry.sig))));
  });

  // CAN-2321: the payout of TC-SDK-2321-INT-01 went through a lost submit answer.
  test('TC-SDK-2321-INT-06: the answer of the settle submit is lost — the SDK submits again under the same operationId and the party is paid once', () => {
    const settle = submits.filter((x) => x.operationId === submits[0]?.operationId);
    expect(submits[0]).toMatchObject({ answered: false });
    expect(settle.length).toBeGreaterThanOrEqual(2);
    expect(settle.at(-1)).toMatchObject({ answered: true });
    expect(new Set(submits.map((x) => x.operationId)).size).toBe(1);
    // One payout: TC-SDK-2321-INT-01 held the party's CNRX to exactly the net of the give, and the intent is consumed.
  });
  /** The intent of TC-SDK-2321-INT-01, paid by the stand filler's SwapIntent_SettleWithProof. */
  const paidOrder = () => [...new Set(events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === 'settle.confirmed').map((e) => String(e.orderHash).toLowerCase() as Hex))][0];
  const refundedAlerts = (orderHash: Hex) =>
    events.events.filter((e): e is StageEvent => e.type === 'stage' && e.stage === 'settle.alert' && e.detail?.kind === 'refunded' && String(e.orderHash).toLowerCase() === orderHash);

  test('TC-SDK-3131-STAND-01: the intent paid in TC-SDK-2321-INT-01 reads as settled through filler-gateway (410 INTENT_SETTLED naming SwapIntent_SettleWithProof), never as a refund', async () => {
    const orderHash = paidOrder();
    if (!orderHash) throw new Error(`TC-SDK-2321-INT-01 paid no intent\n${diagnostics()}`);
    const gone = await until('filler-gateway explains the settled intent', async () => {
      const error = await opsOf().intent(orderHash).then(() => undefined, (e: unknown) => e);
      return error instanceof GatewayError && error.code !== 'CANTON_UNAVAILABLE' ? error : undefined;
    }, 3 * 60_000);
    expect({ code: gone.code, message: gone.message }).toEqual({ code: 'INTENT_SETTLED', message: expect.stringMatching(/^filler-gateway INTENT_SETTLED: closed by SwapIntent_SettleWithProof in update /) });
    expect(cantonClosure(gone)).toMatchObject({ closure: 'settled' });
    expect(refundedAlerts(orderHash)).toEqual([]);
  });

  test('TC-SDK-3131-STAND-02: the operator cancels an intent the filler delivered for — the sweep reads 410 INTENT_REFUNDED, closes the settlement refunded with one alert naming SwapIntent_Cancel, submits nothing', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const opened = await openIntent({ fillDeadline: nowS + 600, refundAfter: nowS + 600 + MIN_PROOF_WINDOW_S });
    await until('trading indexed the opened intent', () => opsOf().intent(opened.orderHash), 3 * 60_000);
    // The filler's own record of its delivery for the intent: the sweep picks the order up from it, as after a fill.
    const ticket = { orderHash: opened.orderHash, fillerId: fillerIdHash(E.STAND_FILLER_ID), deliveryKey: `0x${'dd'.repeat(20)}`, repayTo: repayToFromParty(E.STAND_FILLER_CANTON_PARTY), attempt: 0, validFrom: String(nowS - 60), validUntil: String(nowS + 60) };
    await store.withOrder(opened.orderHash, async (tx) => {
      await tx.putTicket({
        orderHash: opened.orderHash, attempt: 0, state: 'filled', updatedAtMs: Date.now(),
        offer: { type: 'ticket.offer', orderHash: opened.orderHash, attempt: 0, order: opened.order as OrderJson, amountOut: '1', validFrom: ticket.validFrom, validUntil: ticket.validUntil } as never,
        issued: { type: 'ticket.issued', form: 'evm', orderHash: opened.orderHash, attempt: 0, ticket, ticketSig: '0x' } as never,
      });
      await tx.putFill({ orderHash: opened.orderHash, attempt: 0, chain: DST, txRef: `0x${'cc'.repeat(32)}`, amount: '1', received: '1', state: 'confirmed', updatedAtMs: Date.now() });
    });
    const submitted = submits.length;

    await submit([E.INTENT_OPERATOR_PARTY_ID], exercise(`${INTENT}:SwapIntent`, opened.intentCid, 'SwapIntent_Cancel', { extraArgs: { context: { values: {} }, meta: { values: {} } } }), [E.STAND_OWNER_PARTY, E.CNRX_ADMIN_PARTY]);

    const closed = await until('the sweep closes the settlement as refunded', async () => {
      const s = await store.withOrder(opened.orderHash, (tx) => tx.getSettlement());
      return s?.state === 'failed' ? s : undefined;
    }, 5 * 60_000, diagnostics);
    expect(closed.reason).toMatch(/^refunded: filler-gateway INTENT_REFUNDED: closed by SwapIntent_Cancel in update /);
    expect(refundedAlerts(opened.orderHash).map((e) => e.detail?.detail)).toEqual([expect.stringContaining('SwapIntent_Cancel')]);
    expect(submits.length).toBe(submitted);
    await expect(filler.selfSettle(opened.orderHash)).rejects.toMatchObject({ reason: 'refunded' });
    expect(refundedAlerts(opened.orderHash)).toHaveLength(1);
  });
});
