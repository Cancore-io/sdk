/**
 * `createFiller` and the public surface of sdk.md §3.6.
 *
 * This is the skeleton: configuration, validation of what is injected, hook
 * registration, and the methods with their final signatures. The protocol
 * behind each method lands in its own task, named in its `NotImplementedError`.
 */
import type { DecString, Hex, TicketIssued, TicketOffer } from '@cancore/contracts';
import { isEvmChainId, type EvmChainId } from './chains';
import { FillerChains, type ChainConfig } from './chain';
import { TicketVerifier, type EscrowVerification } from './tickets/checks';
import { DEFAULT_OFFER_REPLY_MARGIN_MS, TicketDesk, type TicketOfferHook } from './tickets/desk';
import { FillerConfigError, FillerStoppedError, NotImplementedError } from './errors';
import { Executor, type DeliveryOptions } from './delivery/executor';
import { DEFAULT_SETTLEMENT, Settler, type SettleCheck, type SettlementOptions } from './settlement/settler';
import { FillerProtocolClient, DEFAULT_REST_POLL_INTERVAL_MS } from './protocol/client';
import { MinInputCache, routerMinInputSource } from './min-input-cache';
import { createSealer } from './protocol/envelope';
import { GatewayRest } from './protocol/rest';
import {
  DEFAULT_RECONCILE_LOOKBACK_MS,
  DEFAULT_RECONFIRM_MARGIN_S,
  QuoteDesk,
  type FillerQuoteRequest,
  type FillerReconfirm,
} from './quotes';
import type { ReconfirmDecision } from './price-moved';
import {
  DEFAULT_HEARTBEAT_MISSES,
  DEFAULT_LOGIN_TIMEOUT_MS,
  DEFAULT_MAX_MESSAGE_AGE_MS,
  DEFAULT_RECONNECT,
  GatewaySession,
  type ReconnectPolicy,
} from './protocol/session';
import { noopEventSink, type EventSink } from './events';
import { isOwnParty } from './canton/checks';
import { registriesProblem, type CantonTransferFactory } from './canton/factories';
import { CantonOperations, type CantonPartySigner } from './canton/operations';
import type { CantonLedger } from './ledger';
import type { EvmRpcMap } from './rpc';
import { silentLogger, systemClock, stoppableClock, type Clock, type HttpFetch, type Logger, type WebSocketFactory } from './runtime';
import type { FillSigner, QuoteSigner } from './signer';
import type { FillerStore } from './store';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface FillerConfig {
  /** `wss://<filler-gateway host>/v1`; REST fallback is on the same host. `ws://` only for a local stand. */
  gatewayUrl: string;
  /** The filler's id at filler-gateway, `^[a-z0-9][a-z0-9-]{0,62}$` (protocol §3.1). */
  fillerId: string;
  /**
   * The pinned filler-gateway address that signs every filler-gateway → filler
   * frame (`GatewayMessage`). Release data: `FILLER_GATEWAYS[env].gateway` in
   * `@cancore/contracts`.
   */
  gatewaySigner: Hex;
  /** Cancore ticket signers (`FILLER_GATEWAYS[env].ticketSigners`); a ticket by anyone else is declined. */
  ticketSigners: readonly Hex[];
  /** Quote key, the message key: `FillerAuth`, `FillerQuote`, `TicketIntent`, `TicketReceipt` and `msgSig` of every message. Must be a different key from every fill key (N-6). */
  quoteSigner: QuoteSigner;
  /** Fill key per EVM chain the filler delivers on or settles on. */
  fillSigners: { readonly [chain: EvmChainId]: FillSigner };
  /** RPC endpoints per EVM chain, in order of preference; every chain in `chains` needs at least one. */
  rpc: EvmRpcMap;
  /**
   * Every EVM chain the filler reads — where it delivers, where it settles,
   * whose escrows it checks: the pinned router and the read policy. Every
   * chain in `fillSigners` needs an entry. Router addresses come only from
   * here, never from filler-gateway.
   */
  chains: { readonly [chain: EvmChainId]: ChainConfig };
  /** Ticket timing the SDK holds filler-gateway to. No defaults (CAN-1720). */
  tickets: TicketPolicy;
  /** The filler's own Canton participant; required only for Canton routes. */
  ledger?: CantonLedger;
  /**
   * The filler's Canton party (protocol §3.19, operator decision T-1): Cancore's
   * backend prepares each party operation over filler-gateway, the SDK checks it
   * and the party key signs. Required for a Canton destination (CAN-1867) and a
   * Canton source (CAN-1863).
   */
  canton?: CantonConfig;
  /** All filler state (sdk.md S16). The filler node passes its Postgres store. */
  store: FillerStore;
  /** Connections to filler-gateway. Required: Node 20 has no global `WebSocket`. */
  webSocket: WebSocketFactory;
  /** Defaults to the global `fetch`. */
  fetch?: HttpFetch;
  /** Defaults to the system clock. */
  clock?: Clock;
  /** Defaults to a logger that drops everything. */
  logger?: Logger;
  /** Defaults to a sink that drops everything. */
  events?: EventSink;
  /**
   * This replica's identity, the owner of the nonce leases it takes. Unique per
   * running process; defaults to a random UUID.
   */
  instanceId?: string;
  /** Transport tuning. The defaults suit production; tests shorten them. */
  transport?: TransportOptions;
  /** Delivery: fees, replacement, nonce leases, router allowances, the amount sent. The defaults suit production. */
  delivery?: DeliveryOptions;
  /** Settlement: the attestation pull cadence and the alert margin before `refundAfter`. The defaults suit production. */
  settlement?: SettlementOptions;
}

