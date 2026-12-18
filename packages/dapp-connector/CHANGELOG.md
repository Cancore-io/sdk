# Changelog — `@cancore/dapp-connector`

## Unreleased

### Fixed — one retry timer, one consent window, nothing left running after `close()` (BUG-1942)

A dropped event stream keeps at most one pending retry: a newer drop replaces it instead of
starting a second retry chain that doubled the ticket requests and the backoff. `close()` and
`disconnect` clear that retry, so it no longer holds a Node process open for up to 30 seconds.
A second `connect` while the consent window is open joins that ceremony instead of opening
`cancore-connect` again, which reloaded the window and lost the user's login. `close()` or
`disconnect` during the ceremony closes the window, drops its listener and timers, and that
`connect` fails with `4900` instead of storing a grant later. A `postMessage` that throws ends
the ceremony with `-32603` instead of leaving its listener and timers behind.

### Added — `signal` in `runConnectCeremony` options (BUG-1942)

Aborting it closes the consent window and rejects with `4900`.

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
