/**
 * The transfer factories a filler party's holdings may move through
 * (`holdings.transfer`, sdk#105 review): a closed list keyed by the
 * instrument admin, each entry pinned to the package id and template of the
 * factory, with the templates of the holdings and pending transfers it
 * creates. The backend chooses the factory contract; the node accepts it only
 * when its template is one of these. An admin with no entry, or a factory of
 * another package or template, is refused: no transfer goes through a factory
 * the node has not pinned.
 *
 * Seeded from the registry packages actually delivered, read from the
 * published DARs, never from a ledger: cnrx-registry 0.2.3 is
 * `canton-contracts` `deploy-contracts/dars/cnrx-registry-0.2.3.dar`
 * (commit 8120c32, CAN-2570), the only version dev vets (0.2.0–0.2.2 are
 * un-vetted). CC's entry is the `splice-amulet` DevNet runs (CAN-2931).
 */

/** A pinned transfer factory and what it creates. Templates are `<module>:<entity>` within `packageId`. */
export interface CantonTransferFactory {
  /** Package id of the registry package the factory, its holdings and its pending transfers come from. */
  packageId: string;
  /** The factory template the root `TransferFactory_Transfer` is exercised on. */
  factory: string;
  /** The holding template; its create argument holds the token standard's `HoldingView` under `holdingView`. */
  holding: string;
  holdingView: string;
  /**
   * How the holding reads (CAN-2931): `view` (default) — the token standard's `HoldingView` under `holdingView`;
   * `amulet` — Splice's `Amulet`: `dso`, `owner`, `initialAmount` of the record under `holdingView` (`amount`),
   * instrument `{dso, "Amulet"}`, never locked (a locked one is another template, `LockedAmulet`);
   * `utility` — DA Utilities' `Holding`, no view: `owner`, `instrument` `{source, id}` (`source` the admin),
   * `amount`, `lock` (optional).
   */
  holdingForm?: 'view' | 'amulet' | 'utility';
  /** The package of `holding` when it is not `packageId` (DA Utilities: `utility-registry-holding-v0`). */
  holdingPackageId?: string;
  /**
   * Earlier packages of `holding` this version spends after a Smart Contract Upgrade: a stated input keeps the
   * package it was created under (cnrx-registry 0.2.7 spends the holdings of 0.2.6, the same template).
   */
  upgradedHoldingPackageIds?: readonly string[];
  /**
   * A template of `packageId` the transfer is exercised on besides `factory`: DA Utilities answers a transfer to a
   * receiver with its preapproval by naming that `TransferPreapproval` as the factory, and only that path credits
   * the receiver at once — the `AllocationFactory` path always leaves an offer.
   */
  directFactory?: string;
  /**
   * Records the transfer creates with the sender as an observer, never as a signatory — `<packageId>:<module>:<entity>`,
   * of any package: DA Utilities keeps an `ExecutedTransfer` in `utility-registry-v0` for each transfer.
   */
  transferRecords?: readonly string[];
  /** The pending transfer created when the receiver has no preapproval; its argument holds the transfer under `transfer`. */
  offer: string;
  /**
   * Choices besides archiving a stated input that the factory may exercise on
   * a contract the sender is a stakeholder of, as `<module>:<entity>.<choice>`.
   * The transfer check takes one only non-consuming and on a template of `packageId` or `holding` (CAN-2931).
   */
  serviceChoices: readonly string[];
  /**
   * Consuming choices of `holding` that spend a stated input as its archive does, as `<module>:<entity>.<choice>`:
   * cnrx-registry 0.2.6 spends the first input of a transfer through `CnrxHolding_Move`, the one body with the
   * guardian's authority, and archives the others.
   */
  spendChoices?: readonly string[];
  /** The V2 allocation template the registry's allocation factory creates, when the registry has one (V-C4). */
  allocation?: string;
  /** The package of `allocation` when it is not `packageId` (DA Utilities: `utility-registry-v0`, CAN-3587). */
  allocationPackageId?: string;
  /**
   * The registry's receipt-only allocation needs nothing from its receiver — no
   * holding, no preapproval, no other contract of the receiver's — so any party
   * can be paid through it (fillers.md T-9, V-C5). Set only from the registry's
   * own code; a registry without it is not paid out to on a Canton source.
   */
  openReceipt?: boolean;
  /**
   * The registry's transfer preapproval template, signed by its receiver: what
   * `preapproval.create` may create for the party (CAN-2904). A registry
   * without it gets no preapproval from the node.
   */
  preapproval?: string;
  /**
   * How the preapproval reads (CAN-2931): `cnrx` (default) — fields `admin`,
   * `receiver`, `instrumentAllowances` (ids), `requestedAt`, `executeBefore`;
   * `utility` (DA Utilities) — `operator`, `receiver`, `instrumentAdmin`,
   * `instrumentAllowances` (`{id}`), no validity window;
   * `splice` (CC) — the party signs only a `TransferPreapprovalProposal`
   * (`receiver`, `provider`, `expectedDso`); its provider accepts it into the
   * `TransferPreapproval` and pays for it, so the node never signs the
   * preapproval itself.
   */
  preapprovalForm?: 'cnrx' | 'utility' | 'splice';
  /** The package of `preapproval` when it is not `packageId` (Splice: `splice-wallet`, not `splice-amulet`). */
  preapprovalPackageId?: string;
  /**
   * Further `splice-wallet` packages whose `preapproval` the node accepts as well: every Splice upgrade moves the
   * participant's preferred package, so a stand on a newer Splice prepares the proposal under a newer id.
   */
  acceptedPreapprovalPackageIds?: string[];
  /**
   * The provider a `splice` proposal must name, pinned per environment: it signs and pays for the preapproval,
   * and only a provider that accepts proposals makes one. Required with `preapprovalForm: 'splice'`.
   */
  preapprovalProvider?: string;
  /**
   * The DA Utilities operator the `utility` preapproval must name, pinned per environment: DA's registry sees
   * only a preapproval of its own operator, so one of any other leaves incoming transfers pending (CAN-2931).
   * Required with `preapprovalForm: 'utility'`.
   */
  preapprovalOperator?: string;
  /**
   * CNRX (cnrx-registry 0.2.6+) only, CAN-3132: G, the guardian of the registrar's `CnrxSupply`, pinned per
   * environment. G co-signs the registry's `CnrxRules` / `CnrxAllocationRules` and every holding they account, which
   * names it in its view meta `cnrx/guardian`. A factory anchored on another guardian G' — same package, signed by the
   * admin — and the G' holdings it makes are not this registry's CNRX. One G per admin: the first entry's that names one.
   * Required for an entry whose holding is `Cnrx.Holding:CnrxHolding` ({@link isCnrxRegistry}): `registriesProblem`
   * refuses a CNRX pin without it, so a stand pin can never switch the check off.
   */
  guardian?: string;
}