export interface CantonConfig {
  /** The party, `<hint>::<fingerprint>`: in the namespace of `partySigner`'s key. */
  party: string;
  /** Holds the party's Ed25519 key; the SDK never sees it. */
  partySigner: CantonPartySigner;
  /** The Cancore participant the party is hosted on (`CANTON_PARTICIPANTS[env]`, release data), never taken from the backend. */
  participantUid: string;
  /** The filler's policy for a Canton destination; no defaults (CAN-1720). */
  destination: CantonDestinationPolicy;
  /**
   * The registries the party's operations are held to, by instrument admin —
   * transfers, deliveries, the committed give and the payout. Default
   * `CANTON_TRANSFER_FACTORIES` (the published registries); set it only for a
   * network with its own registrar, such as a test stand. Never from filler-gateway.
   */
  registries?: Readonly<Record<string, readonly CantonTransferFactory[]>>;
}

/** What `ChainConfig` holds for an EVM destination, for a Canton one. */
export interface CantonDestinationPolicy {
  /** `MIN_TICKET_TTL[canton]`, seconds (V-T3). */
  minTicketTtlSec: number;
  /** The filler's own proof window for Canton deliveries, seconds: attestation p99 + `settle` p99 + margin (V-E3). */
  requiredProofWindowSec: number;
  /** Time a `delivery.fill` needs end to end — prepare, check, sign, submit — seconds: a ticket with less left is refused (V-T3, T-29). */
  sendGuardSec: number;
}

export interface TicketPolicy {
  /** δ_issue, ms: a `ticket.issued` arriving later than `acceptBy` + this is declined `TICKET_ISSUED_LATE` (V-T4, protocol S-2, O-2). */
  deltaIssueMs: number;
  /** Time kept free before `acceptBy` to send the answer; a hook still silent then declines `OTHER` (T-21). Default 250 ms. */
  offerReplyMarginMs?: number;
}

/** Reconnect, heartbeat and fallback timing of the connection to filler-gateway. */
export interface TransportOptions {
  /** Exponential backoff with jitter between reconnects. Default 500 ms doubling to 30 s. */
  reconnect?: Partial<ReconnectPolicy>;
  /** Heartbeat intervals (`auth.ok.heartbeatIntervalMs`) without a frame before reconnecting. Default 3. */
  heartbeatMisses?: number;
  /** Time from the start of a connect (REST login included) to `auth.ok` before giving up on it; also bounds every REST login. Default 15 s. */
  loginTimeoutMs?: number;
  /** `GET /v1/filler/tickets` poll interval while disconnected. Default 2 s. */
  restPollIntervalMs?: number;
  /** How far a frame's `sentAt` may be from its arrival, and how long a frame id stays taken: set it to filler-gateway's `maxMessageAgeMs` (`GET /v1/gateway`, which the SDK does not read); a smaller one drops frames filler-gateway counts fresh. Default 30 s, filler-gateway's own. */
  maxMessageAgeMs?: number;
  /** Jitter source in `[0, 1)`. Default `Math.random`. */
  random?: () => number;
}

// ---------------------------------------------------------------------------
// Hooks — what the filler decides (plan §14a.4)
// ---------------------------------------------------------------------------

/** A firm price for a `quote.request`. */
export interface QuoteDecision {
  /** Output, destination base units. */
  amountOut: bigint | DecString;
  /** Unix seconds; how long the quote is firm. */
  validUntil: bigint | DecString;
}

/**
 * Prices a `quote.request`. `request.payout` is what the source router pays
 * for `inputAmount`, fee already taken (protocol §3.11). `null` skips it.
 */
