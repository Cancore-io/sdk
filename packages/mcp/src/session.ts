import {
  AgentQueueClient,
  ForbiddenError,
  UnauthorizedError,
  type AutotradeProposal,
  type OrderProposal,
  type TransferProposal,
} from './client';
import { isWebPage } from './browser';
import { AGENT_SCOPES, awaitGrant, startAuthorization, type DeviceStart, type PollOutcome } from './device';
import { defaultGrantPath, forgetGrant, loadGrant, loadGrants, saveGrant } from './grant';

export interface SessionConfig {
  /** Gateway root, e.g. https://api-dev.cancore.app */
  apiBaseUrl: string;
  /** Where the wallet is served, e.g. https://app-dev.cancore.app — the consent page lives there. */
  appBaseUrl: string;
  /** The name the owner sees on the consent page. */
  appName: string;
  grantPath?: string;
}

export interface SessionDeps {
  fetchImpl?: typeof globalThis.fetch;
  /** Best effort by design: this server also runs headless, where there is no browser to ask. */
  openBrowser?: (url: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Every tool answers with plain JSON — this is the whole vocabulary. */
export type ToolResult = Record<string, unknown>;

const DEFAULT_WAIT_SECONDS = 45;
const MIN_WAIT_SECONDS = 5;
const MAX_WAIT_SECONDS = 300;

/**
 * One MCP session: the grant it may hold, the authorization request it may be
 * waiting on, and the six things an agent can do with them.
 *
 * The token never leaves this object. Tools refer to access by what it can do,
 * never by the string — a model that cannot see a credential cannot leak it
 * into a transcript, and nothing here needs it to.
 */
export class CancoreSession {
  readonly #config: SessionConfig;
  readonly #deps: Required<Pick<SessionDeps, 'fetchImpl'>> & SessionDeps;
  readonly #grantPath: string;
  #connecting: Promise<ToolResult> | undefined;
  #generation = 0;
  #pending: { start: DeviceStart; expiresAt: number } | undefined;

  constructor(config: SessionConfig, deps: SessionDeps = {}) {
    this.#config = config;
    this.#deps = { fetchImpl: deps.fetchImpl ?? globalThis.fetch, ...deps };
    this.#grantPath = config.grantPath ?? defaultGrantPath();
  }

  /**
   * Ask the owner to authorize this server, and wait a bounded while.
   *
   * The wait is short by default: an MCP client has its own request timeout, and
   * a tool that outlives it reports a failure for a flow that actually
   * succeeded. A pending answer is not a failure — the request stays live and
   * the next call resumes it, so the code already on the owner's screen keeps
   * working. Minting a second one would teach them that a mismatched code is
   * normal, which is the one thing the consent page relies on them noticing.
   */
  connectWallet(args: { waitSeconds?: number; appName?: string; force?: boolean } = {}): Promise<ToolResult> {
    if (!args.force && this.#connecting) return this.#connecting;
    const generation = ++this.#generation;
    const pending = this.#connect(args, generation).finally(() => {
      if (generation === this.#generation) this.#connecting = undefined;
    });
    this.#connecting = pending;
    return pending;
  }

  async #connect(args: { waitSeconds?: number; appName?: string; force?: boolean }, generation: number): Promise<ToolResult> {
    if (!this.#config.apiBaseUrl) {
      return { error: 'CANCORE_API_URL is not set — point it at the Cancore gateway (e.g. https://api-dev.cancore.app)' };
    }
    if (!this.#config.appBaseUrl) {
      return {
        error: 'CANCORE_APP_URL is not set — point it at the Cancore wallet (e.g. https://app-dev.cancore.app); the consent link is checked against it',
      };
    }
    // A wallet URL without a web scheme (`localhost:3000`) has the opaque origin 'null', the
    // same as every `file:` or `smb:` link, so the consent-link check would pass them (BUG-1931).
    const wallet = URL.parse(this.#config.appBaseUrl);
    if (!wallet || !isWebPage(wallet)) {
      return {
        error: `CANCORE_APP_URL ${this.#config.appBaseUrl} is not an http(s) URL — write it with its scheme (e.g. https://app-dev.cancore.app, or http://localhost:3000 for a local wallet)`,
      };
    }
    const now = this.#deps.now ?? Date.now;
    const live = !args.force && this.#pending && now() < this.#pending.expiresAt ? this.#pending : undefined;
    const resumed = live !== undefined;
    // A live request outranks the stored grant: after a forced reconnect answered
    // pending, the old grant is still on disk until the new one replaces it.
    if (!args.force && !resumed && loadGrant(this.#grantPath, this.#config.apiBaseUrl)) {
      // Divergence from the Go server, deliberate: re-running the whole consent
      // dance for an owner who already approved is a worse answer than saying so.
      return { status: 'granted', scopes: [...AGENT_SCOPES], note: 'already authorized for this stand; pass force to ask again' };
    }

    const appName = args.appName || this.#config.appName;
    let start = live?.start;
    if (!start) {
      // Dropped before asking: a failed request must not leave the code it replaces resumable.
      this.#pending = undefined;
      start = await startAuthorization(this.#deps.fetchImpl, this.#config.apiBaseUrl, appName);
      if (generation !== this.#generation) return { status: 'superseded' };
      this.#pending = { start, expiresAt: now() + start.expiresIn * 1000 };
    }

    const page = this.#consentPage(start.verificationUri);
    if (page === undefined) {
      this.#pending = undefined;
      return {
        error: `the consent link from ${this.#config.apiBaseUrl} is not on ${this.#config.appBaseUrl} — not opening or showing it; check that CANCORE_API_URL and CANCORE_APP_URL name the same Cancore stand`,
      };
    }
    const opened = !resumed && this.#deps.openBrowser ? await this.#deps.openBrowser(page) : false;
    if (generation !== this.#generation) return this.#superseded({ status: 'pending' });

    const budgetMs = clampWait(args.waitSeconds) * 1000;
    const outcome = await awaitGrant(this.#deps.fetchImpl, this.#config.apiBaseUrl, start, {
      budgetMs,
      ...(this.#deps.sleep ? { sleep: this.#deps.sleep } : {}),
      ...(this.#deps.now ? { now: this.#deps.now } : {}),
    });

    if (generation !== this.#generation || this.#pending?.start !== start) return this.#superseded(outcome);
    if (outcome.status === 'expired') {
      this.#pending = undefined;
      return { status: 'expired', note: 'call cancore_connect_wallet again to start a new request' };
    }
    if (outcome.status === 'granted' && outcome.token) {
      this.#pending = undefined;
      return this.#storeGrant(outcome, outcome.token, appName);
    }
    if (outcome.status === 'denied') {
      this.#pending = undefined;
      return { status: 'denied', note: 'the owner declined. Do not ask again unless they bring it up' };
    }
    return {
      status: 'pending',
      userCode: start.userCode,
      page,
      opened,
      resumed,
      next: 'ask the owner to open the page and approve it, then call cancore_connect_wallet again to keep waiting',
      expectCode: 'the page must show this same code — if it does not, the request is not ours',
    };
  }

  // The replaced request's poll may still collect a token; nothing stores it, so it is ended here.
  async #superseded(outcome: PollOutcome): Promise<ToolResult> {
    const warning = outcome.status === 'granted' && outcome.token ? await this.#revoke(outcome.token) : undefined;
    return { status: 'superseded', note: 'another authorization request replaced this one', ...(warning ? { warning } : {}) };
  }

  async #storeGrant(outcome: PollOutcome, token: string, appName: string): Promise<ToolResult> {
    // The grant this one replaces (a forced reconnect). Ended only after the
    // new one is stored: until then the old one is the only access there is.
    const replaced = loadGrants(this.#grantPath, this.#config.apiBaseUrl).filter((grant) => grant.token !== token);
    const expiresMs = outcome.expiresAt ? Date.parse(outcome.expiresAt) : Number.NaN;
    saveGrant(this.#grantPath, this.#config.apiBaseUrl, {
      token: token,
      scopes: [...AGENT_SCOPES],
      appName,
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      ...(Number.isFinite(expiresMs) ? { expiresAt: Math.floor(expiresMs / 1000) } : {}),
    });
    const warnings = await Promise.all(replaced.map((grant) => this.#revoke(grant.token)));
    const warning = warnings.find((message) => message !== undefined);
    return {
      status: 'granted',
      scopes: [...AGENT_SCOPES],
      note: 'access is stored for this stand; the owner can revoke it in the wallet at any time',
      ...(warning ? { warning } : {}),
    };
  }

  proposeAutotrade(proposal: AutotradeProposal, agentLabel?: string): Promise<ToolResult> {
    return this.#queue(
      (client) => client.proposeAutotrade(proposal, agentLabel),
      'the user sees the live quote in their Cancore wallet and approves it there; poll cancore_intent_status for the outcome',
    );
  }

  proposeOrder(proposal: OrderProposal, agentLabel?: string): Promise<ToolResult> {
    return this.#queue(
      (client) => client.proposeOrder(proposal, agentLabel),
      'the user reviews this in their Cancore create-order form; poll cancore_intent_status for the outcome',
    );
  }

  proposeTransfer(proposal: TransferProposal, agentLabel?: string): Promise<ToolResult> {
    return this.#queue(
      (client) => client.proposeTransfer(proposal, agentLabel),
      'the user reviews and signs this in their Cancore wallet; poll cancore_intent_status for the outcome',
    );
  }

  intentStatus(id: string): Promise<ToolResult> {
    return this.#call(async (client) => ({ ...(await client.intentStatus(id)) }));
  }

  listIntents(): Promise<ToolResult> {
    return this.#call(async (client) => ({ intents: await client.listPending() }));
  }

  getBalances(): Promise<ToolResult> {
    return this.#call(async (client) => {
      const balances = await client.getBalances();
      return { balances, count: balances.length };
    });
  }

  /**
   * The link comes from the gateway (BUG-1618): only a page on the wallet's own
   * origin may reach the owner, or a compromised gateway sends them to a
   * look-alike that asks for the same approval. User info is refused even on
   * the right host — it is how `https://app@evil.example` hides the real one.
   */
  #consentPage(verificationUri: string): string | undefined {
    const { appBaseUrl } = this.#config;
    const page = URL.parse(verificationUri, appBaseUrl);
    if (!page || !isWebPage(page) || page.origin !== URL.parse(appBaseUrl)?.origin || page.username || page.password) {
      return undefined;
    }
    return page.href;
  }

  /**
   * End a replaced grant on the server (CAN-2087). Overwriting the file alone
   * left it alive for up to 30 days, usable by anything that had read it.
   */
  async #revoke(token: string): Promise<string | undefined> {
    const client = new AgentQueueClient({ baseUrl: this.#config.apiBaseUrl, token, fetchImpl: this.#deps.fetchImpl });
    try {
      await client.revokeSelf();
      return undefined;
    } catch (err) {
      // Already refused is exactly the state we wanted.
      if (err instanceof UnauthorizedError) return undefined;
      return 'the previous grant could not be revoked from here — the owner can revoke it in the wallet (sessions)';
    }
  }

  async #queue(
    send: (client: AgentQueueClient) => Promise<{ id: string; status: string }>,
    next: string,
  ): Promise<ToolResult> {
    return this.#call(async (client) => {
      const queued = await send(client);
      return { intentId: queued.id, status: queued.status, next };
    });
  }