/** CAN-3132: a cnrx-registry entry, told by the holding template it names; its factories are anchored on a guardian. */
export const isCnrxRegistry = (f: Pick<CantonTransferFactory, 'holding'>): boolean => f.holding === 'Cnrx.Holding:CnrxHolding';

/** The holding template of a registry, `<package>:<module>:<entity>`: DA Utilities keeps `Holding` in a package of its own (`holdingPackageId`). */
export const holdingTemplateOf = (f: CantonTransferFactory): string => `${f.holdingPackageId ?? f.packageId}:${f.holding}`;

/** The V2 allocation template of a registry, `<package>:<module>:<entity>`, or undefined when it has none (V-C4). */
export const allocationTemplateOf = (f: CantonTransferFactory): string | undefined =>
  f.allocation === undefined ? undefined : `${f.allocationPackageId ?? f.packageId}:${f.allocation}`;

/** Every template a holding of the registry can carry: the one it creates and those of `upgradedHoldingPackageIds` it still spends. */
export const holdingTemplatesOf = (f: CantonTransferFactory): string[] => [holdingTemplateOf(f), ...(f.upgradedHoldingPackageIds ?? []).map((p) => `${p}:${f.holding}`)];

const CNRX_REGISTRY_0_2_3: CantonTransferFactory = {
  packageId: 'd495b7d2e9376e42bb58845c47e165492bba917216352636b6c357c76d3bb736',
  factory: 'Cnrx.Rules:CnrxRules',
  holding: 'Cnrx.Holding:CnrxHolding',
  holdingView: 'holding',
  offer: 'Cnrx.Transfer:CnrxTransferOffer',
  // The CNRX transfer body exercises nothing on the sender's contracts but the archive of its inputs.
  serviceChoices: [],
  // Committed V2 allocations from 0.2.1 on (CAN-2415).
  allocation: 'Cnrx.Allocation:CnrxAllocationV2',
  // Cnrx.Allocation cnrx_allocateImplV2: a receipt-only allocation (no debit) takes no input holdings and
  // checks only that its actor owns the authorizer account — nothing of the receiver must exist beforehand.
  openReceipt: true,
  // Cnrx.Transfer: signatory receiver, observer admin; transfers to the receiver complete at once.
  preapproval: 'Cnrx.Transfer:CnrxTransferPreapproval',
};