export type QuoteRequestHook = (request: FillerQuoteRequest) => Promise<QuoteDecision | null>;

/**
 * Whether the filler stands behind `order.minReceived` for the opened order
 * (T-20; the price does not change). `reconfirm.payout` is the order's payout.
 * A refusal only because the price moved answers `{ decline: 'PRICE_MOVED',
 * midE18, shiftBps }` (protocol §3.5, T-19).
 */
export type ReconfirmHook = (reconfirm: FillerReconfirm) => Promise<ReconfirmDecision>;

export type { OfferDeclineReason, TicketOfferDecision, TicketOfferHook } from './tickets/desk';

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface SelfSettleResult { txHash: Hex }

/** sdk.md §3.6. V1: `reliability`, `capacityUsd`, `inFlightUsd` are informational. */
export interface FillerStatsSnapshot {
  won: number;
  delivered: number;
  noShow: number;
  reliability: number;
  capacityUsd: string;
  inFlightUsd: string;
}

// ---------------------------------------------------------------------------
// The filler
// ---------------------------------------------------------------------------

export interface Filler {
  /** The id this filler logs in with. */
  readonly fillerId: string;
  /** This replica's nonce-lease owner id. */
  readonly instanceId: string;
  onQuoteRequest(hook: QuoteRequestHook): void;
  onReconfirm(hook: ReconfirmHook): void;
  onTicketOffer(hook: TicketOfferHook): void;
  /**
   * Login over REST, then the WebSocket with the bearer token; heartbeat,
   * reconnect, REST fallback; reconciles from
   * the store and the chain, then quotes, takes tickets, fills and settles every
   * won fill on its own. Requires all three hooks.
   *
   * Resolves at the first `auth.ok`; until then the session keeps retrying
   * with backoff. Rejects with `UnsupportedVersionError` when filler-gateway
   * does not serve protocol v1 (no retry), and with `FillerStoppedError` when
   * `stop()` comes first. Calling it again returns the same promise.
   */
  start(): Promise<void>;
  /** Closes the session. In-flight work stays in the store for any replica to resume. */
  stop(): Promise<void>;
  /**
   * Settles one order now from the attestation set held for it, or pulled from
   * filler-gateway: verified, `eth_call` first, then sent from the source
   * chain's fill key. Rejects with `SettleError` naming why nothing was sent.
   */
  selfSettle(orderHash: Hex): Promise<SelfSettleResult>;
  /** `selfSettle` without sending: its checks, `eth_call` and a gas estimate; signs, sends and stores nothing (`Settler.checkSettle`). */
  checkSettle(orderHash: Hex): Promise<SettleCheck>;
  /**
   * The checks before a receipt (fillers.md §4.5) for an issued ticket whose
   * offer is in the store: own RPC, pinned routers. Runs automatically before
   * every `TicketReceipt`; never sends anything.
   */
  verifyEscrow(ticket: TicketIssued): Promise<EscrowVerification>;
  /** The Canton operations of the filler's party, over this filler's own login; undefined without `canton`. */
  readonly canton: CantonOperations | undefined;
  /**
   * A filler-gateway REST bearer valid for at least `TOKEN_MARGIN_MS` more, from the login the session shares; logs in when the held one is near expiry.
   * `rejected` is a bearer filler-gateway answered 401 to: it is forgotten if still held, so the call logs in again instead of handing it back until expiry.
   */
  restToken(rejected?: string): Promise<string>;
  stats(): Promise<FillerStatsSnapshot>;
}

const FILLER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function requireAddress(field: string, value: unknown): void {
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new FillerConfigError(field, 'expected a 0x-prefixed 20-byte address');
}

function requireMethods(field: string, value: unknown, methods: readonly string[]): void {
  if (!isObject(value)) throw new FillerConfigError(field, 'is required');
  for (const method of methods) {
    if (typeof value[method] !== 'function') throw new FillerConfigError(field, `must implement ${method}()`);
  }
}

function defaultInstanceId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof crypto?.randomUUID !== 'function') throw new FillerConfigError('instanceId', 'no global crypto.randomUUID; pass instanceId');
  return crypto.randomUUID();
}

function defaultFetch(): HttpFetch | undefined {
  const fetch = (globalThis as { fetch?: unknown }).fetch;
  return typeof fetch === 'function' ? (fetch as HttpFetch) : undefined;
}