  async #call(run: (client: AgentQueueClient) => Promise<ToolResult>): Promise<ToolResult> {
    const grant = loadGrant(this.#grantPath, this.#config.apiBaseUrl);
    if (!grant) {
      return {
        error:
          'this server has no access to the wallet yet — run cancore_connect_wallet and the owner approves it in their browser',
      };
    }
    const client = new AgentQueueClient({
      baseUrl: this.#config.apiBaseUrl,
      token: grant.token,
      fetchImpl: this.#deps.fetchImpl,
    });
    try {
      return await run(client);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        // The grant itself is refused: keeping it only produces the same failure
        // on every later call.
        forgetGrant(this.#grantPath, this.#config.apiBaseUrl, grant.token);
        return { error: `${err.message} — run cancore_connect_wallet to ask the owner for a new one` };
      }
      if (err instanceof ForbiddenError) {
        // Live grant, wrong scope. Dropping it would make the owner re-approve
        // for no reason.
        // Only a scope refusal is cured by re-approving (same test as mcp-server).
        const hint = /scope/i.test(err.message) ? '; run cancore_connect_wallet with force to ask the owner for it' : '';
        return { error: `${err.message} — this grant was not approved for that${hint}` };
      }
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

function clampWait(seconds: number | undefined): number {
  if (!seconds) return DEFAULT_WAIT_SECONDS;
  return Math.min(Math.max(Math.trunc(seconds), MIN_WAIT_SECONDS), MAX_WAIT_SECONDS);
}