/**
 * cnrx-registry 0.2.6 (cancore-token-canton `dist/cnrx-registry-0.2.6.dar`, CHANGELOG 0.2.6), the version dev vets for the
 * CNRX admin since the CertiK CNA-01 fix: the templates and fields of 0.2.3 stay, a guardian co-signs every holding
 * and factory, and a direct transfer spends its first input through `CnrxHolding_Move` (`Cnrx.Holding`
 * `moveCheckedInputs`), archiving the rest.
 */
const CNRX_REGISTRY_0_2_6: CantonTransferFactory = {
  ...CNRX_REGISTRY_0_2_3,
  packageId: '643a728658256e42fe69f8bb5202a4466da5d8564e628af5d5534d8b416c9dc8',
  spendChoices: ['Cnrx.Holding:CnrxHolding.CnrxHolding_Move'],
};

/**
 * cnrx-registry 0.2.7 (cancore-token-canton `dist/cnrx-registry-0.2.7.dar`, CHANGELOG 0.2.7): the CertiK CNA-03 fix,
 * a body-only upgrade of 0.2.6 (`CnrxSupply_Mint` names one owner besides the admin). Its transfers spend the
 * holdings created under 0.2.6.
 */
const CNRX_REGISTRY_0_2_7: CantonTransferFactory = {
  ...CNRX_REGISTRY_0_2_6,
  packageId: '0cc44c28f323b455c1875e85fd7a1ad7732ad2a34ed8dd1550cb79dead750bba',
  upgradedHoldingPackageIds: [CNRX_REGISTRY_0_2_6.packageId],
};

/**
 * DA Utilities `utility-registry-app-v0` 0.8.2 (meta `dars/utility/packages.json`; the version dev vets for a
 * receiver and DA's operator, backend utility-registry-package.resolver.ts). The factory, offer and preapproval
 * are as the stand spike decoded a CBTC `TransferFactory_Transfer` (sdk test da-utility-transfer, CAN-2931).
 * The holding lives in `utility-registry-holding-v0` 0.2.2 (meta `dars/utility/packages.json`).
 */
const DA_UTILITY_REGISTRY_APP_0_8_2: CantonTransferFactory = {
  packageId: '2293eb12e82ceaeb3ff7f8fe3346dece8578e1e9fd7d46624aeb7bb07fa31eda',
  factory: 'Utility.Registry.App.V0.Service.AllocationFactory:AllocationFactory',
  holding: 'Utility.Registry.Holding.V0.Holding:Holding',
  holdingView: 'holding',
  holdingForm: 'utility',
  holdingPackageId: '71fbaea211f07a65666892748498bd4a0d7462a9d75bbb215ba9fbdbba78efa7',
  directFactory: 'Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval',
  // utility-registry-v0 0.7.1 (meta `dars/utility/packages.json`); signatory DA's operator, observers the two parties.
  transferRecords: ['1f80e086e9ce218cf93fdeed80943793e902ac35c521733d7373a5ba58813150:Utility.Registry.V0.Holding.Transfer:ExecutedTransfer'],
  offer: 'Utility.Registry.App.V0.Model.Transfer:TransferOffer',
  serviceChoices: [],
  // Signatory the receiver, observer DA's operator; transfers to the receiver complete at once.
  preapproval: 'Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval',
  preapprovalForm: 'utility',
};