/** Holds `config` to the rules above; throws `FillerConfigError` naming the first field at fault. */
function validate(config: FillerConfig): void {
  if (!isObject(config)) throw new FillerConfigError('config', 'is required');
  if (typeof config.gatewayUrl !== 'string' || !/^wss?:\/\/[^/]+/.test(config.gatewayUrl)) {
    throw new FillerConfigError('gatewayUrl', 'expected a ws:// or wss:// URL');
  }
  if (typeof config.fillerId !== 'string' || !FILLER_ID.test(config.fillerId)) {
    throw new FillerConfigError('fillerId', 'expected ^[a-z0-9][a-z0-9-]{0,62}$');
  }
  requireAddress('gatewaySigner', config.gatewaySigner);
  if (!Array.isArray(config.ticketSigners) || config.ticketSigners.length === 0) {
    throw new FillerConfigError('ticketSigners', 'expected at least one address');
  }
  config.ticketSigners.forEach((signer, i) => requireAddress(`ticketSigners[${i}]`, signer));

  requireMethods('quoteSigner', config.quoteSigner, ['signTypedData']);
  requireAddress('quoteSigner.address', config.quoteSigner.address);

  if (!isObject(config.fillSigners) || Object.keys(config.fillSigners).length === 0) {
    throw new FillerConfigError('fillSigners', 'expected a fill signer for at least one EVM chain');
  }
  if (!isObject(config.rpc)) throw new FillerConfigError('rpc', 'is required');
  validateChains(config);
  const quoteKey = config.quoteSigner.address.toLowerCase();
  for (const [chain, signer] of Object.entries(config.fillSigners)) {
    if (!isEvmChainId(chain)) throw new FillerConfigError(`fillSigners.${chain}`, 'key must be an eip155 CAIP-2 chain id');
    requireMethods(`fillSigners.${chain}`, signer, ['signTypedData', 'signTransaction']);
    requireAddress(`fillSigners.${chain}.address`, signer.address);
    if (signer.address.toLowerCase() === quoteKey) {
      throw new FillerConfigError(`fillSigners.${chain}`, 'the fill key must differ from the quote key (keys are separate by purpose)');
    }
    if (!config.chains[chain]) throw new FillerConfigError(`chains.${chain}`, 'every chain with a fill signer needs its router and read policy');
  }
  for (const [chain, endpoints] of Object.entries(config.rpc)) {
    if (!isEvmChainId(chain)) throw new FillerConfigError(`rpc.${chain}`, 'key must be an eip155 CAIP-2 chain id');
    (endpoints as readonly unknown[]).forEach((endpoint, i) => requireMethods(`rpc.${chain}[${i}]`, endpoint, ['request']));
  }

  if (!isObject(config.tickets)) throw new FillerConfigError('tickets', 'is required');
  if (typeof config.tickets.deltaIssueMs !== 'number' || !Number.isSafeInteger(config.tickets.deltaIssueMs) || config.tickets.deltaIssueMs < 0) {
    throw new FillerConfigError('tickets.deltaIssueMs', 'expected a non-negative integer (ms)');
  }
  const margin = config.tickets.offerReplyMarginMs;
  if (margin !== undefined && (typeof margin !== 'number' || !Number.isSafeInteger(margin) || margin < 0)) {
    throw new FillerConfigError('tickets.offerReplyMarginMs', 'expected a non-negative integer (ms)');
  }
  if (config.ledger !== undefined) requireMethods('ledger', config.ledger, ['activeContracts', 'exercise']);
  if (config.canton !== undefined) validateCanton(config.canton);
  requireMethods('store', config.store, ['now', 'withOrder', 'listOpenOrders', 'appendEvidence', 'getOverrides']);
  requireMethods('store.quotes', config.store.quotes, ['nextNonce', 'recordQuote', 'recordAck', 'listQuotes']);
  requireMethods('store.nonces', config.store.nonces, ['allocate', 'renew', 'recordTransaction', 'complete', 'claimExpired', 'listOpen']);

  if (typeof config.webSocket !== 'function') {
    throw new FillerConfigError('webSocket', 'a WebSocketFactory is required (Node 20 has no global WebSocket); see the README for a `ws` adapter');
  }
  if (config.fetch !== undefined && typeof config.fetch !== 'function') throw new FillerConfigError('fetch', 'expected a function');
  if (config.clock !== undefined) requireMethods('clock', config.clock, ['now', 'schedule']);
  if (config.logger !== undefined) requireMethods('logger', config.logger, ['debug', 'info', 'warn', 'error']);
  if (config.events !== undefined) requireMethods('events', config.events, ['emit']);
  if (config.instanceId !== undefined && (typeof config.instanceId !== 'string' || config.instanceId.length === 0)) {
    throw new FillerConfigError('instanceId', 'expected a non-empty string');
  }
  if (config.transport !== undefined) validateTransport(config.transport);
  if (config.delivery !== undefined) validateDelivery(config.delivery);
  if (config.settlement !== undefined) {
    if (!isObject(config.settlement as unknown)) throw new FillerConfigError('settlement', 'expected an object');
    for (const field of ['pullIntervalMs', 'alertBeforeRefundMs'] as const) {
      const value = config.settlement[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) throw new FillerConfigError(`settlement.${field}`, 'expected a positive integer (ms)');
    }
  }
}

