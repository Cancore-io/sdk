# Changelog — `@cancore/dapp-connector`

## Unreleased

### Fixed — a dead grant no longer wedges the provider (BUG-1925)

A grant handed in as `session` that is already revoked or expired used to fail every `connect`
with `4100`, and `disconnect` failed the same way before it let go of it, so only a page reload
helped. Now a `4100` on a method every grant may call drops the grant: that `connect` still
fails with `4100`, every other method answers `4900` until the next `connect`, and that one asks
the user. `disconnect` lets go of the grant even when the
wallet refuses or cannot be reached (after a `4900` the grant stays valid in the wallet until it
expires or the user revokes it there). A `4100` that answers a grant already replaced by a newer
`connect` no longer fails that `connect` or wipes its new grant.

## 0.1.2

### Added — `PrepareExecuteResult` (CAN-3340)

`prepareExecute` answers `{ commandId, userUrl }`, plus `preparedTransaction` and
`preparedTransactionHash` (base64, CIP-0103 names) when the wallet sends them. The provider hands
the answer through untouched, and the type now says so: a signer that verifies a transaction
before it signs needs the bytes, not only their hash. No behaviour changed.