/**
 * DA Utilities `utility-registry-app-v0` 0.9.2, the version devnet vets for a receiver and DA's operator since
 * 2026-11-03 (ledger `preferred-packages` by package name, backend run 41889764925): its preapproval, transfer offer
 * and holding keep the 0.8.2 module paths and fields. The holding lives in `utility-registry-holding-v0` 0.3.2, the
 * executed-transfer record in `utility-registry-v0` 0.8.2 — the same answer names both.
 */
const DA_UTILITY_REGISTRY_APP_0_9_2: CantonTransferFactory = {
  ...DA_UTILITY_REGISTRY_APP_0_8_2,
  packageId: '1eddd268bdd50d6e262722bea799c9455da032b3f94489e589975151b274b8c0',
  holdingPackageId: '415a1ec96a9e2839453e9aa1c5c71b6511c008c79511cb6f873e0b7393fe3b92',
  transferRecords: ['8c654487d9f5fb195fbcdd7b44cd8e365b1ea39c15ae62ce6c7a48343f1210dd:Utility.Registry.V0.Holding.Transfer:ExecutedTransfer'],
  // CAN-3587: the committed CBTC allocations devnet holds (backend run 43920493880) are this template of utility-registry-v0
  // 0.8.2, the package of the executed-transfer record — neither the app package nor the holding package.
  allocation: 'Utility.Registry.V0.Holding.AllocationV2:AllocationV2',
  allocationPackageId: '8c654487d9f5fb195fbcdd7b44cd8e365b1ea39c15ae62ce6c7a48343f1210dd',
  // CAN-2931: from registry 0.14 on (holding-v0 0.3.x) `Holding` implements Splice's TransferEventsV2 `EventLog`, whose
  // `EventLog_HoldingsChange` is non-consuming with `controller admin` (splice TransferEventsV2.daml); a transfer logs
  // the change on the sender's holding it creates (filler-node-1 refusal of 2026-11-16).
  serviceChoices: ['Utility.Registry.Holding.V0.Holding:Holding.EventLog_HoldingsChange'],
  // CAN-3133 spike step 3 (backend run 41898009345): a ReceiverSide receipt allocation takes no input holdings and
  // settled to a payee with no TransferPreapproval; the holder-credentials entry comes from DA's registry context.
  openReceipt: true,
};

/**
 * DA Utilities `utility-registry-app-v0` 0.10.0, the version devnet prefers for a receiver and DA's operator on
 * 17.11.2026 (ledger `preferred-packages` by package name, backend run 44107640226): `utility-registry-holding-v0`
 * 0.4.0 and `utility-registry-v0` 0.9.0 in the same answer. Smart Contract Upgrades keep the module paths and fields of
 * 0.9.2; its allocations and executed-transfer records are of `utility-registry-v0` 0.9.0, and its transfers spend the
 * holdings of 0.3.2.
 */
const DA_UTILITY_REGISTRY_APP_0_10_0: CantonTransferFactory = {
  ...DA_UTILITY_REGISTRY_APP_0_9_2,
  packageId: '15cf1eaaf35b3736d95bc5c260d3da5507cbd1edc5680f2d55d98de04e34d545',
  holdingPackageId: '60392791d561705b24aba7313faff690e8f4e0f906c3e478d37f9e6f23abb04e',
  upgradedHoldingPackageIds: ['415a1ec96a9e2839453e9aa1c5c71b6511c008c79511cb6f873e0b7393fe3b92'],
  transferRecords: ['106145fd9ef9cb0545dcf0c04e983ed41f5fe5056dcc4c84b6cdf0d14a634408:Utility.Registry.V0.Holding.Transfer:ExecutedTransfer'],
  allocationPackageId: '106145fd9ef9cb0545dcf0c04e983ed41f5fe5056dcc4c84b6cdf0d14a634408',
};

/** devnet: DA's operator decoded from the devnet CBTC registrar's AllocationFactory (backend utility-preapproval.constants.ts). */
const DA_DEVNET_OPERATOR = 'auth0_007c65f857f1c3d599cb6df73775::1220d2d732d042c281cee80f483ab80f3cbaa4782860ed5f4dc228ab03dedd2ee8f9';
const DA_UTILITY_REGISTRY_APP_0_8_2_DEVNET: CantonTransferFactory = { ...DA_UTILITY_REGISTRY_APP_0_8_2, preapprovalOperator: DA_DEVNET_OPERATOR };
const DA_UTILITY_REGISTRY_APP_0_9_2_DEVNET: CantonTransferFactory = { ...DA_UTILITY_REGISTRY_APP_0_9_2, preapprovalOperator: DA_DEVNET_OPERATOR };
const DA_UTILITY_REGISTRY_APP_0_10_0_DEVNET: CantonTransferFactory = { ...DA_UTILITY_REGISTRY_APP_0_10_0, preapprovalOperator: DA_DEVNET_OPERATOR };

