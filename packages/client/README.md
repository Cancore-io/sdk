# `@cancore/client`

A typed client for the Cancore API. Five entries: the exchange (`./swap`), the USDCx
bridge (`./bridge`), live order updates (`./realtime`), scoped trading grants (`./auth`) and a
self-custody account a program runs with its own key (`./selfcustody`). **No keys.** Where a
step needs a signature, the client hands you a hash and takes the signature back — signing
stays with `@cancore/wallet` or the dApp connector.

```bash
npm install @cancore/client
```

No runtime dependencies. The transport is `fetch`, and you inject the function that adds
your credential; the realtime entry takes a socket the same way. The one exception is
`./selfcustody`, which imports `@cancore/wallet` (a peer dependency) for how a prepared
transaction is signed.

## Quick start

```ts
import { createClient } from '@cancore/client';

const cancore = createClient({
  baseUrl: 'https://api.cancore.io',
  // The client does not know how you authenticate — it asks you.
  request: (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }),
});

// A pool trade: pick a pair the venue quotes, get a live price, trade at that price.
// `pairConfigId` is the pair's UUID — the service rejects symbols like 'CC/USDCx' with a 400.
const [pair] = await cancore.swap.pairs({ sourceToken: 'CC', targetToken: 'USDCx' });
const quote = await cancore.swap.quote({ pairConfigId: pair.id, sourceAmount: '5' });
const { orderId } = await cancore.swap.execute(quote.quoteToken);
const order = await cancore.swap.track(orderId);       // polls until a terminal status
// …or wait on the push feed instead — see `./realtime` below.
```

`request` receives the absolute URL and the init the client built (method, JSON headers,
body). Return a `Response`.

**Which credential.** The client sends whatever `request` adds; the API decides what it
accepts. Two kinds of credential work:

- **A user's own session token**, the JWT issued at sign-in: by `POST /auth/login` for an
  email-and-password account, or by `POST /auth/challenge`, a signature from the wallet key,
  then `POST /auth/login-signature` for a key-based one. It opens every route below.