function validateCanton(canton: CantonConfig): void {
  if (!isObject(canton as unknown)) throw new FillerConfigError('canton', 'expected an object');
  requireMethods('canton.partySigner', canton.partySigner, ['signHash']);
  const key = canton.partySigner.publicKey;
  if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new FillerConfigError('canton.partySigner.publicKey', 'expected a 32-byte Ed25519 public key, hex');
  if (!isOwnParty(canton.party, key)) throw new FillerConfigError('canton.party', 'expected <hint>::<fingerprint> of canton.partySigner.publicKey');
  if (typeof canton.participantUid !== 'string' || !canton.participantUid.includes('::')) throw new FillerConfigError('canton.participantUid', 'expected a Canton participant uid');
  if (!isObject(canton.destination as unknown)) throw new FillerConfigError('canton.destination', 'is required');
  for (const field of ['minTicketTtlSec', 'requiredProofWindowSec', 'sendGuardSec'] as const) {
    const value = canton.destination[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new FillerConfigError(`canton.destination.${field}`, 'expected a non-negative integer');
  }
  if (canton.registries !== undefined) {
    const problem = registriesProblem(canton.registries);
    if (problem) throw new FillerConfigError(`canton.registries${problem.split(':')[0]}`, problem.slice(problem.indexOf(':') + 1).trim());
  }
}

function validateDelivery(delivery: DeliveryOptions): void {
  if (!isObject(delivery as unknown)) throw new FillerConfigError('delivery', 'expected an object');
  const positive = (field: string, value: unknown, min = 1) => {
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)) {
      throw new FillerConfigError(`delivery.${field}`, `expected an integer ≥ ${min}`);
    }
  };
  positive('pollIntervalMs', delivery.pollIntervalMs);
  positive('replaceAfterMs', delivery.replaceAfterMs);
  positive('feeBumpPercent', delivery.feeBumpPercent, 10);
  positive('gasLimitMarginPercent', delivery.gasLimitMarginPercent, 0);
  positive('nonceLeaseTtlMs', delivery.nonceLeaseTtlMs);
  if (delivery.fillAmount !== undefined && typeof delivery.fillAmount !== 'function') throw new FillerConfigError('delivery.fillAmount', 'expected a function');
  for (const [chain, tokens] of Object.entries(delivery.approvals ?? {})) {
    if (!isEvmChainId(chain)) throw new FillerConfigError(`delivery.approvals.${chain}`, 'key must be an eip155 CAIP-2 chain id');
    for (const [token, limit] of Object.entries(tokens as Record<string, unknown>)) {
      requireAddress(`delivery.approvals.${chain}.${token}`, token);
      if (typeof limit !== 'bigint' || limit <= 0n) throw new FillerConfigError(`delivery.approvals.${chain}.${token}`, 'expected a positive bigint (base units)');
    }
  }
}

/**
 * A tag the chain's RPC does not serve would fail every V-E2 and leave every own fill and settle
 * short of done until `refundAfter`: refuse to start instead (fail closed).
 */