/**
 * Splice `splice-amulet` 0.1.24, the version of Splice 0.9.x that DevNet runs (canton-network/splice
 * `daml/dars.lock`; DevNet scan's `AmuletRules` and `OpenMiningRound` are of this package, 28.10.2026). The
 * factory contract was created at 0.1.9 and is exercised as 0.1.24 by upgrade. A direct transfer
 * (`TransferPreapproval_SendV2`, `ExternalPartyAmuletRules.daml`) archives the sender's input amulets and creates
 * the receiver's amulet, the sender's change, a `FeaturedAppActivityMarker` for the preapproval's provider and an
 * event-log entry of the DSO's — nothing else of the sender's. A transfer without the receiver's preapproval locks
 * the amount in a `LockedAmulet` of the sender, which the check refuses: CC is only ever sent direct.
 */
const SPLICE_AMULET_0_1_24: CantonTransferFactory = {
  packageId: '17b6f7c18efec9022dde39a19039783c68490a722e8a5088b22ee034678171a2',
  factory: 'Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules',
  holding: 'Splice.Amulet:Amulet',
  holdingView: 'amount',
  holdingForm: 'amulet',
  offer: 'Splice.AmuletTransferInstruction:AmuletTransferInstruction',
  serviceChoices: [],
  // CAN-3579: `AllocationFactory_Allocate` (V2) of `ExternalPartyAmuletRules` creates this template of the same package,
  // signed by the DSO and the authorizer (Splice 0.9.4 `Splice/AmuletAllocationV2.daml`).
  allocation: 'Splice.AmuletAllocationV2:AmuletAllocationV2',
  // A receipt allocation (receiver legs only) needs no funding: no input holding, no `LockedAmulet`, nothing of the
  // receiver's, and its settle creates the receiver's `Amulet` with no preapproval (`amulet_allocationFactoryV2_allocateImplCore`).
  openReceipt: true,
  // splice-wallet 0.1.25 (Splice 0.9.x): `TransferPreapprovalProposal`, signatory the receiver, observer the provider.
  preapproval: 'Splice.Wallet.TransferPreapproval:TransferPreapprovalProposal',
  preapprovalForm: 'splice',
  preapprovalPackageId: '916f16ea9413ba72d9ae660c9d0741f1078fc27b82b61e4b9db6a991dc47a848',
  // splice-wallet 0.1.26: testnet's Ledger API preferred package on 2026-12-01; same proposal template and fields.
  acceptedPreapprovalPackageIds: ['5838793a7f11fbc16159065094823fb662120184ede48922dff092958dae6857'],
};

/** devnet: the provider is the venue, which accepts the proposal and pays for it (backend venue-paid-preapproval.flow.ts). */
const SPLICE_AMULET_0_1_24_DEVNET: CantonTransferFactory = {
  ...SPLICE_AMULET_0_1_24,
  preapprovalProvider: 'cancore::12204f383aca6af056f6d83c9b5758fbc53c27a743e2f9d591e61bc657202172524b',
};

/**
 * Splice `splice-amulet` 0.1.25 (canton-network/splice `daml/dars.lock`), which DevNet's DSO vets next to 0.1.24 since
 * 17.11.2026: `AllocationFactory_Allocate` created the committed `AmuletAllocationV2` of order 0xc87fe441…b483 under it
 * (filler-node-dev V-C4 refusal, CAN-3579). A body-only upgrade of 0.1.24 with the same templates and fields; its
 * transfers spend the amulets created under 0.1.24.
 */
const SPLICE_AMULET_0_1_25: CantonTransferFactory = {
  ...SPLICE_AMULET_0_1_24,
  packageId: 'c5203dee918350373a993328e345872113bd5f8c8f0f51967014d813e583ae66',
  upgradedHoldingPackageIds: [SPLICE_AMULET_0_1_24.packageId],
};

