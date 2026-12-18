# Changelog — `@cancore/wallet`

## 0.4.20

### Fixed — a node id is a Canton NodeId, never a key of `Object.prototype` (BUG-1936)

- `transactionView` (and so `readPreparedTransaction` and the trader's transaction legs) throws on a node id that is
  not a decimal int32, as the V2 hash already did: a node `__proto__` replaced the prototype of `nodes` instead of being
  stored, so it escaped the duplicate check and `Object.keys`.
- `CantonTransaction.nodes` from `transactionView` has no prototype: `nodes.hasOwnProperty(...)` is not there, use
  `Object.hasOwn(nodes, id)`.
- `checkIntentTransaction` reads a child node only as an own property: a child named `toString` or `constructor` is
  refused as missing (`IntentTransactionRefusedError`), no longer a raw `TypeError`.

## 0.4.19

### Fixed — two disclosed contracts under one contract id are refused (BUG-1958)

- `transactionView` (and so `readPreparedTransaction`, `verifyPreparedTransaction` and the trader's transaction legs)
  throws when the metadata discloses two contracts under one contract id. Checks read a disclosed contract by its id,
  while a Canton participant keeps the last of two under one id, so they could judge a contract the ledger does not run.

## 0.4.18

### Security — a prepared transaction carries no field the V2 hash leaves out unchecked (BUG-1903)

- `decodePreparedTransaction` refuses a protobuf field the schema does not know: it was dropped, so it could ride
  along under an honest hash.
- `hashPreparedTransactionV2` refuses what hashing scheme V2 does not hash: `metadata.maxRecordTime`, a contract key on
  a create, an exercise, a fetch or an input contract, `byKey`, external call results, an LF version other than 2.1,
  a transaction with no roots and a node no root reaches. Digital Asset's `@canton-network/core-tx-hashing` 1.3
  refuses the same; a transaction a Canton participant prepares carries none of them.
- Also refused, as the library refuses them: a node id that is not a decimal int32, an empty rollback, a missing
  template id or submitter info, a time or date outside Daml's range, and a mediator group past int32 (`int32` no
  longer wraps such a value).
- Refused here though the library ignores it: a global key mapping. LF 2.1 has no contract keys and the V2 hash does
  not cover it, so a V2 transaction never needs one.
- More than 10 000 nodes, nodes nested deeper than 100 levels and a value nested deeper than 101 levels are refused
  (the library's default limits), and a long list or a long contract id no longer overflows the stack while it is
  encoded.
- `readPreparedTransaction` hashes before it builds the view, so these limits hold before the view walks the nodes.
- An input contract's `eventBlob` stays outside the hash, as in the library: the participant authenticates it against
  the contract id.

## 0.4.17

### Fixed — a given intent signing policy is never dropped (BUG-1905)

- `signLegs(signer, legs, { intentPolicy })` with no `operation` holds every leg to the policy as given. It used
  to drop the policy and sign each leg's bare hash.
- `signLegs` and `execute` with an `intentPolicy` and an operation that is not an intent one (not in
  `INTENT_OPERATIONS`, e.g. `intent.renew`) throw `UnexpectedLegError` before the prepare, `confirm` and any signature,
  instead of signing the bare hashes.
- Under a policy, a leg without its `preparedTransaction` throws `UnexpectedLegError`.
- The policy's own `roots` are kept: an intent operation whose root the policy leaves out is refused, where the
  operation's root used to replace them.

## 0.4.16

### Fixed — a PRF output from another realm keeps its bytes (BUG-1904)

- `toUint8Array` reads an `ArrayBuffer` or a view from another JS realm (iframe, jsdom, `vm`, a `navigator.credentials`
  supplied by another realm) by its internal slots. It used `instanceof ArrayBuffer`, which is false for such a buffer,
  and returned an empty array: `evalPrf` then gave 0 bytes and the passkey wallet's seed was wrapped under
  `HKDF("", salt)`, a key anyone holding the stored record can rebuild.
- `toUint8Array` throws a `TypeError` for anything that is neither an `ArrayBuffer` nor a view of one (a number, an
  array-like, a `SharedArrayBuffer` or a view of one), instead of building bytes out of it.
- `evalPrf` refuses a PRF output that is not 32 bytes, and `deriveWrappingKey` refuses one shorter than 32 bytes
  (`PRF_OUTPUT_BYTES`), so an empty or short answer from an authenticator fails loudly instead of keying the wallet.
- A passkey record created by 0.4.15 or earlier whose PRF output turned into 0 bytes was keyed with `HKDF("", salt)`
  and does not unlock any more (AES-GCM refuses it). That happened to a PRF output from another realm, an empty
  buffer, and an answer that is not a buffer at all (an array, a string). Its seed is not protected: open it once with
  the empty-IKM key (`crypto.subtle.importKey('raw', new Uint8Array(0), 'HKDF', …)` → `deriveKey` with the record's
  salt and `WRAP_INFO`), move the funds to a new wallet and delete the record. A record whose PRF output was a 32-byte
  buffer of the page's own realm, as a browser gives it to the Cancore web app, keeps its key.

## 0.4.15

### Security — a node seed of a prepared transaction is checked before it is hashed (BUG-1898)

- `hashPreparedTransactionV2` (and `verifyPreparedTransaction`, `readPreparedTransaction` over it) refuses a node seed
  that is not exactly 32 bytes. The V2 encoding puts the seed in raw, with no length before it: an oversized seed
  could carry the prefix of another transaction, so a harmless-looking transaction hashed to the hash of a malicious
  one and a wallet signed the malicious one.
- Also refused: two seeds for one node, a seed for a fetch, a rollback or an absent node, a create node without a
  seed, and two nodes under one node id. Transactions a Canton participant prepares meet every rule.
- A contract id with an upper-case hex digit is refused, in a node, a value or an input contract: `0A…` and `0a…`
  encoded to the same bytes, so two contracts a view tells apart shared one hash. Canton writes contract ids in lower
  case.

## 0.4.14

### Fixed — topology transactions of version 31 are read (CAN-3570, BUG-1886)

- `decodeTopology` / `verifyPartyTopology` accept the version-31 envelope that Canton 3.6+ participants emit for a new
  party, where `HostingParticipant` field 3 is the `HostingState` enum. Any other version is still refused.
- A version-31 transaction is read only as a `PartyToParticipant` mapping, and `verifyPartyTopology` refuses with
  `TopologyRefusal` a hosting whose state is set and is not `Active`: only an active participant confirms.

### Added — a registry accepts several splice-wallet preapproval packages (CAN-3869)

- `CantonTransferFactory.acceptedPreapprovalPackageIds`: further packages whose `preapproval` template the node accepts
  next to `preapprovalPackageId`, validated by `registriesProblem` as 64 lowercase hex. A Splice upgrade moves the
  participant's preferred `splice-wallet`, so the proposal is prepared under a newer id than the pin.
- The devnet Splice entries accept splice-wallet 0.1.26 (`5838793a…6857`), testnet's preferred package on 2026-12-01,
  next to 0.1.25.

## 0.4.13

### Added — the party-topology check, for the account's own onboarding (CAN-2414)

- `verifyPartyTopology` (`@cancore/wallet/canton/proto`) holds the topology a key is asked to sign to the party it
  expects. It recomputes the multihash from the topology transactions (purpose 11 per transaction, 55 over the set),
  then requires that the party is in the namespace of the signing key, that this key is the party's only signing key
  at threshold 1, and that the party is hosted on the expected participant alone, with Confirmation. Anything else
  throws `TopologyRefusal`, and the leg is never signed blind. Moved from `@cancore/trader`'s filler, which now calls
  it; tested on topology a real Canton 3.4.11 participant generated and accepted.
- `OperationLeg.topologyTransactions`: the base64 transactions a `topology` leg's multihash covers, as the backend
  sends them from backend#2822 on.

The versioned topology envelope rejects overlong and out-of-range length and version fields before decoding the transaction.

### Fixed — topology hashes are ordered by bytes (BUG-1629)

- `multiHashInput` sorts the hashes of a topology multihash by unsigned byte value, not by `localeCompare` on hex,
  so the multihash `verifyPartyTopology` recomputes no longer depends on the host's collation (sdk#310).

### Fixed — `fromBase64` trims padding in linear time

- At most two `=` of padding are accepted, trimmed without a regex: `/=+$/` took seconds on a long run of `=`, and the
  topology check decodes what the server sends. If padding is present, it must complete a four-character group.

## 0.4.12

### Changed — intent operations are signed for the rebuilt cancore-intent 0.6.3 (CAN-3588)

- `INTENT_PACKAGE_IDS` also pins `58e6e78939044edae7fc85c50800dd054d481c0fd8f057f3755b6d621313f305`, the 0.6.3 DAR rebuilt by
  canton-contracts#371 after it bounded the attestor set id to `uint32`.
- The first 0.6.3 build (`535cb88a…`, pinned in 0.4.7–0.4.11) is dropped: it lacks the set-id bound and was only ever
  built on the canton-contracts#371 branch, so no contract runs under it. Should it reach a participant, the wallet
  refuses to sign for it; no funds move.

## 0.4.11

### Security — `intent.refund` is signed from its prepared transaction under the intent policy (BUG-1685)

- `INTENT_ROOTS.withdraw` (`Intent.SwapIntent:SwapIntent.SwapIntent_Withdraw`) and `INTENT_OPERATIONS['intent.refund']`:
  a refund leg is no longer signed from its bare hash. `signLegs` / `execute` need `intentPolicy` for it, as for Open.
- Under the withdraw the owner's authority reaches one action: `Allocation_Withdraw` of the `allocationCid` of the
  owner's `SwapIntent` the transaction discloses (read by position, label empty or matching). Another allocation,
  any other owner action, a package outside `INTENT_PACKAGE_IDS` or an undisclosed intent is refused before signing.

## 0.4.10

### Changed — `@noble/curves` and `@noble/hashes` 2.x (CAN-3207)

- Runtime dependencies `@noble/curves` `^1.9.7` → `^2.4.0` and `@noble/hashes` `^1.8.0` → `^2.4.0`. No public
  type or signature changes: noble stays internal. The 2.x line is ESM-only and needs Node ≥ 20.19, inside the
  package's `engines.node >= 26`. Ed25519 output is unchanged (the RFC 8032 KAT still passes).
- `@scure/bip39` `^1.6.0` → `^2.4.0`, which depends on `@noble/hashes` 2.4.0: the package's runtime tree carries
  one `@noble/hashes` line, not two. Mnemonics, seeds and the wordlists are unchanged.

## 0.4.8

### Fixed — a `202 pending` submit is never reported as a success (CAN-3679)

- `submit` (and so `execute`) answered `202 { operationId, status: "pending" }` polls
  `GET /wallet/operations/{operationId}` until `committed` or `rejected`, then submits the same signatures once more,
  which the backend answers by replaying the first outcome: the result, or the coded refusal. Nothing is resubmitted
  while the status is `submitted`. `expired_not_committed` throws `OperationNotCommittedError`; a status still open
  after ten minutes throws `OperationOutcomeUnknownError` (it may yet commit — do not prepare it again).
  `createWalletOperations(request, polling?)` takes the interval and ceiling.

## 0.4.7

### Changed — intent operations are signed for cancore-intent 0.6.2 and 0.6.3 (CAN-3588)

- `INTENT_PACKAGE_IDS` also pins 0.6.3
  (`535cb88a2faec69ec361089d1d5ecbbe150cd50a00b736b2941b52c6b820b6fa`), the staged DAR of
  canton-contracts#371. Once dev uploads it, the participant prefers it and the backend prepares owner-signed Open and
  Renew against it; a wallet that pins 0.6.2 alone then refuses them. 0.6.2 stays pinned until dev un-vets it.

## 0.4.6

### Added — the Amulet allocation template in the CC pin (CAN-3579)

- The splice-amulet 0.1.24 entry (CC, the DSO's Amulet) pins `Splice.AmuletAllocationV2:AmuletAllocationV2`, the
  template `ExternalPartyAmuletRules`' V2 `AllocationFactory_Allocate` creates, and `openReceipt: true`: a receipt
  allocation needs no funding and nothing of the receiver's, and its settle creates the receiver's `Amulet` with no
  preapproval. A committed CC allocation is recognised as the escrow of a Canton-source intent.

## 0.4.5

### Changed — the DA Utilities 0.9.2 pin takes the registry's event log (CAN-2931)

- The DA Utilities 0.9.2 entry (CBTC) names `Utility.Registry.Holding.V0.Holding:Holding.EventLog_HoldingsChange` in
  `serviceChoices`. From registry 0.14 on, `Holding` (utility-registry-holding-v0 0.3.x) implements Splice's
  TransferEventsV2 `EventLog`, and a transfer reports the sender's holding change through it: a non-consuming choice
  the instrument admin controls, which moves nothing. The 0.8.2 entry keeps no service choice.
- `serviceChoices` documents the rule the transfer check holds it to: a service choice counts only non-consuming and
  on a template of the registry's own package or its holding.

## 0.4.4

### Added — the DA Utilities allocation template in the CBTC pin (CAN-3587)

- `CantonTransferFactory.allocationPackageId`: the package of `allocation` when it is not `packageId`;
  `registriesProblem` takes it only as 64 lowercase hex, like `holdingPackageId` and `preapprovalPackageId`.
- `allocationTemplateOf(f)`: the V2 allocation template of a registry entry, `<package>:<module>:<entity>`, read from
  `allocationPackageId` and falling back to `packageId`; `CANTON_ALLOCATION_TEMPLATES` is built from it.
- The DA Utilities 0.9.2 entry (CBTC) pins `Utility.Registry.V0.Holding.AllocationV2:AllocationV2` of
  utility-registry-v0 0.8.2 (`8c654487d9f5fb195fbcdd7b44cd8e365b1ea39c15ae62ce6c7a48343f1210dd`) and
  `openReceipt: true`, so a committed CBTC allocation is recognised as the escrow of a Canton-source intent.

## 0.4.3

### Changed — a CNRX factory must be signed by the registry's guardian (CAN-3132)

- `CantonTransferFactory.guardian`: G, the guardian of the registrar's `CnrxSupply` (cnrx-registry 0.2.6+), pinned
  per environment; dev's CNRX entries name dev's G. `registriesProblem` takes it only as a party id.
- `REGISTRY_GUARDIANS` / `registryGuardiansOf` and `isRegistryFactory(contract, admin, registries?, guardians?)`: of
  an admin with G, G must sign the factory too. A `CnrxRules` / `CnrxAllocationRules` anchored on another guardian G'
  is admin-signed and of the same package; the intent signing policy now refuses it.
- Fail-closed: a cnrx-registry factory (`Cnrx.Rules:CnrxRules`, `Cnrx.Allocation:CnrxAllocationRules`) of an
  admin with no G is refused; `IntentSigningPolicy.guardians` names G for a wallet with its own CNRX pin, next to
  `registries`. `isCnrxRegistry`: a registry entry whose holding is `Cnrx.Holding:CnrxHolding`; `registriesProblem`
  refuses such an entry without `guardian`.

## 0.4.2

### Changed — intent operations are signed for cancore-intent 0.6.2 only (CAN-2716)

- `INTENT_PACKAGE_IDS` pins 0.6.2
  (`16883f74059616eda07b70764b1160196a5123c5691adccf11062f90176d9d5d`), the version the dev
  participant now vets and prefers; the backend prepares owner-signed Open and Renew against it.
  0.6.2 is an upgrade of 0.4.2–0.6.1, so their roots still run on a ledger that vets them; 0.6.0
  and 0.6.1 accept attestor sets that start on a fractional second, which 0.6.2 refuses.
  A wallet on 0.4.1 refuses every intent operation prepared against 0.6.2.

## 0.4.1

### Changed — intent operations are signed for cancore-intent 0.6.0 only (CAN-3340)

- `INTENT_PACKAGE_IDS` pins the `cancore-intent` package ids whose `IntentFactory_Open` and
  `SwapIntent_RenewSettlementFactory` the wallet signs: 0.6.0
  (`26648cea50d39e2d7110248825bb390df9cbfcfde9aca1f4f8986c33be86b731`). 0.6.0 is an upgrade of
  0.4.2–0.5.2, so their roots still run on a ledger that vets them; those versions open an intent
  without the owner approving the settlement factory, and settle it through the operator's pin.
- `IntentSigningPolicy.intentPackageIds` is optional and defaults to the pin; a package outside
  the pin is refused (`IntentTransactionRefusedError`), so a caller cannot widen it.

## 0.4.0

### Added — intent operations are signed from the prepared transaction (CAN-3340)

The owner of an intent signs the transaction that opens it and, after a registry rotates its
settlement factory, the one that renews it. Both run registry factories with the owner's
authority, so the wallet now reads the transaction before the key signs instead of signing a
32-byte hash on the server's word.

- `signPreparedTransaction(signer, preparedTransactionB64, expectedHashB64, policy)` and
  `verifyPreparedTransaction(...)` (no signature): the recomputed V2 hash must be the expected
  one; the transaction acts as the owner alone; its one root is `IntentFactory_Open` or
  `SwapIntent_RenewSettlementFactory` of an allowed `cancore-intent` package; every action that
  carries the owner's authority is that package's code or `AllocationFactory_Allocate` /
  `SettlementFactory_PublicFetch` on a factory of the policy's registry. Anything else is an
  `IntentTransactionRefusedError` with a `reason` to show, and no signature.
- `OperationLeg.preparedTransaction`. For `intent.open` and `intent.renew-settlement-factory`
  every leg must carry it, `execute` and `signLegs` need an `intentPolicy` and verify every leg
  before `confirm` and before the first signature, and `signPreparedHashBase64(signer, hash,
  operation)` throws for these operations.
- `@cancore/wallet/canton`: the plain view of a prepared transaction, the registry packages by
  instrument admin (`REGISTRY_PACKAGES`, derived from the pinned `CANTON_TRANSFER_FACTORIES`) and
  `isRegistryFactory(contract, admin)` — the admin signs the contract, or its package is in the
  admin's closed list; an admin with no list is refused. One list for the wallet, the filler node
  and the attestor. Its declarations need neither Node nor DOM types.
- `@cancore/wallet/canton/proto`: Canton's V2 prepared-transaction hashing and decoding, moved
  here from `@cancore/trader` (whose `./filler/canton/hashing` subpath re-exports it unchanged).

### What a caller changes

Nothing for the operations that existed before. To sign an intent operation, pass an
`IntentSigningPolicy` — the owner, the instrument admin and the `cancore-intent` package ids the
wallet signs for. The renew choice and its operation name follow the CAN-3340 plan and are
re-checked against `cancore-intent` 0.6.0 once that package is built.

New runtime dependencies: `@canton-network/core-ledger-proto` and `@protobuf-ts/runtime`.

## 0.3.0

### Changed — what the key signs in an envelope ceremony (CAN-2399)

Before this release `./operations` signed whatever the API prepared: a leg the response called
`topology` was signed raw, whatever its bytes were, and every other leg was passed to the signer
as it came. Each of these is a refusal now, an `UnexpectedLegError` raised before the first
signature and before `confirm` is asked:

- A `topology` leg must be a 34-byte sha2-256 multihash (`0x12 0x20` and the digest), must be the
  only leg of its operation, and is prepared only by `wallet.topology`. No other operation may
  carry one. A backend that prepares a party's topology as several legs is refused: it has to be
  one that answers a single leg (Cancore backend `9332b8e67` or later).
- Every other leg's hash must be 32 bytes. Both kinds must be canonical base64 — one message has
  one spelling.
- The whole set is read before the first signature: one leg that does not hold refuses the set,
  with nothing signed.
- `signLegs(signer, legs, { operation })` — pass the `type` you prepared and the legs are held to
  that operation, as `execute` holds them. Without it only the shape of each leg is checked.
- `signPreparedHashBase64` checks the hash is 32 bytes of canonical base64 for every signer, not
  only for one that has no `signPreparedHash` of its own.

### What a caller changes

Nothing, when the legs come from the Cancore API as it is deployed: every leg it prepares already
has this shape. A caller that composes the steps by hand should pass `operation` to `signLegs`.
A caller that catches errors by class gets `UnexpectedLegError` (exported from `./operations`)
where a malformed leg used to reach the signer.