async function probeFinalityTags(chains: FillerChains): Promise<void> {
  for (const chain of chains.chains) {
    const readers = chains.get(chain)!;
    const depth = readers.config.openConfirmations;
    if (typeof depth === 'number') continue;
    try {
      await readers.client.block(depth);
    } catch (error) {
      throw new FillerConfigError(`chains.${chain}.openConfirmations`, `the chain's RPC does not serve the '${depth}' block: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function validateChains(config: FillerConfig): void {
  if (!isObject(config.chains) || Object.keys(config.chains).length === 0) throw new FillerConfigError('chains', 'expected at least one EVM chain');
  const count = (field: string, value: unknown) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new FillerConfigError(field, 'expected a non-negative integer');
  };
  for (const [chain, entry] of Object.entries(config.chains)) {
    if (!isEvmChainId(chain)) throw new FillerConfigError(`chains.${chain}`, 'key must be an eip155 CAIP-2 chain id');
    if (!isObject(entry)) throw new FillerConfigError(`chains.${chain}`, 'expected an object');
    requireAddress(`chains.${chain}.router`, entry.router);
    const open: unknown = entry.openConfirmations;
    const openIsTag = open === 'safe' || open === 'finalized';
    if (!openIsTag && (typeof open !== 'number' || !Number.isSafeInteger(open) || open < 0)) {
      throw new FillerConfigError(`chains.${chain}.openConfirmations`, "expected a non-negative integer, 'safe' or 'finalized'");
    }
    count(`chains.${chain}.maxHeadLagBlocks`, entry.maxHeadLagBlocks);
    count(`chains.${chain}.minTicketTtlSec`, entry.minTicketTtlSec);
    count(`chains.${chain}.requiredProofWindowSec`, entry.requiredProofWindowSec);
    count(`chains.${chain}.sendGuardSec`, entry.sendGuardSec);
    if (typeof entry.minGasWei !== 'bigint' || entry.minGasWei < 0n) throw new FillerConfigError(`chains.${chain}.minGasWei`, 'expected a non-negative bigint (wei)');
    if (entry.fillConfirmations !== undefined) count(`chains.${chain}.fillConfirmations`, entry.fillConfirmations);
    if (entry.maxFeePerGasWei !== undefined && (typeof entry.maxFeePerGasWei !== 'bigint' || entry.maxFeePerGasWei <= 0n)) {
      throw new FillerConfigError(`chains.${chain}.maxFeePerGasWei`, 'expected a positive bigint (wei)');
    }
    const endpoints = config.rpc[chain];
    if (!Array.isArray(endpoints) || endpoints.length === 0) throw new FillerConfigError(`rpc.${chain}`, 'expected at least one endpoint');
  }
}

function validateTransport(transport: TransportOptions): void {
  if (!isObject(transport as unknown)) throw new FillerConfigError('transport', 'expected an object');
  const positive = (field: string, value: unknown) => {
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
      throw new FillerConfigError(`transport.${field}`, 'expected a positive integer');
    }
  };
  const reconnect: Partial<ReconnectPolicy> | undefined = transport.reconnect;
  positive('reconnect.initialDelayMs', reconnect?.initialDelayMs);
  positive('reconnect.maxDelayMs', reconnect?.maxDelayMs);
  positive('heartbeatMisses', transport.heartbeatMisses);
  positive('loginTimeoutMs', transport.loginTimeoutMs);
  positive('restPollIntervalMs', transport.restPollIntervalMs);
  positive('maxMessageAgeMs', transport.maxMessageAgeMs);
  if (transport.random !== undefined && typeof transport.random !== 'function') throw new FillerConfigError('transport.random', 'expected a function');
}

/**
 * Frame ids (protocol §3.1): ≤ 64 characters, unique per connection and across
 * this filler's sessions, because a reply may come back on another session.
 * The replica id plus its start time keeps two replicas — and one replica
 * before and after a restart — apart.
 */
export function createFrameIds(instanceId: string, startMs: number): () => string {
  const prefix = `${instanceId.slice(0, 36)}:${startMs.toString(36)}`;
  let sequence = 0;
  return () => `${prefix}:${(sequence++).toString(36)}`;
}

/** The resolved dependencies every protocol component of this entry receives. */
export interface FillerContext {
  readonly config: Readonly<FillerConfig>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly events: EventSink;
  readonly fetch: HttpFetch | undefined;
  readonly instanceId: string;
  /** The transport every protocol component sends and receives through. */
  readonly protocol: FillerProtocolClient;
  /** Frame ids, unique across replicas. */
  readonly nextId: () => string;
  /** RPC clients and router readers of every configured chain. */
  readonly chains: FillerChains;
}

/**
 * Builds a filler from injected dependencies. Validates them up front and
 * throws `FillerConfigError` for anything missing or malformed — never a
 * `ReferenceError` later. Opens no connection until `start()`.
 */
export function createFiller(config: FillerConfig): Filler {
  validate(config);
  const clock = config.clock ?? systemClock;
  const logger = config.logger ?? silentLogger;
  const events = config.events ?? noopEventSink;
  const fetch = config.fetch ?? defaultFetch();
  const instanceId = config.instanceId ?? defaultInstanceId();
  const transport = config.transport ?? {};
  const nextId = createFrameIds(instanceId, clock.now());
  // Every filler → filler-gateway message is sealed with the message key (protocol §3.4); today that is the quote key.
  const seal = createSealer({ fillerId: config.fillerId, messageSigner: config.quoteSigner, clock });
  const chains = new FillerChains(config.rpc, config.chains, logger);

  const protocol = new FillerProtocolClient({
    store: config.store,
    clock,
    logger,
    events,
    restPollIntervalMs: transport.restPollIntervalMs ?? DEFAULT_REST_POLL_INTERVAL_MS,
    seal,
  });
  const rest = new GatewayRest({
    maxMessageAgeMs: transport.maxMessageAgeMs ?? DEFAULT_MAX_MESSAGE_AGE_MS,
    loginTimeoutMs: transport.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    gatewayUrl: config.gatewayUrl,
    fillerId: config.fillerId,
    gatewaySigner: config.gatewaySigner,
    quoteSigner: config.quoteSigner,
    seal,
    fetch: (url, request) => {
      if (!fetch) throw new FillerConfigError('fetch', 'no global fetch; pass an HttpFetch for the REST fallback');
      return fetch(url, request);
    },
    clock,
    logger,
    nextId,
  });
  // One login serves both channels: the session offers the REST token on every upgrade.
  const session = new GatewaySession(
    {
      url: config.gatewayUrl,
      fillerId: config.fillerId,
      gatewaySigner: config.gatewaySigner,
      tokens: rest,
      seal,
      webSocket: config.webSocket,
      clock,
      logger,
      random: transport.random ?? Math.random,
      nextId,
      reconnect: { ...DEFAULT_RECONNECT, ...transport.reconnect },
      heartbeatMisses: transport.heartbeatMisses ?? DEFAULT_HEARTBEAT_MISSES,
      loginTimeoutMs: transport.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
      maxMessageAgeMs: transport.maxMessageAgeMs ?? DEFAULT_MAX_MESSAGE_AGE_MS,
    },
    protocol,
  );
  protocol.attach(session, rest);
  // The party's operations ride the same REST login and message key as the session.
  let stopped = false;
  const canton = config.canton
    ? new CantonOperations({
        stopped: () => stopped, rest, seal, nextId, signer: config.canton.partySigner, participantUid: config.canton.participantUid, clock, logger,
        ...(config.canton.registries ? { registries: config.canton.registries } : {}),
      })
    : undefined;
  const cantonParty = config.canton?.party ?? config.ledger?.party;

  const verifier = new TicketVerifier({
    chains,
    fillSigners: config.fillSigners,
    fillerId: config.fillerId,
    ...(cantonParty ? { cantonParty } : {}),
    // V-C1…V-C7 read the Canton-source intent through Cancore (T-1).
    ...(canton ? { cantonSource: canton } : {}),
    ticketSigners: config.ticketSigners,
    deltaIssueMs: config.tickets.deltaIssueMs,
    clock,
    events,
    logger,
    ...(canton && config.canton
      ? { canton: { party: config.canton.party, policy: config.canton.destination, deliveryOrders: () => canton.deliveryOrders(), holdings: () => canton.holdings(), recipientReadiness: (orderHash) => canton.recipientReadiness(orderHash) } }
      : {}),
  });

  const context: FillerContext = { config, clock, logger, events, fetch, instanceId, protocol, nextId, chains };

  let quoteHook: QuoteRequestHook | undefined;
  let reconfirmHook: ReconfirmHook | undefined;
  let ticketHook: TicketOfferHook | undefined;
  let starting: Promise<void> | undefined;
  // Tickets, delivery and settlement schedule on this clock, so stop() leaves none of their timers behind.
  const timers = stoppableClock(clock);
  new QuoteDesk({
    cantonEnabled: Boolean(config.canton),
    fillerId: config.fillerId,
    quoteSigner: config.quoteSigner,
    fillSigners: config.fillSigners,
    store: config.store,
    protocol,
    clock,
    logger,
    events,
    nextId,
    onQuoteRequest: () => quoteHook,
    onReconfirm: () => reconfirmHook,
    minInput: routerMinInputSource(chains, new MinInputCache(clock)),
    reconfirmMarginS: DEFAULT_RECONFIRM_MARGIN_S,
    reconcileLookbackMs: DEFAULT_RECONCILE_LOOKBACK_MS,
  }).register();
  let executor: Executor | undefined;
  const tickets = new TicketDesk({
    store: config.store,
    protocol,
    verifier,
    chains,
    fillSigners: config.fillSigners,
    fillerId: config.fillerId,
    ...(cantonParty ? { cantonParty } : {}),
    cantonEnabled: Boolean(config.canton),
    ...(config.canton ? { cantonSendGuardSec: config.canton.destination.sendGuardSec } : {}),
    messageSigner: config.quoteSigner,
    clock: timers,
    logger,
    events,
    nextId,
    onTicketOffer: () => ticketHook,
    offerReplyMarginMs: config.tickets.offerReplyMarginMs ?? DEFAULT_OFFER_REPLY_MARGIN_MS,
    onReceipted: (orderHash, attempt) => void executor?.deliver(orderHash, attempt),
  });
  tickets.register();

  executor = new Executor({
    store: config.store,
    chains,
    fillSigners: config.fillSigners,
    fillerId: config.fillerId,
    ...(cantonParty ? { cantonParty } : {}),
    receipted: (orderHash, attempt) => tickets.receipted(orderHash, attempt),
    instanceId,
    clock: timers,
    logger,
    events,
    ...(config.delivery ? { delivery: config.delivery } : {}),
    // R-14: a settle this close to refundAfter is priced at the fee ceiling.
    settleUrgencyMs: config.settlement?.alertBeforeRefundMs ?? DEFAULT_SETTLEMENT.alertBeforeRefundMs,
    onFilled: (orderHash) => settler.onFilled(orderHash),
    ...(canton && config.canton ? { canton: { operations: canton, sendGuardSec: config.canton.destination.sendGuardSec } } : {}),
  });
  const delivery = executor;
  const settler = new Settler({
    store: config.store,
    chains,
    executor,
    protocol,
    fillerId: config.fillerId,
    instanceId,
    clock: timers,
    logger,
    events,
    ...(config.settlement ? { settlement: config.settlement } : {}),
    // A Canton source settles with SwapIntent_SettleWithProof, signed by the party (CAN-2321).
    ...(canton && config.canton ? { canton, cantonParty: config.canton.party } : {}),
  });
  settler.register();

  const hook = <T>(name: string, value: T): T => {
    if (typeof value !== 'function') throw new FillerConfigError(name, 'expected a function');
    return value;
  };

  return {
    fillerId: config.fillerId,
    instanceId: context.instanceId,
    onQuoteRequest: (h) => void (quoteHook = hook('onQuoteRequest', h)),
    onReconfirm: (h) => void (reconfirmHook = hook('onReconfirm', h)),
    onTicketOffer: (h) => void (ticketHook = hook('onTicketOffer', h)),
    async start() {
      if (!quoteHook) throw new FillerConfigError('onQuoteRequest', 'register the hook before start()');
      if (!reconfirmHook) throw new FillerConfigError('onReconfirm', 'register the hook before start()');
      if (!ticketHook) throw new FillerConfigError('onTicketOffer', 'register the hook before start()');
      if (!context.fetch) throw new FillerConfigError('fetch', 'no global fetch; pass an HttpFetch for the REST fallback');
      if (stopped) throw new FillerStoppedError();
      starting ??= (async () => {
        try {
          await probeFinalityTags(chains);
        } catch (error) {
          // A failed probe starts nothing, so start() may be called again.
          starting = undefined;
          throw error;
        }
        if (stopped) throw new FillerStoppedError();
        // Delivery does not wait for filler-gateway: receipted attempts and in-flight nonces resume from the store at once.
        void delivery.start().catch((error: unknown) => logger.error('delivery: resume failed', { error: String(error) }));
        settler.start();
        await protocol.start();
      })();
      return starting;
    },
    async stop() {
      stopped = true;
      timers.stop();
      settler.stop();
      delivery.stop();
      await protocol.stop();
    },
    canton,
    selfSettle: (orderHash) => settler.selfSettle(orderHash),
    checkSettle: (orderHash) => settler.checkSettle(orderHash),
    restToken: async (rejected) => {
      if (rejected !== undefined) rest.dropToken(rejected);
      return (await rest.validToken()).token;
    },
    verifyEscrow: async (ticket) => {
      const orderHash = typeof ticket?.orderHash === 'string' ? (ticket.orderHash.toLowerCase() as Hex) : undefined;
      if (!orderHash || !/^0x[0-9a-f]{64}$/.test(orderHash) || !Number.isSafeInteger(ticket.attempt)) {
        return { ok: false, reason: 'OTHER', detail: 'malformed ticket.issued', checks: [] };
      }
      const record = await config.store.withOrder(orderHash, (tx) => tx.getTicket(ticket.attempt));
      if (!record?.offer) return { ok: false, reason: 'OTHER', detail: 'no ticket.offer stored for this attempt', checks: [] };
      // V-T4 needs the arrival time of ticket.issued; without it the ticket is unverifiable, not «on time».
      if (record.issuedAtMs === undefined) {
        return { ok: false, reason: 'TICKET_ISSUED_LATE', detail: 'V-T4: unverifiable: the arrival of ticket.issued is not recorded', checks: [] };
      }
      return verifier.verify({ offer: record.offer, issued: ticket, issuedAtMs: record.issuedAtMs, ...(record.intent ? { intent: record.intent } : {}) });
    },
    stats: async () => {
      throw new NotImplementedError('stats', 'CAN-1940');
    },
  };
}