const SPLICE_AMULET_0_1_25_DEVNET: CantonTransferFactory = { ...SPLICE_AMULET_0_1_25, preapprovalProvider: SPLICE_AMULET_0_1_24_DEVNET.preapprovalProvider };

/**
 * dev's CNRX guardian (CAN-3132): the guardian of the registrar's live `CnrxSupply`, as gitops publishes it
 * (`k8s/envs/dev/cnrx-deploy-values.yaml` `CNRX_GUARDIAN_PARTY_ID`).
 */
const DEV_CNRX_GUARDIAN = 'cancore-intent-guardian::12204f383aca6af056f6d83c9b5758fbc53c27a743e2f9d591e61bc657202172524b';

/** By instrument admin party. */
export const CANTON_TRANSFER_FACTORIES: Readonly<Record<string, readonly CantonTransferFactory[]>> = {
  // dev: the CNRX registrar (gitops k8s/envs/dev CNRX_REGISTRY_ADMIN_PARTY).
  // 0.2.6 and 0.2.3 stay until dev un-vets them: transactions run under them and allocations created under them may still be live.
  // G is the admin's, not a version's (CAN-3132), so the 0.2.3 entry names it too: under 0.2.6+ a factory G does not
  // co-sign moves nothing (Cnrx.Rules / Cnrx.Allocation: "the factory has no guardian") and a holding without the mark
  // is inert until migrated, so refusing both refuses nothing the ledger would still settle.
  'cancore::12204f383aca6af056f6d83c9b5758fbc53c27a743e2f9d591e61bc657202172524b': [CNRX_REGISTRY_0_2_7, CNRX_REGISTRY_0_2_6, CNRX_REGISTRY_0_2_3].map((f) => ({ ...f, guardian: DEV_CNRX_GUARDIAN })),
  // devnet: CBTC's registrar on DA Utilities dev (backend libs/common/src/config/cbtc.config.ts).
  // 0.8.2 stays: contracts created under it remain on the ledger after devnet moved to 0.9.2.
  // 0.9.2 stays next to 0.10.0 for the same reason: its holdings and committed allocations are still live.
  'cbtc-network::12202a83c6f4082217c175e29bc53da5f2703ba2675778ab99217a5a881a949203ff': [DA_UTILITY_REGISTRY_APP_0_10_0_DEVNET, DA_UTILITY_REGISTRY_APP_0_9_2_DEVNET, DA_UTILITY_REGISTRY_APP_0_8_2_DEVNET],
  // devnet: the DSO, CC's admin (DevNet scan `registry/metadata/v1/info`).
  // 0.1.24 stays: DevNet's AmuletRules and the amulets and allocations created before 0.1.25 remain under it.
  'DSO::1220be58c29e65de40bf273be1dc2b266d43a9a002ea5b18955aeef7aac881bb471a': [SPLICE_AMULET_0_1_25_DEVNET, SPLICE_AMULET_0_1_24_DEVNET],
};

const PACKAGE_ID = /^[0-9a-f]{64}$/;
const PARTY_ID = /^[^\s:]+::1220[0-9a-f]{64}$/;
const QUALIFIED = /^[A-Za-z0-9_.]+:[A-Za-z0-9_]+$/;
const FULL_TEMPLATE = /^[0-9a-f]{64}:[A-Za-z0-9_.]+:[A-Za-z0-9_]+$/;

/**
 * Why `registries` is not a usable registry pin — `field: problem` — or
 * undefined when it is one: each admin a party id, each entry a 64-hex package
 * id with `<module>:<entity>` templates. For a stand with its own registrar
 * (`CantonConfig.registries`); never taken from filler-gateway.
 */
export function registriesProblem(registries: unknown): string | undefined {
  if (typeof registries !== 'object' || registries === null || Array.isArray(registries)) return ': expected an object by instrument admin';
  for (const [admin, entries] of Object.entries(registries as Record<string, unknown>)) {
    if (!PARTY_ID.test(admin)) return `[${admin}]: not a party id`;
    if (!Array.isArray(entries) || entries.length === 0) return `[${admin}]: expected a non-empty list`;
    for (const [i, e] of entries.entries()) {
      const problem = entryProblem(e as Partial<CantonTransferFactory> | null, `[${admin}][${i}]`);
      if (problem) return problem;
    }
  }
  return undefined;
}