- **A grant** (`cs_…`), which a person approved for your program. It carries scopes and, to
  trade, limits, and it opens only the routes its scopes name. Trading scopes work where the
  API enables them. See [Trading under a grant](#trading-under-a-grant).

## Trading under a grant

A program that trades for somebody should not hold their login. `@cancore/client/auth` asks
them for a grant instead: scoped to what the program does, capped by a budget they read and
approve, and revocable from their wallet. This is the device flow (RFC 8628). Your program
asks, the person approves in a browser, and your program receives a token of its own.

```ts
import { createClient } from '@cancore/client';
import { requestGrant } from '@cancore/client/auth';

const grant = await requestGrant({
  baseUrl: 'https://api.cancore.io',
  appUrl: 'https://cancore.io', // where the wallet is served; the consent page lives there
  appName: 'Rebalancer',
  scopes: ['orders:write', 'orders:read'],
  limits: { maxOrderUsd: 250, windowUsd: 1000, windowSeconds: 86_400 },
});

console.log(`Open ${grant.verificationUri} and check that it shows ${grant.userCode}`);
const token = await grant.wait(); // resolves once the person approves

const cancore = createClient({
  baseUrl: 'https://api.cancore.io',
  request: (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } }),
});
```

Trading grants work where the API enables them. Where it does not, `requestGrant` rejects
with the API's own 400 naming the scope (`Unknown scope: orders:write. Allowed scopes: …`),
and the trading routes refuse any grant.

**What the person sees.** They open the page, sign in to their wallet if they are not signed in
yet, and see the code, the app name you sent, the scopes you asked for and, for a trading
grant, the limits. The code must match the one your program printed. If it does not, the
request is not yours and they should decline. Then they approve or decline. Nothing is granted
before that, and only that page can approve: your program cannot approve its own request. The
grant lasts until it expires or the person revokes it. After that every call answers 401, and
your program asks again.

**`requestGrant(options)`**

| Option | Meaning |
| --- | --- |
| `baseUrl` | gateway root |
| `appName` | the name the consent page shows |
| `scopes` | what the grant may do, see the table below |
| `limits` | the budget; required with `orders:write` or `pool:trade`, refused without them |
| `appUrl` | where the wallet is served. The API answers with a path on that host, and with `appUrl` set, `verificationUri` is a full URL. Not derived from `baseUrl`, because the API and the wallet are not always one host apart |
| `request`, `fetchImpl` | the same transport seam as the rest of the client. No credential is needed: this call is how you get one |

It resolves to `{ userCode, verificationUri, expiresAt, wait(options?) }`. The device code the
API issued stays inside. It is a credential in waiting and is never handed to you.

**`wait({ signal?, sleep? })`** polls at the interval the API sets and resolves to the token.
The token is handed over exactly once.

| Outcome | What `wait` does |
| --- | --- |
| approved | resolves to the token |
| declined | rejects with `GrantDeniedError` |
| nobody approved it before `expiresAt`, or it was already collected | rejects with `GrantExpiredError` |
| the API answers 429 | slows down: five more seconds per poll from then on (RFC 8628 `slow_down`), longer if the answer says so |
| `signal` aborts | rejects with the signal's `reason`. A poll already in flight is never cut off, so a collected grant is never dropped. The request stays live until `expiresAt`: call `wait` again and the code on the person's screen keeps working |
| any other error | rejects with `CancoreApiError` |

**Limits.** Required with a spending scope, refused without one, and immutable once issued. A
different budget is a different grant.

| Field | Meaning | The API's bounds |
| --- | --- | --- |
| `maxOrderUsd` | ceiling on the USD value of one order or pool trade | above 0, at most 100,000 |
| `windowUsd` | ceiling on the USD committed within one rolling window; at least `maxOrderUsd` | above 0, at most 1,000,000 |
| `windowSeconds` | length of that window, in whole seconds | 60 to 2,592,000 (30 days) |
| `pairIds` | trading-pair ids the grant may trade, in either direction; omit for any pair | 1 to 50 uuids |

`requestGrant` throws a `TypeError` before sending anything for a request the API would refuse
anyway: a spending scope without limits, limits without one, a figure that is not a positive
number, a figure outside the bounds above, a fractional window, a window budget under the
per-order cap, or a `pairIds` that is empty, too long or holds anything but uuids. The API stays
authoritative: whatever it refuses, it answers 400 naming what is wrong.

Creating, accepting and pool-executing count against the window. A pool quote is checked
against `maxOrderUsd` and `pairIds` but moves nothing, so it does not count. Cancelling is never
refused by a budget. A trade the API cannot price in USD is refused.

**Which method needs which scope.**

| Method | Route | Scope |
| --- | --- | --- |
| `swap.listOpen(query?)` | `GET /orders` | `orders:read` |
| `swap.listMine(query?)` | `GET /orders/my` | `orders:read` |
| `swap.get(id)` | `GET /orders/{id}` | `orders:read` |
| `swap.track(id, options?)` | polls `GET /orders/{id}` | `orders:read` |
| `swap.create(input)` | `POST /orders` | `orders:write` |
| `swap.createForPair(input)` | `POST /orders/pair` | `orders:write` |
| `swap.accept(id)` | `POST /orders/{id}/accept` | `orders:write` |
| `swap.cancel(id, options?)` | `POST /orders/{id}/cancel` | `orders:write` |
| `swap.pairs(query?)` | `GET /auto-trader/pairs` | not open to a grant |
| `swap.quote(input)` | `POST /auto-trader/quote` | `pool:trade` |
| `swap.execute(quoteToken)` | `POST /auto-trader/execute` | `pool:trade` |
| `bridge.limits()`, `bridge.history(query?)`, `bridge.checkOnboarding()`, `bridge.estimateCost(input)` | `/canton-wallet/bridge/*` | not open to a grant |
| `bridge.mint(input)`, `bridge.burn(input)`, `bridge.prepareInteractive(input)`, `bridge.submitInteractive(input)`, `bridge.executeInteractive(input, sign)` | `/canton-wallet/bridge/*` | not open to a grant |
| `bridge.registerDeposit(input)`, `bridge.depositAttestation(query?)`, `bridge.buildLoopCommand(input)`, `bridge.reportLoopResult(result)`, `bridge.executeLoop(input, submit, checks?)` | `/canton-wallet/bridge/*` | not open to a grant |
| `orderUpdates(socket, handler)`, `waitForOrder(socket, id, options?)` | the `/presence` socket | not open to a grant: the handshake takes a user's session token only. Use `swap.track` |
| `requestGrant(options)`, `wait(options?)` | `POST /auth/device/authorize`, `POST /auth/device/token` | none: this is how you get one |

`swaps:read` is the fourth trading scope. It opens `GET /htlc/swaps`, `GET /htlc/swaps/{id}/full`
and `GET /htlc/{id}`, which this client does not wrap. Reach them through `createHttp`.

A grant does not sign. Where the swap after an order needs the account holder's signature
(self-custody legs), that still happens in their wallet.

**What a refusal looks like.** Every refusal is a `CancoreApiError` whose message keeps the API's
own words, and a limit refusal names the limit, so a program can act on it:

| Answer | Meaning |
| --- | --- |
| `403: Grant limit "maxOrderUsd" exceeded: this trade is worth $900.00, the grant allows $250.00 per order` | one trade over the per-order cap: split it |
| `403: Grant limit "windowUsd" exceeded: this trade is worth $300.00, the grant has $150.00 left of $1000.00 per 86400s` | the window is spent: wait, or trade less |
| `403: Grant limit "pairIds": this grant may not trade pair …` | the pair is not on the allow-list |
| `403: Grant limit "maxOrderUsd": this trade has no USD price, so it cannot be checked against the grant budget.` | the API cannot price it, so it refuses it |
| `403: Session is missing the required scope: pool:trade` | the grant lacks the scope |
| `403: This route declares no scope and is closed to app sessions` | no scope opens this route to a grant |
| `401` | the grant expired or was revoked: ask again |

```ts
import { CancoreApiError } from '@cancore/client';

try {
  await cancore.swap.createForPair(input);
} catch (err) {
  const limit = err instanceof CancoreApiError && err.status === 403 ? /Grant limit "(\w+)"/.exec(err.message)?.[1] : undefined;
  if (limit === 'maxOrderUsd') { /* split the order */ }
  else if (limit === 'windowUsd') { /* wait for the window to roll */ }
  else throw err;
}
```

## `@cancore/client/swap`

| Method | Route | What it is |
| --- | --- | --- |
| `listOpen(query?)` | `GET /orders` | offers on the venue |
| `listMine(query?)` | `GET /orders/my` | orders you created or accepted |
| `get(id)` | `GET /orders/{id}` | one order |
| `create(input)` | `POST /orders` | an offer named by network + token address on both sides |
| `createForPair(input)` | `POST /orders/pair` | the same offer, named by a trading pair the venue lists |
| `accept(id)` | `POST /orders/{id}/accept` | take the other side |
| `cancel(id, { ifOpen? }?)` | `POST /orders/{id}/cancel` | withdraw your offer; with `{ ifOpen: true }`, cancels only while `open` and answers `409 ORDER_NOT_OPEN` if already taken or closed |
| `pairs(query?)` | `GET /auto-trader/pairs` | the pool pairs the venue quotes, with the `id` that `quote` takes |
| `quote({ pairConfigId, sourceAmount })` | `POST /auto-trader/quote` | a live pool price, good for `expiresInSec` |
| `execute(quoteToken)` | `POST /auto-trader/execute` | trade at that price; returns the order the pool opened for you |
| `track(id, options?)` | polls `GET /orders/{id}` | until `completed`, `cancelled`, `refunded` or `delivery_failed` |

The push feed is the other way to follow an order — `./realtime`, below.

Every shape is the API's own DTO, field for field — `Order` is `OrderResponseDto`,
`CreateOrderInput` is `CreateOrderDto` — and a test holds them to the gateway's OpenAPI
document. Amounts are decimal **strings** everywhere except the pool quote, which the
service takes as a number; the client converts, so pass either.

A `Quote` also reports `subsidized`: the venue sometimes quotes better than market on the
direction that rebalances its pool, and that flag is how you tell such a price from a
plain one before showing it to anyone.

`track` reports every poll through `onUpdate`, stops on an `AbortSignal`, and gives up after
`timeoutMs` (default 15 minutes) with `TrackTimeoutError` — which carries the last order it
saw, so you are never left with a bare timeout.

**What `accept` does not do.** It is a POST. Where the swap that follows needs your
signature — self-custody legs — that ceremony runs through
`@cancore/wallet/operations` (or the dApp connector), not through this client.

## `@cancore/client/selfcustody`

A self-custody Canton account run entirely by a program — a partner's trading service, a
bot. The account's key signs every step that needs its authority: its sign-in, its Canton
party, each leg of a swap, the acceptance of a delivery or a cashback payout. Only the
signatures leave your process; the API never holds the key.

**A bot account made in the wallet ("My bots")**, or by your own program with `bots.create`
([Run a bot, section 2](../../docs/run-a-bot.md#or-make-the-bot-from-a-program)): [Run a bot](../../docs/run-a-bot.md) goes from
the key the wallet shows to the first trade — sign-in, `onboard()`, funding, one trade as maker and
as taker, withdrawing, and the limits a bot meets.

**Partners:** the [partner guide](../../docs/partner-guide.md) walks through the whole setup — key
management, registration, funding, orders, `serve()`, cashback, errors and going to mainnet — with
full maker and taker examples.

```ts
import { providerFromMnemonic } from '@cancore/wallet';
import { createSelfCustody } from '@cancore/client/selfcustody';

// One recovery phrase holds any number of accounts: m/44'/6767'/{account}'/0'/0'.
// The signer is { public_key, signMessage, signChallenge, signPreparedHash } — see below.
const signer = await providerFromMnemonic(process.env.PHRASE!, { account: 0 });
const acct = createSelfCustody({ baseUrl: 'https://api.cancore.io', signer });

// Once per account: sign up with your invite code (it grants the partner role), then create
// the account's Canton party and enable CC receipts. Both are safe to run again.
await acct.session.register({ inviteCode: 'ABCD-EFGH-JKMN' });
await acct.onboard();
// Every later run just signs in — `acct.session.login()` — or lets the first request do it.

// Orders are refused until the stand's documents are accepted — the ones you read.
const { accepted, requiredVersion } = await acct.legalStatus();
if (!accepted && requiredVersion) await acct.acceptTerms(requiredVersion, documentsYouRead);

// The maker places the order and settles its side; the taker (another account, another
// process, another partner) settles the other. Each call returns when the swap has settled
// (allocation-DvP, see "How a trade settles") and this account's proceeds are in.
const order = await acct.swap.createForPair({ tradingPairId, sourceAmount: '100', targetAmount: '20' });
const { swap, flow } = await acct.make(order.id);   // swap.status 'dvp_settled', flow 'dvp'
// …elsewhere: await other.take(order.id);

// Registry-token deliveries and cashback payouts wait for this account's signature. An accept's
// network fee is paid only out of a budget you give the call: acceptIncoming(undefined, { maxFee: '12' }).
await acct.acceptIncoming();
await acct.cashback.collect();   // claim, then accept this claim's payouts as they arrive
```

| Member | What it does |
| --- | --- |
| `session.register(input?)` | `register-challenge` → signed `register`, carrying `inviteCode` when given |
| `session.login()` | `challenge` → signed `login-signature` |
| `session.request` | the authenticated transport: renews the JWT before it expires, signs in again on a 401 |
| `session.token()` | a JWT good for at least another minute, for a credential the transport does not carry (the realtime socket's handshake) |
| `me()` | `GET /auth/me` |
| `onboard()` | `wallet.topology` (the party, signed by the key) then `tokens.preapproval` (CC receipts, venue-paid); skips what exists. The account's party — new or already there — must be `<hint>::<fingerprint of this key>`, or it throws `ForeignPartyError` and goes no further (no preapproval) |
| `legalStatus()` / `acceptTerms(version, documents)` | `GET` / signed `POST /legal/consent` |
| `make(orderId, options?)` | maker: wait for the taker, record the DvP trade and sign its proposal, fund its leg after the taker, wait for the atomic settle. A party that is not this key's is a `ForeignPartyError` before anything is recorded or signed |
| `take(orderId, options?)` | taker: accept the order, sign the approval, fund its legs (the platform fee among them), wait for the atomic settle. An open order placed without `dvp: true`, or with an instrument the stand settles through DvP on no pair (`/htlc/dvp/instruments`), is a `SettleError` before anything is accepted: the venue would settle it as HTLC. A party that is missing or not this key's is refused before the accept too (`ForeignPartyError`) |
| `serve(options?)` | one loop that drives every DvP trade of the account (maker and taker sides, withdraws of expired trades); see [Running a market maker with serve()](#running-a-market-maker-with-serve) |
| `listSwaps(query?)` | `GET /htlc/swaps`: one page (`page`, `pageSize` ≤ 100, `status`) of the account's swaps, newest first; a bare list with no total — a page shorter than `pageSize` is the last |
| `withdrawAllocation(swapId)` | release this account's own allocation(s) of a trade that ended `dvp_expired` while the venue's recovery could not: one prepare → verify → sign → submit per locked leg; resolves `{ swapId, withdrawn, gone, failed }`, per leg (all `[]` when nothing is locked): a leg already off the ledger is `gone`, one that cannot be withdrawn is in `failed` and the rest are still attempted. A party that is not this key's is a `ForeignPartyError` before any leg is read |
| `openHtlc({ tokenId, amount, receiver, hashLock, timeoutHours, maxFee, orderId?, description? })` | open a self-custody HTLC swap (`htlc.flow-b-create`): the escrow request and its deposit, each read before the key signs — the receiver, amount, instrument, hash lock and timeout asked for, a pinned Cancore escrow, venue and fee party, a fee rate within `maxFeeRate`, the account the only signatory, no field the SDK does not read, and a deposit of exactly the amount to exactly that escrow within `maxFee` CC of network fee; resolves `{ swapId, result }`. Only the hash lock is sent: keep the preimage |
| `acceptCounter(swapId, { tokenId, amount, hashLock, minTimeout })` | accept the counter HTLC of a swap this account opened (`htlc.accept-counter`), read against what the account expects, not what the API reports: that amount and token, its own hash lock, a timeout no earlier than `minTimeout` (epoch ms), pinned parties, and an accept that creates exactly the proposal's HTLC and spends nothing of the account's |
| `refund(swapId)` | `POST /htlc/{id}/refund`: the venue refunds this account's HTLC after its timeout; nothing is signed |
| `swap.create(input)` / `swap.createForPair(input)` | `POST /orders` / `POST /orders/pair`; a Canton↔Canton order is always sent with `dvp: true` (for a pair, read from `GET /trading-pairs/{id}`) |
| `incoming()` / `accept(transfer, options?)` / `acceptIncoming(filter?, options?)` | transfers waiting for this account's signature. An accept is read before the key signs: the accept of exactly that transfer, in which the account spends nothing. Its network fee is paid only when the call names a budget — `{ maxFee }`, for `acceptIncoming` the budget of the whole call, since the list is the API's; without one no fee leg is asked for or signed |
| `send(input)` / `consolidate(tokenId?, options?)` / `balance(instrumentId)` | move, merge and read this account's tokens. A send and a merge are read from their bytes before the key signs (the receiver and amount asked for, nobody else paid, at most `maxFee` CC of network fee in all — a ceiling you set, on the account or the call: the SDK has none of its own and refuses a send or a merge without one); `allowUnverified: true` signs unread. A send whose fee the API deferred pays it right after, out of what is left of the same ceiling (`deferredFee` in the answer: `'paid'`, `'waived'` or `'owed'`) |
| `splitForFee(tokenId, feeAmount, { allowUnverified? })` | give the DvP platform fee a holding of its own (a self-send, verified from its bytes; CC only). A party that is not this key's is a `ForeignPartyError` before anything is read, `allowUnverified` or not |
| `faucet()` | test CC from the dev stand's faucet, see [Test funds on dev](#test-funds-on-dev) |
| `cashback.summary()` / `claims()` / `claim()` / `collect(options?)` | partner cashback (role `partner-bot`) |
| `bots.create({ name, botSigner })` | make a bot account owned by this one: `register-challenge` for the bot's key, the challenge signed by `botSigner`, then `POST /auth/bots` on this account's session. The owner must be an active self-custody account and not a bot; a sixth bot, or a key already registered, is a `409`. See [Run a bot](../../docs/run-a-bot.md#or-make-the-bot-from-a-program) |
| `bots.list()` / `bots.stop(botId)` / `bots.resume(botId)` | `GET /auth/bots` (oldest first) / `POST /auth/bots/{botId}/stop` (its open orders are cancelled, trades under way finish) / `POST /auth/bots/{botId}/resume`. Signed in as the owner itself: an app-session grant is refused |
| `nextBotAccount(bots, publicKeyOf)` | the wallet's rule for the next bot's key: the lowest account index from 1 to 5 (`m/44'/6767'/N'/0'/0'`) whose public key is not among `bots`, or null. `publicKeyOf(n)` is `(await providerFromMnemonic(phrase, { account: n })).public_key` |
| `execute(type, params?)` | any operation of `GET /wallet/operations`: prepare, sign every leg, submit. **Signed as the API prepared it, unread** — the same as `allowUnverified: true`: none of the reading in the rows above reaches a ceremony you run through `execute` |
| `swapState(swapId)` | `GET /htlc/{id}` |
| `swapInfo(swapId)` / `timeoutOptions(orderId)` / `feeConfig(orderId)` | `GET /htlc/swaps/{id}/full` (both legs as the venue sees them) / `GET /htlc/timeout-options` (hours this stand accepts for the order) / `GET /htlc/fee-config?orderId=` (the order's pool fee) — what `make` reads, for a program that prices or schedules on its own |
| `swap.prices()` / `swap.tradingPairs(query?)` | `GET /prices` (`symbol`, `price` in USD, `timestamp` in ms, `source`; the newest value the API has, stale or not — check `timestamp`) / `GET /trading-pairs` (`status`, `network`) |

**The signer.** `createSelfCustody` and `createSession` take any object of this shape, and
`providerFromMnemonic` (`@cancore/wallet`) returns exactly it:

| Field | What it is |
| --- | --- |
| `public_key` | the hex Ed25519 public key, the account's identity. Snake case, because it is the Loop provider's field |
| `signMessage(message)` | raw bytes as a binary string (one char per byte) → lowercase hex signature |
| `signChallenge(challenge)` | optional; the login-challenge path, preferred over `signMessage` when present |
| `signPreparedHash(hashB64)` | optional; base64 32-byte prepared-transaction hash → base64 signature |

`deriveWalletKey` returns key material, not a signer, and names the same key `publicKeyHex`.
Passing that object here is refused at once with a `TypeError` that names `public_key`.

**Register with your invite code.** A partner gets a single-use code (`XXXX-XXXX-XXXX`) from
Cancore and passes it to `register`. The code rides on the sign-up request itself: the account
is created and the code's role (`partner-bot`) granted in one request, and an unused code
stands in for the stand's captcha, so a program needs no `captchaToken`. No email is needed
either. If the sign-up comes back with `status: 'FAILED'` (the account's activation did not
finish), call `register` again with the same key and the same code: the API knows the code
as this key's and grants the role again instead of refusing it as used. A code the API does
not know, or one another key redeemed, is refused (`404` / `409`) — the SDK never signs up
without it. A `409` "Public key already registered" means an earlier sign-up went through:
`login()` instead. Against a gateway whose sign-up does not take the code yet (mainnet, until the
invite-on-sign-up change ships there) `register` signs up without it and then redeems it with
`POST /auth/redeem-invite`, as before.

**How a trade settles.** Every Canton↔Canton order settles through allocation-DvP: both legs
(and the platform fee) move in one ledger transaction, with no hash lock, no escrow and no
preimage. There is no HTLC fallback. The stand refuses at the earliest point it can, and each
refusal is a `SettleError` that says why, before anything is signed:

- DvP not open to the account (`403`, `DVP_NOT_ALLOWED`): when placing the order
  (`swap.create` / `createForPair`), when taking it (`take`), or when the maker records the trade.
- The pair not enabled for DvP on this stand: `make` refuses before the trade is recorded.
- The taker's wallet keeps the order's target token in a single holding
  (`DVP_FEE_HOLDING_REQUIRED`): the platform fee needs a holding of its own. By default
  (`autoSplitForFee` is `true`) `take` runs `splitForFee(tokenId, feeAmount)` itself, which sends the
  fee amount to this account and leaves the fee and the change in two holdings, and takes once
  more. With `{ autoSplitForFee: false }` `take` ends with a `SettleError` naming the fee; split,
  then `take()` again. The automatic split happens once; a
  second refusal or a failed split is a `SettleError`. It first holds the fee the venue names to
  the order (at most the target amount × `maxFeeRate`) and checks the change still covers the
  trade leg; nothing is sent otherwise. The split's send is read before it is signed, like a DvP
  step: its hash recomputed from its bytes, only the account's own holdings spent, a holding of
  exactly the fee created for it, nothing for anyone but the network fee's recipient (pinned per
  network, `DEFAULT_NETWORK_FEE_RECIPIENTS`; add with `networkFeeRecipients`), and the whole cost
  — the quoted network fee and any fee debt the API collects on the same leg — within
  `maxSplitCost` (default 2 CC), plus on top of it a holding-fee margin for the inputs it spends
  (1% of the fee, at least 0.1 CC, at most 1 CC; an older input is refused — `consolidate()` it
  first). A wallet whose CC sits in one holding pays the send's network fee after the transfer
  commits (the API defers it), so its send is the transfer alone. An account with
  more fee debt than that is told to settle it first. **An API that does not return the send's
  bytes** (until backend CAN-2132 is deployed) **gets the split refused**: pass
  `{ allowUnverified: true }` to `splitForFee`, or `allowUnverifiedSplit: true` with
  `autoSplitForFee`, to sign it without local verification (`verified: false`); a send with bytes
  for some legs only is never signed. On testnet neither the CC admin nor the fee recipient is
  pinned: pass `instrumentAdmins` and `networkFeeRecipients`. The split is CC only: the API refuses a registry-token send to oneself, so a CBTC or USDCx taker
  gets a separate holding by receiving that token in a second transfer. Against an older gateway
  that refuses only when the maker records the trade, `make` names the taker's party and the
  fee; the taker runs `splitForFee(tokenId, feeAmount)` and the maker runs `make()` again.

A swap an earlier client opened as HTLC is refused the same way, and so is an order placed
without `dvp: true`: the order's own choice decides the mechanic, so place Canton↔Canton orders
with `acct.swap.create` / `createForPair`, which ask for DvP.

```
maker (make)                          API / venue                          taker (take)
  │                                       │   POST /orders/{id}/accept          │
  │  GET  /htlc/dvp/instruments           │◄────────────────────────────────────│
  │  POST /htlc/proposals {dvp:true}  ───►│  draft: legs main, counter, fee     │
  │  sign dvpCreateProposal ─────────────►│  SwapProposal (maker's signature)   │
  │                                       │◄──────────── sign dvpAcceptProposal │
  │                                       │  venue: proposal → SwapTrade        │
  │                                       │◄─ sign dvpAllocateLeg (counter+fee) │
  │  sign dvpAllocateLeg (main) ─────────►│  all legs allocated                 │
  │                                       │  venue: SwapTrade_Settle (1 tx)     │
  │  GET /htlc/swaps/{id}/full … dvp_settled                    … dvp_settled │
```

Each `sign …` is `POST /canton-wallet/htlc/prepare-command` with `{ operationType, params: {
swapId } }`, a check of every prepared transaction the API returns, the account's signature
over each one's hash (the same signer as every other ceremony), and
`POST /canton-wallet/htlc/submit-signed`. The account names the swap and nothing else.

**Every DvP step is read before it is signed.** (So is the fee split's send, unless the caller
allows it blind — see above.) The signature covers the hash of a prepared transaction, so
before the key is used the account takes the transaction's bytes (`preparedTransactions[]`),
recomputes the hash from them with Canton's hashing scheme v2 (`@cancore/wallet`'s port, 0.4.18 or later)
and refuses on any difference. It then walks the whole decoded tree, not just its command:

- every node is reachable from the one command, and none is rolled back;
- the proposal steps run Cancore's own swap package, pinned by package name AND package id
  (`DEFAULT_TRUSTED_PACKAGES`; add ids with `trustedPackages`) — a name alone is not trusted,
  since anyone can upload a package under any name — and are exactly their own shape (one
  create; one approval that recreates the proposal);
- an allocation's trust anchor is the instrument admin, not a package id: the registries (the
  DSO for CC, the Digital Asset utility for registry tokens) upgrade their packages on their own
  schedule. The allocation goes through the token standard's `AllocationFactory` interface,
  pinned by its package id, on a factory that is disclosed with the transaction, of the same
  template (package name, module, entity; under a Daml upgrade it may run a newer package id
  than it was created with) and signed by the instrument admin. The admin is pinned in the SDK
  per network and instrument (`DEFAULT_INSTRUMENT_ADMINS`: the DSO party for CC; the CBTC,
  USDCx and HECTO registrars), and the one the stand's `GET /htlc/dvp/instruments` names must
  be on that network's list, or the trade is refused before anything is recorded. The network
  comes from `baseUrl` for the Cancore API hosts (`API_NETWORKS`) or from the `network` option;
  an unknown host without it trusts no admin. A token not listed for the network is added with
  `instrumentAdmins` (added to the defaults, never replacing them). CC on testnet has no pinned
  admin yet: pass the testnet DSO party there;
- a contract the signer signs must look like its own holding (an `owner` that is the signer and
  an amount) or be the allocation record of exactly this leg (executor, trade, sender, receiver,
  amount and instrument as checked), and a choice it acts in must be the factory's, one on its
  own holding, or one on a contract the instrument admin signed. This is a check of shape, not of
  template: a contract shaped like a holding passes it whatever its code;
- in an allocation, no node may create a holding owned by anyone but this account; what is
  locked is at most the leg's amount, of the leg's instrument and nothing else; every holding spent is this account's and disclosed; no
  more of an instrument is spent than the leg locks; and no party appears in any created
  contract, choice argument, or the signatories, stakeholders, actors or choice observers of
  any node, but this account, the venue, the leg's receiver and the registry's own parties
  (the factory's signatories and stakeholders) — a transfer, lock or instruction for anyone
  else is refused. Only a read that changes nothing (a fetch, or a non-consuming choice with
  only such reads below it) in which this account does not act may run on a contract whose
  signatories or stakeholders name another party, a registry's credential issuer say;
- every exercise and fetch names a contract the transaction discloses or creates, and runs
  under that contract's template, signatories and stakeholders: the ledger holds a choice to
  what its node says, so a node that names other signers than its disclosed contract is refused;
- every deadline in it (the proposal's expiry, the allocation's `allocateBefore` and
  `settleBefore`) lies between now (less five minutes of clock skew) and
  `maxSettlementWindowMs` ahead (default 3 hours), and `requestedAt` within that window before
  now: the API cannot keep the account's funds locked for longer.

**What this guarantees, and what it still trusts.** Against a dishonest or compromised API, the
account signs only: the proposal and approval of exactly the order's trade (its amounts,
instruments, parties, the venue, and a fee no higher than the ceiling), and allocations that,
as far as the transaction shows, lock at most each leg's amount for this trade's executor, under
a factory its pinned instrument admin signed, with no holding leaving the account in that
transaction and no deadline beyond the window.

What it trusts is each listed instrument admin, and with more than its token. The allocation
record the account signs is executed later (`Allocation_ExecuteTransfer`, triggered by the
executor) by the admin's code with the sender's authority, and the admin's code also runs the
allocation itself. Checking the transaction cannot bound that code: an honest admin's
participants re-run it and refuse anything else, but a dishonest admin on the list could act
with the account's authority. Trade only tokens whose registry you trust that far, and add
admins with `instrumentAdmins` only on the same terms.

It then holds the command to the trade it agreed to, read from the order,
`GET /htlc/dvp/instruments` (each instrument's admin) and `GET /htlc/fee-config?orderId=` (fee
rate, fee receiver and venue of the order's own pool, fixed at accept: a partner order pays the
partner fee party, a retail order the retail one), never from the swap row: the transaction acts as this account only, is
the one command the step is made of, and every leg in it is the order's main leg, the counter
leg, or a platform fee within the published rate, with the counter leg and the fee adding up
to the order's `targetAmount`. An allocation must hand settlement to the venue and name this
trade. Anything else, a transaction it cannot decode included, is a `CeremonyError` at the
`prepare` stage and nothing is signed.

The fee is held to a ceiling the API cannot move: `maxFeeRate`, default `'0.015'` (1.5%, this
SDK's default ceiling). A stand that publishes a higher rate is refused — by `make` before the
trade is recorded, by `take` before it signs. The fee receiver is pinned like the admins: the
party the API names for the order's pool must be one of Cancore's fee parties for the network
(`DEFAULT_FEE_RECIPIENTS`: `cancore-fee-retail`, `-partner` and `-auto`), so the API can choose
among Cancore's pools but never pay a third party. `feeRecipientPartyId` adds parties to that
list, never replacing it. A backend older than the per-order fee configuration ignores `orderId`
and answers its only (retail) pool. Pin from your own configuration, too: `venuePartyId` (the
venue every allocation must hand settlement to).

What the account signs:

| Step | Who | What the signature authorises |
| --- | --- | --- |
| `dvpCreateProposal` | maker | the trade proposal with every leg's terms, approved by the maker |
| `dvpAcceptProposal` | taker | the taker's approval of those terms |
| `dvpAllocateLeg` | taker, then maker | one allocation per leg it sends, each locking the leg's holdings for the venue to settle; the taker signs two, its leg and the platform fee |

The platform fee is a third leg carved out of the leg delivering to the maker (the same rate as
HTLC), so the taker's outflow is the order's `targetAmount` and the maker receives it net of
the fee. The taker funds first and the maker last, so neither side hands the other a free
option. The venue settles once every leg is funded. Proceeds land with the settle itself, so
`delivery` is always `'direct'` and nothing is left to accept. A trade nobody funds in time
ends `dvp_expired`, a `SettleError` on both sides.

**Who releases a funded leg that never settles.** The taker funds first, so a maker that never
funds leaves the taker's allocations (its leg and the fee) locked. They stay locked until the
trade's settle deadline; a few minutes after it the venue's recovery aborts the trade
(`SwapTrade_Abort`), which cancels every allocation still live in the same transaction, and
the swap reads `dvp_expired`. The `SettleError` the taker gets says which happened: released,
or still locked. If recovery could not release them (the abort was refused, or the trade was
already gone), they are still locked, and the venue cannot sign for a self-custody account: the
`SettleError` has `withdrawable: true` and `await acct.withdrawAllocation(swapId)` releases them
with this account's own signature (`GET /htlc/swaps/{id}/full` flags each such leg
`userActionRequired: 'withdraw_allocation'`). Each withdraw is read before it is signed: the
transaction must consume only this account's own allocation of this trade (signed by the
instrument admin, settled by the venue) and the holding that allocation locks, return exactly that
amount to this account unlocked, and involve no party outside the trade. It is held to the trade
alone, not to the stand's current fee policy or its instrument list: a fee change, or a pair switched
off, after the trade cannot keep it locked (the instrument's admin comes from the allocation and is
held to this SDK's pinned list).
Pass `{ autoWithdraw: true }` to `make` / `take` to have this done before the `SettleError` is
thrown (the same error, with what happened in `error.withdrawal`); by default nothing is signed that was not asked for. A trade that is not yet
`dvp_expired` is refused: the venue settles or aborts a live one. A `take` whose own deadline
runs out first says the allocations stay locked until the venue releases them.
`make` and `take` resume: an order whose trade exists picks up at the first step not yet
done. `timeoutHours` only fills the proposal request's required field (one the stand offers,
by default the shortest of at least 15 minutes); the trade's windows are the venue's.

**What it retries, and what it does not.** A submit is never re-sent blindly: the only
retries are the ones the API says are safe. Every decision is taken on the refusal's
`errorCode`, in one place (`refusalOf`):

| `errorCode` | What the account does |
| --- | --- |
| `202 { status: "pending" }` (not an error) | polls `GET /wallet/operations/{operationId}` until committed / rejected, then reports that outcome — never a success before |
| `SUBMISSION_TIMEOUT_RETRYABLE` | resubmits the same signatures (up to twice) — never prepares again; Canton deduplicates on the command id |
| `PREPARED_SUBMISSION_EXPIRED` | prepares and signs again, once — only where that is safe (the DvP steps of `make` / `take`) |
| `DVP_NOT_ALLOWED` | a `SettleError` wherever it comes (placing, taking, recording the trade): DvP is not open to this account on this stand |
| `DVP_FEE_HOLDING_REQUIRED` | a `SettleError` saying who must split its balance: at `take`, this account (`splitForFee`, then `take()` again); at `make`, the taker (then `make()` again). With `autoSplitForFee: true`, `take` splits the fee off itself (CC, the send verified from its bytes, or blind with `allowUnverifiedSplit`) and takes once more |
| `DVP_FEE_BALANCE_INSUFFICIENT` | surfaces it, and never splits again: the balance cannot cover the leg and the fee even with a fee holding of its own — top up |
| `ACCOUNT_STOPPED` | surfaces it: the owner stopped this bot account, and no order is made or taken until the owner resumes it |
| `ACCOUNT_NOT_FOUND` (at sign-in) | asks for a new challenge up to twice more, 1 s then 2 s apart. The gateway answers an existing key with this 404 when its challenge is slow (a known gateway issue), most often right after sign-up; three in a row surfaces it |
| anything else | surfaces it |

A gateway that sends no code for the first two (mainnet, until the error-code registry ships there) is
read by the text of its message instead. Mainnet already sends `ACCOUNT_NOT_FOUND` as a code. What surfaces is a `CeremonyError` (with what the
prepare had said, and the refusal's `errorCode` when it carried one) or a `SettleError` (with
the last state seen).

Canton↔Canton orders only: an EVM leg is locked by an EVM key, which is not this signer, so
`make` / `take` refuse an order with one before anything is signed.

### Running a market maker with serve()

`make` / `take` settle one order and return. A partner that places orders all day runs one loop
instead, and only ever places orders:

```ts
import { io } from 'socket.io-client';

const socket = io(`${baseUrl}/presence`, {
  // A function, so every reconnect signs in with a fresh token. A failed sign-in still answers
  // (without a token, so the gateway refuses it) rather than leaving an unhandled rejection.
  auth: (cb) => void acct.session.token().then((token) => cb({ token }), () => cb({})),
  transports: ['websocket'],
});
// socket.io never retries a refused handshake; the poll carries on, and this tries again.
socket.on('connect_error', () => {
  if (!socket.active) setTimeout(() => socket.connect(), 60_000);
});

const loop = acct.serve({
  socket,                      // optional: without it the poll alone drives the trades
  onEvent: (e) => log(e.type, e.type === 'accepted' ? e.transfer.contractId : e.orderId, e),
});

await acct.swap.createForPair({ tradingPairId, sourceAmount: '100', targetAmount: '20' });
// …place as many as you like; serve() settles each one once it is taken.

loop.take(someoneElsesOrderId);   // optional: take an open order and settle the taker side too
process.on('SIGTERM', () => loop.stop().then(() => process.exit(0)));
```

What it does for every Canton↔Canton DvP order of this account:

| The order is | serve() |
| --- | --- |
| this account's, still open | waits — the take is announced by an event or found by the next poll |
| this account's, taken | `make(orderId)`: records the trade, signs the proposal, funds after the taker, waits for the settle → `settled` |
| taken by this account (or queued with `loop.take`) | `take(orderId)`: accepts if still open, approves, funds → `settled` |
| ended `dvp_expired` with this account's allocation still locked | `expired` (once per swap per loop, also when found by the poll after a restart); with `autoWithdraw`, `withdrawAllocation(swapId)` first → `expired` carrying `withdrawal`, then `withdrawn` |

Both sides resume from whatever step the trade is at, so a restart of the process loses nothing.
Every signature goes through the same path as `make` / `take`: the transaction read and held to
the order before the key signs it.

**When it looks.** Each realtime event names an order: `order:updated` for an order of this
account (the feed reaches every client; others are ignored) and `swap:updated` (sent only to the
order's two users). Without a socket, or when an event is lost, the reconcile poll — every
`reconcileMs`, default 30 s — lists this account's orders in `accepted` / `swap_created` and its
`dvp_expired` swaps, and looks at each. Expired swaps stay listed after they are cleaned up, so
each poll reads the newest page of them plus one older page in turn, wrapping at the end: every
expired swap is looked at again within (its count / 100) polls. Nothing depends on an event arriving.

**One handler per order.** An order is worked on by one handler at a time: a second event while
it runs schedules one re-run after it, never a second handler, so a step is never prepared or
signed twice. `make` / `take` called directly for an order this account is already settling
(by serve or by another call) join that run and resolve or reject with it: the run keeps **its
own** options — `autoWithdraw` (serve's is on), `deadlineMs`, and its signal, so stopping serve
rejects the joiner too. The joiner's own `signal` only ends the joiner's wait; the run goes on.
`make` and `take` of one order share that run. `concurrency` (default 4) bounds the work, not the
trades: at most that many orders are being looked at or have a step being signed at once. A trade
waiting on its counterparty or the venue holds no slot, so a newly taken order gets its proposal
at once however many trades are waiting. Looks at the expired swaps the poll lists (a restart over a
long history queues hundreds) wait in a lane of their own: a released slot goes to a live trade
first, except every fourth, which goes to that backlog. A live trade's next signature waits at most
for the looks already holding a slot (one may be signing a withdraw) and one backlog look in four,
never for the whole backlog; and live load never keeps a locked expired allocation from its withdraw.

**Errors are events.** serve() never throws. A failure is an `error` event with its `orderId`,
and the order is looked at again on the next poll; one order failing does not stop the others.
An `onEvent` listener that throws is ignored.

| Event | Carries |
| --- | --- |
| `settled` | `orderId`, `swapId`, `settled` (what `make` / `take` resolve) |
| `expired` | `orderId`, `swapId`, `error` (the `SettleError`, or an `Error` when the poll found it), `withdrawal` when it ran |
| `withdrawn` | `orderId`, `swapId`, `withdrawal` — this account's legs released with its own signature |
| `accepted` | `transfer` — an incoming transfer accepted (with `acceptIncoming`) |
| `error` | `orderId?`, `swapId?`, `error` |

| Option | Default | |
| --- | --- | --- |
| `socket` | none | a connected `/presence` socket, signed in as this account |
| `reconcileMs` | 30 000 | the safety-net poll |
| `concurrency` | 4 | orders being looked at, or with a step being signed, at once; waiting trades hold no slot |
| `autoWithdraw` | **true** | release this account's allocation of an expired trade. On by default here, off for `make` / `take`: nobody watches a serve loop, and funds left locked are what it exists to prevent. Pass `false` to only be told (`expired`) |
| `acceptIncoming` | false | `true`, or a filter: accept incoming transfers (registry-token deliveries, cashback payouts) on every poll |
| `autoSplitForFee` | true | as for `take`, for orders taken through `loop.take` |
| `allowUnverifiedSplit` | false | as for `take`, for orders taken through `loop.take` |
| `deadlineMs`, `timeoutHours`, `maxFeeRate`… | as `make` / `take` | passed through; an order whose wait runs out is an `error`, then picked up again |
| `signal` | none | an `AbortSignal` that stops the loop like `stop()` |

**Stopping.** After `stop()` no new step is signed: the abort is checked before each step
(taking the order, recording the trade, each signature, a withdraw) and in every wait, never
between a step's signing and its submit. A step already under way is signed and submitted, and
`stop()` resolves once it is; a waiting trade stops within one poll interval (`pollMs`, 5 s by default). A stopped trade is resumed by the next
`serve()` (or `make` / `take`). `make` / `take` take the same `signal` option, with the same rule.

What serve() does not do: place or price orders (that is your strategy), settle an order with an
EVM leg or one placed without `dvp: true` (it leaves them alone), or keep its memory across a
restart — a new loop simply looks at the account's orders again.

### Test funds on dev

`acct.faucet()` asks the dev stand's faucet for test CC for this account's party. It signs the
faucet terms with the account key and posts `POST /faucet/request` with
`{ agreementSignature, agreementTimestamp }`. The signed text is
`CANCORE_FAUCET_TERMS_OF_SERVICE_V1:<partyId>:<agreementTimestamp>`, where the timestamp is epoch
milliseconds, and the signature is the `signMessage` hex. The faucet pays the party in the
session's JWT, so run `onboard()` first. Today it pays 1,000 CC per party once every 48 hours.
It answers `429` while the party is cooling down and `503` when the pool is empty or paused.
The faucet pays CC only. Only dev runs one: testnet and mainnet answer `503`.

## `@cancore/client/realtime`

`track` polls. The gateway also pushes every order change over Socket.IO, and this entry
reads that feed — without adding a dependency. The socket is injected exactly the way
`request` is, so `socket.io-client` stays on your side:

```ts
import { io } from 'socket.io-client';
import { orderUpdates, waitForOrder } from '@cancore/client/realtime';

const socket = io(`${baseUrl}/presence`, { auth: { token }, transports: ['websocket'] });

const stop = orderUpdates(socket, (order) => console.log(order.id, order.status));
const settled = await waitForOrder(socket, orderId);   // resolves on the first terminal update
stop();
```

| Export | What it is |
| --- | --- |
| `orderUpdates(socket, handler)` | every order update the venue broadcasts; returns the unsubscribe |
| `waitForOrder(socket, id, options?)` | resolves on the first update for `id` that is terminal |
| `ORDER_UPDATED_EVENT` | the event name, `order:updated` |
| `SocketLike` | the two methods this entry uses — `socket.io-client`'s `Socket` satisfies it, and a test compiles that claim rather than asserting it in prose |
| `OrderWaitTimeoutError` | `waitForOrder` gave up; `last` is the most recent update it saw, if any |

Nothing is added to your install: `socket.io-client` is not a dependency of this package,
runtime or peer — `SocketLike` is two methods, so a stub or another Socket.IO build does
just as well.

`/presence` is the namespace and `auth.token` is the credential — the handshake is rejected
without it. There is no join message to send: the gateway verifies the token and puts the
socket in that user's room itself.

**The feed is not filtered for you.** `order:updated` goes to every connected client, so
orders you have nothing to do with arrive too — `waitForOrder` filters by id, `orderUpdates`
hands you everything. The payload is the same `Order` the REST API returns, minus the
counterparties' `ethAddress`/`tronAddress`, which the broadcast strips.

`waitForOrder` takes `{ isTerminal?, timeoutMs?, signal? }`, gives up after 15 minutes like
`track`, and — unlike `track`, which always holds an order it just fetched — **rejects** on
abort rather than resolving, with the signal's own reason. An order that was already
terminal before you subscribed sends no further update; `swap.get(id)` answers that, this
waits for a transition.

If a custom `isTerminal` predicate throws, the wait rejects with that same reason and
releases its subscription and timer. Other waits on the socket continue normally.

The event name and the payload fields this entry reads are pinned in
`contract/realtime-events.contract.json` with the backend file:line each came from, and a
test holds them to `spec/openapi.json`.

## `@cancore/client/bridge`

| Method | Route | For |
| --- | --- | --- |
| `limits()` | `GET /canton-wallet/bridge/limits` | `{ minBurnAmount, maxBurnAmount }` |
| `history(query?)` | `GET /canton-wallet/bridge/history` | your bridge operations, paginated |
| `checkOnboarding()` | `POST …/check-onboarding` | has this party accepted the bridge agreement? |
| `estimateCost({ operation, amount })` | `POST …/estimate-cost` | fee, traffic cost and the recommended CC to hold |
| `mint(input)` / `burn(input)` | `POST …/mint`, `POST …/burn` | **custodial** — the backend signs |
| `prepareInteractive(input)` | `POST …/prepare-interactive` | **self-custody**, step one: a hash to sign |
| `submitInteractive({ submissionKey, signature })` | `POST …/submit-interactive` | step two: the signature over it |
| `executeInteractive(input, sign)` | both | with your signer between them |
| `registerDeposit({ amount, evmTxHash, sourceChainId })` | `POST …/history/pending-deposit` | **every party**: the EVM deposit as a PENDING mint, right after it confirms |
| `depositAttestation({ amount? })` | `POST …/deposit-attestation` | the DepositAttestation to claim, read on our participant |
| `buildLoopCommand({ operationType, params })` | `POST …/loop-command` | **Loop wallet**, step one: the command the wallet submits |
| `reportLoopResult(result)` | `POST …/loop-result` | step two: what the wallet answered |
| `executeLoop(input, submit, checks?)` | both | with your Loop submitter between them |

**Which path.** It follows where the party is hosted and who holds its key:

| Party | Mint and burn |
| --- | --- |
| custodial (the backend holds the key) | `mint` / `burn` |
| self-custody on our participant | `executeInteractive` |
| Loop wallet (hosted on Loop's participant) | `executeLoop` |

```ts
import { signPreparedHashBase64 } from '@cancore/wallet/operations';

await cancore.bridge.executeInteractive(
  { operation: 'burn', amount: '10', ethRecipient: '0x…' },
  (hash) => signPreparedHashBase64(signer, hash),
);
```

The signer sees a base64 hash and returns a base64 signature. That is the whole exchange —
the key it uses never crosses into this package.

**Two calls keep history and monitoring true.** Call `registerDeposit` as soon as the EVM
deposit confirms, whatever the party. For a Loop party, report the wallet's answer: our
participant cannot see a Loop party's transactions, so the report is the only thing that closes
its bridge row. Skip either and the deposit stays PENDING in the user's history and in our
monitoring forever, minted or not. `executeLoop` sends the report for you, after a failed submit
too.

**Loop.** Our participant cannot read a Loop party's contracts, so `checkOnboarding` and
`depositAttestation` answer "not found" for it. Read the agreement, the DepositAttestation (mint)
and the USDCx holdings (burn) from the Loop wallet and pass their contract ids:

```ts
await cancore.bridge.registerDeposit({ amount: '25', evmTxHash, sourceChainId: '1' });
// …the bridge operator attests the deposit on Canton; the Loop wallet lists the attestation…

const minted = await cancore.bridge.executeLoop(
  { operationType: 'bridgeMint', params: { agreementCid, attestationCid, amount: '25', evmTxHash, sourceChainId: '1' } },
  (command) => provider.submitAndWaitForTransaction(command, { message: 'Mint USDCx' }),
  { landed, isCancelled },
);
// History now shows the deposit as SUCCESS. minted.transactionId is the Canton update id,
// absent when the wallet rejected the submit and `landed` found it committed.
```

A burn passes `{ agreementCid, holdingCids, amount, ethRecipient, destinationChainId }`.
`evmTxHash` and `amount` are what the report finds the deposit's row by.

The submit's outcome is reported either way; a failed submit is then thrown as it was. Two
answers of the wallet are not what they look like, and only a reader of the wallet can tell, so
the third argument asks you:

- **`isCancelled(err)`**: the user closed or rejected the request, and nothing reached the
  ledger. It is thrown without a report, so history gains no FAILED row for it.
- **`landed(input)`**: the Loop SDK can reject a transaction that committed. Reported as a
  failure, a mint's deposit would stay PENDING for good (a failed claim leaves the row open) and
  a burn that went through would be recorded FAILED. When `landed` answers true, the submit is
  reported as a success, without a `transactionId`, and `executeLoop` resolves.

Both, the way our web app reads a Loop wallet:

```ts
import type { LoopCommandInput } from '@cancore/client';

// The Loop SDK's cancel errors do not set `name`, so the message decides.
const isCancelled = (err: unknown) =>
  err instanceof Error && /RejectRequestError|rejected by the wallet|request rejected|window was closed|popup/i.test(`${err.name} ${err.message}`);

// The contract the operation consumes is gone: it landed. The wallet's list trails the ledger,
// so ask a few times. An empty, unreadable or ambiguous list proves nothing (the party holds its
// agreement): the answer's shape is undocumented, so only a lone array is taken as the list.
const landed = async ({ params }: LoopCommandInput) => {
  const consumed = params.attestationCid ?? params.holdingCids?.[0];
  for (let attempt = 0; consumed && attempt < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const raw = await provider.getActiveContracts({}).catch(() => null);
    const arrays = Array.isArray(raw) ? [raw] : Object.values(raw ?? {}).filter(Array.isArray);
    const listed: unknown[] = arrays.length === 1 ? (arrays[0] ?? []) : [];
    if (listed.length > 0 && !JSON.stringify(listed).includes(consumed)) return true;
  }
  return false;
};
```

A `LoopReportError` means the wallet answered but history did not take the report: its `result`
says whether the transaction went through, and a mint or burn that went through must not be
submitted again. Sending `result` again with `reportLoopResult` is safe when
`result.transactionId` is set (the backend dedups by it), or when `cause` is a
`CancoreApiError` with a 4xx status (refused before anything was written). Otherwise the first
report may have been recorded, and a second one is not deduplicated: a mint's success can close
another PENDING deposit of the same amount or add a second SUCCESS row, and a burn gets a second
row. Read `history()` first.

## Errors

Every non-2xx answer is one `CancoreApiError` with `status`, `method`, `path` and the parsed
`body`, and a message that keeps the server's own words:
`POST /orders → 400: sourceAmount must be positive`. A cap or a validation message reads as
guidance, not as a transport failure.

A refusal the gateway has a name for also carries it: `err.errorCode` is one of `SdkErrorCode`,
the closed registry the gateway publishes as an enum in its OpenAPI document (`SDK_ERROR_CODES`
is that list, generated by `npm run spec:refresh`, never typed by hand). It reads `errorCode` from
the body and falls back to `code`, which a gateway older than the registry sends alone; a body
with neither, or with a code this version does not know, leaves it `undefined`
(`sdkErrorCodeOf(body)` is the same rule, for a body you hold elsewhere). Switch on it
exhaustively and the compiler tells you the day a new code is published:

```ts
import { CancoreApiError, isSdkError, type SdkErrorCode } from '@cancore/client';

const assertNever = (code: never): never => {
  throw new Error(`Unhandled SdkErrorCode: ${String(code)}`);
};

function say(code: SdkErrorCode): string {
  switch (code) {
    case 'KEY_IN_USE':
      return 'This key already belongs to another account.';
    case 'MAINTENANCE_MODE':
      return 'The venue is under maintenance.';
    case 'NOT_ELIGIBLE':
    case 'MIGRATION_REQUIRED':
      // …one `case` per code, grouped where the answer is the same…
      return 'Not available for this account.';
    default:
      return assertNever(code); // fails `tsc` until every code has a branch
  }
}

try {
  await cancore.swap.createForPair(input);
} catch (err) {
  if (isSdkError(err, 'KEY_IN_USE')) { /* err.errorCode is narrowed to 'KEY_IN_USE' */ }
  const code = err instanceof CancoreApiError ? err.errorCode : undefined;
  if (code === undefined) throw err; // no code, or one from a newer gateway: surface it as it is
  console.error(say(code));
}
```

`errorCode` needs a gateway that publishes the registry: backend
[#1907](https://github.com/Cancore-io/backend/pull/1907). On an older one it is
`undefined` for every body that has no `code`, and the self-custody account falls back to the text
of the message for the six swap refusals it acts on.

## Which API this was written against

`spec/openapi.json` is a snapshot of the gateway's OpenAPI document. A test drives every
client method against a recording transport and checks that each route it *actually* calls
exists in the document with that method, and that every request field the client sends —
and every response field it types — is a field the DTO has. `npm run spec:refresh` pulls a
fresh document; a red test after that is the API having moved.

The pool-trade routes (`/auto-trader/*`) are in that document with their fields, and are
checked like every other route: `ListPairsQuery`, `Pair`, `Quote` and `Executed` are held to
`PairListItemDto`, `QuoteResultDto` and `ExecuteResultDto`.

`SDK_ERROR_CODES` and `SdkErrorCode` come from the same document. `npm run spec:refresh`
writes `src/sdk-error-codes.ts` from its `SdkErrorCode` enum (and fails on a document without
one), and a test compares the two.

The device-flow routes are in the document only in part. `requestGrant`'s body and the
limits are checked like every other request type, but the document types neither the poll
body nor either answer, so those shapes in `./auth` are written from what the service
returns. The same kind of test pins that gap.

The snapshot is a test fixture and is not published: `files` is `dist`, `README.md` and
`LICENSE`, so the document growing — it covers the whole venue now, operator routes
included — costs the install nothing. A route existing in it is not a reason for this
client to wrap it, and a test holds the client off the operator surface.

## Using the pieces

```ts
import { swap } from '@cancore/client/swap';            // just the exchange
import { bridge } from '@cancore/client/bridge';        // just the bridge
import { orderUpdates } from '@cancore/client/realtime'; // just the push feed
import { requestGrant } from '@cancore/client/auth';    // just the grant request
import { createHttp } from '@cancore/client';           // the seam, for a route this client lacks
```

Full documentation: <https://docs.cancore.io/sdk/client>

## License

Apache-2.0.