const isChoiceList = (v: unknown, optional: boolean): boolean => (optional && v === undefined) || (Array.isArray(v) && v.every((c) => typeof c === 'string'));
const optionalTemplate = (v: unknown): boolean => v === undefined || (typeof v === 'string' && QUALIFIED.test(v));
const optionalPackageId = (v: unknown): boolean => v === undefined || (typeof v === 'string' && PACKAGE_ID.test(v));

function entryProblem(f: Partial<CantonTransferFactory> | null, at: string): string | undefined {
  if (typeof f !== 'object' || f === null) return `${at}: expected an object`;
  if (typeof f.packageId !== 'string' || !PACKAGE_ID.test(f.packageId)) return `${at}.packageId: expected 64 lowercase hex`;
  for (const k of ['factory', 'holding', 'offer'] as const) if (typeof f[k] !== 'string' || !QUALIFIED.test(f[k] as string)) return `${at}.${k}: expected <module>:<entity>`;
  if (typeof f.holdingView !== 'string' || f.holdingView.length === 0) return `${at}.holdingView: expected a field name`;
  for (const k of ['serviceChoices', 'spendChoices'] as const) if (!isChoiceList(f[k], k === 'spendChoices')) return `${at}.${k}: expected a list of <module>:<entity>.<choice>`;
  for (const k of ['allocation', 'preapproval', 'directFactory'] as const) if (!optionalTemplate(f[k])) return `${at}.${k}: expected <module>:<entity>`;
  if (f.transferRecords !== undefined && (!Array.isArray(f.transferRecords) || !f.transferRecords.every((t) => typeof t === 'string' && FULL_TEMPLATE.test(t)))) return `${at}.transferRecords: expected a list of <packageId>:<module>:<entity>`;
  if (f.openReceipt !== undefined && typeof f.openReceipt !== 'boolean') return `${at}.openReceipt: expected a boolean`;
  if (f.holdingForm !== undefined && f.holdingForm !== 'view' && f.holdingForm !== 'amulet' && f.holdingForm !== 'utility') return `${at}.holdingForm: expected view, amulet or utility`;
  for (const k of ['holdingPackageId', 'allocationPackageId', 'preapprovalPackageId'] as const) if (!optionalPackageId(f[k])) return `${at}.${k}: expected 64 lowercase hex`;
  for (const k of ['upgradedHoldingPackageIds', 'acceptedPreapprovalPackageIds'] as const) {
    const ids = f[k];
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every((p) => typeof p === 'string' && PACKAGE_ID.test(p)))) return `${at}.${k}: expected a list of 64 lowercase hex`;
  }
  if (f.preapprovalForm !== undefined && f.preapprovalForm !== 'cnrx' && f.preapprovalForm !== 'utility' && f.preapprovalForm !== 'splice') return `${at}.preapprovalForm: expected cnrx, utility or splice`;
  if (f.preapprovalForm === 'utility' && (typeof f.preapprovalOperator !== 'string' || !PARTY_ID.test(f.preapprovalOperator))) return `${at}.preapprovalOperator: expected the DA operator's party id`;
  if (f.preapprovalForm === 'splice' && (typeof f.preapprovalProvider !== 'string' || !PARTY_ID.test(f.preapprovalProvider))) return `${at}.preapprovalProvider: expected the provider's party id`;
  if ((isCnrxRegistry(f as CantonTransferFactory) || f.guardian !== undefined) && (typeof f.guardian !== 'string' || !PARTY_ID.test(f.guardian))) {
    return `${at}.guardian: expected the CNRX guardian's party id (CAN-3132: required for a cnrx-registry entry)`;
  }
  return undefined;
}

/**
 * The allocation templates a Canton-source give may be committed in (V-C4),
 * by instrument admin, as `<package id>:<module>:<entity>`: the V2 allocation
 * of each pinned registry that has one.
 */
export const CANTON_ALLOCATION_TEMPLATES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(CANTON_TRANSFER_FACTORIES).map(([admin, factories]) => [admin, factories.flatMap((f) => allocationTemplateOf(f) ?? [])]),
);
