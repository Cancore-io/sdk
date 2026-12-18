import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createDispatcher, defaultDeps, start, takeView, type Deps } from './daemon';
import { connect } from './ipc/client';
import { main as runCli } from './cli';
import { openLockedAudit } from './state-lock';
import { DEFAULTS, loadConfig } from './config';
import { ERROR, JSONRPC_VERSION, type Method, type RpcRequest } from './protocol/index';
import type { BotState, Limits } from './types';

function fakeDeps(log: string[]) {
  let state: BotState = { partyId: 'bot::1220', locked: true, paused: false, openOrders: [], positions: {}, dailyVolume: {}, recentCommands: [], referencePrices: {} };
  const limits = { allowedPairs: ['CC/USDCx'] } as Limits;
  const audited: Record<string, unknown>[] = [];
  const deps: Deps = {
    keystore: {
      init: jest.fn(),
      initSeed: jest.fn(),
      unlock: jest.fn(async (pass: string) => {
        if (pass !== 'right') throw new Error('bad');
        return { destroy: jest.fn() } as never;
      }),
      lock: jest.fn(),
      isLocked: () => state.locked,
      publicKey: async () => 'ab',
    },
    audit: {
      append: jest.fn(async (e) => {
        log.push(`audit:${e.method}:${e.decision}`);
        audited.push(e);
        return e as never;
      }),
      verify: jest.fn(async () => ({ ok: true as const, entries: 0 })),
      tail: jest.fn(async () => []),
      close: jest.fn(async () => undefined),
    },
    state: { load: async () => state, save: async (s) => void (state = s), recordAudit: async () => undefined },
    limits: { load: async () => limits, save: jest.fn() },
    riskgate: jest.fn((cmd) => {
      log.push('riskgate');
      return (cmd.params as { amount: string }).amount === '1' ? { allow: true } : { allow: false, reason: 'order_size_exceeded' };
    }),
    createEngine: () => {
      // A cancelled order reads cancelled; the rest read open.
      const gone = new Set<string>();
      return {
      make: async () => (log.push('engine:make'), { orderId: 'o1' }),
      take: jest.fn(),
      untake: jest.fn(() => true),
      mayBeTrade: () => false,
      cancel: jest.fn(async (id: string) => void (log.push('engine:cancel'), gone.add(id))),
      // Our resting orders read open, so a pause or cancel takes them off the book.
      order: jest.fn(async (id: string) => ({ orderId: id, status: gone.has(id) ? 'cancelled' : 'open', dvp: true, source: 'CC', sourceAmount: '1', target: 'USDCx', targetAmount: '1' })),
      balances: jest.fn(),
      referencePrices: async () => ({}),
      usdPrices: async () => ({}),
      withdraw: jest.fn(),
      findIntent: async () => undefined,
      quote: jest.fn(),
      register: async () => 'bot::1220',
      onboard: async () => 'bot::1220',
      start: jest.fn(),
      stop: jest.fn(async () => undefined),
      };
    },
    now: () => 1_000_000,
  };
  return { deps, audited, getState: () => state };
}

const req = <M extends Method>(method: M, params: unknown = {}): RpcRequest => ({ jsonrpc: JSONRPC_VERSION, id: 1, method, params: params as never });
const order = (amount: string) => req('order.make', { base: 'CC', quote: 'USDCx', side: 'buy', amount, price: '0.15' });

it('BUG-1620 a sell take receives the source quote amount and gives the target base amount', () => {
  expect(takeView({
    orderId: 'sell',
    status: 'open',
    dvp: true,
    source: 'USDCx',
    sourceAmount: '15',
    target: 'CC',
    targetAmount: '100',
  }, ['CC/USDCx'])).toEqual({
    base: 'CC', quote: 'USDCx', side: 'sell', amount: '100', quoteAmount: '15', price: '0.15',
  });
});

it('BUG-1620 a buy take gives the exact target quote amount, not one rebuilt from the floored price', () => {
  expect(takeView({
    orderId: 'buy',
    status: 'open',
    dvp: true,
    source: 'CC',
    sourceAmount: '100',
    target: 'USDCx',
    targetAmount: '15.0000000001',
  }, ['CC/USDCx'])).toEqual({
    base: 'CC', quote: 'USDCx', side: 'buy', amount: '100', quoteAmount: '15.0000000001', price: '0.15',
  });
});

describe('dispatcher', () => {
  it('audits, then gates, then calls the engine', async () => {
    const log: string[] = [];
    const { deps } = fakeDeps(log);
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    log.length = 0;
    const res = await d.handle(order('1'), { owner: false });
    expect(res).toMatchObject({ result: { order: { orderId: 'o1', status: 'open' } } });
    expect(log).toEqual(['riskgate', 'audit:order.make:allow', 'engine:make']);
  });

  it('denies a gated trade with the reason and never reaches the engine', async () => {
    const log: string[] = [];
    const { deps } = fakeDeps(log);
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    log.length = 0;
    await expect(d.handle(order('5'), { owner: false })).rejects.toMatchObject({ code: ERROR.DENIED, data: { reason: 'order_size_exceeded' } });
    expect(log).toEqual(['riskgate', 'audit:order.make:deny']);
  });

  it('refuses trade while locked or paused', async () => {
    const log: string[] = [];
    const { deps } = fakeDeps(log);
    const d = createDispatcher(deps);
    await expect(d.handle(order('1'), { owner: false })).rejects.toMatchObject({ code: ERROR.LOCKED });
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    await d.handle(req('pause', { reason: 'x' }), { owner: false });
    await expect(d.handle(order('1'), { owner: false })).rejects.toMatchObject({ code: ERROR.PAUSED });
    expect(log).not.toContain('engine:make');
  });

  it('forbids owner methods from the agent side, and audits the attempt', async () => {
    const log: string[] = [];
    const { deps } = fakeDeps(log);
    const d = createDispatcher(deps);
    for (const m of ['unlock', 'lock', 'resume', 'limits.set'] as const) {
      const params = m === 'unlock' ? { passphrase: 'right' } : m === 'limits.set' ? { limits: {} } : {};
      await expect(d.handle(req(m, params), { owner: false })).rejects.toMatchObject({ code: ERROR.FORBIDDEN });
    }
    expect(deps.keystore.unlock).not.toHaveBeenCalled();
    expect(log).toEqual(['audit:unlock:deny', 'audit:lock:deny', 'audit:resume:deny', 'audit:limits.set:deny']);
  });

  it('never writes the passphrase to the audit log', async () => {
    const { deps, audited } = fakeDeps([]);
    const d = createDispatcher(deps);
    await expect(d.handle(req('unlock', { passphrase: 'wrong' }), { owner: true })).rejects.toMatchObject({ code: ERROR.LOCKED });
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    expect(JSON.stringify(audited)).not.toMatch(/right|wrong/);
    expect(audited.map((e) => e.decision)).toEqual(['allow', 'error', 'allow']);
  });
  it('a second unlock while unlocked does not start a second engine', async () => {
    const { deps } = fakeDeps([]);
    const create = jest.spyOn(deps, 'createEngine');
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(deps.keystore.unlock).toHaveBeenCalledTimes(1);
  });

  it('two concurrent unlocks start one engine and check the passphrase once', async () => {
    const { deps } = fakeDeps([]);
    const create = jest.spyOn(deps, 'createEngine');
    const d = createDispatcher(deps);
    await Promise.all([d.handle(req('unlock', { passphrase: 'right' }), { owner: true }), d.handle(req('unlock', { passphrase: 'right' }), { owner: true })]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(deps.keystore.unlock).toHaveBeenCalledTimes(1);
  });

  it('a lock sent during an unlock wins: the daemon ends locked', async () => {
    const { deps } = fakeDeps([]);
    const d = createDispatcher(deps);
    const create = jest.spyOn(deps, 'createEngine');
    await Promise.all([d.handle(req('unlock', { passphrase: 'right' }), { owner: true }), d.handle(req('lock', {}), { owner: true })]);
    expect((await deps.state.load()).locked).toBe(true);
    // The key is gone too, not just the flag: the keystore was locked and the engine stopped.
    expect(deps.keystore.lock).toHaveBeenCalled();
    expect(create.mock.results[0]!.value.stop).toHaveBeenCalled();
  });

  it('BUG-1923 a lock whose engine stop never ends (a hung serve poll read) still lands locked, within the drain bound', async () => {
    const { deps, getState } = fakeDeps([]);
    const createEngine = deps.createEngine;
    deps.createEngine = (...args) => ({ ...createEngine(...args), stop: () => new Promise<void>(() => undefined) });
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      let locked = false;
      const locking = d.handle(req('lock', {}), { owner: true }).then(() => void (locked = true));
      await jest.advanceTimersByTimeAsync(4_000);
      expect(locked).toBe(false);
      await jest.advanceTimersByTimeAsync(1_001);
      await locking;
      expect(getState().locked).toBe(true);
      expect(deps.keystore.lock).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips a tick while the previous one is still running', async () => {
    const { deps } = fakeDeps([]);
    let fire: () => void = () => undefined;
    deps.every = (fn) => ((fire = fn), () => undefined);
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const load = jest.fn(async () => (await gate, { allowedPairs: [] } as unknown as Limits));
    deps.limits.load = load;
    fire();
    fire();
    fire();
    await new Promise((r) => setTimeout(r, 20));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('the strategy timer', () => {
  it('a lock stops it, so after lock and unlock exactly one runs (K11)', async () => {
    const { deps } = fakeDeps([]);
    const live = new Set<() => void>();
    deps.every = (fn) => (live.add(fn), () => void live.delete(fn));
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    expect(live.size).toBe(1);
    await d.handle(req('lock', {}), { owner: true });
    expect(live.size).toBe(0);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    expect(live.size).toBe(1);
  });
});

describe('the state directory', () => {
  it('is refused when another user owns it, even with mode 0700 (X5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botd-owner-'));
    const uid = jest.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      await expect(defaultDeps({ ...DEFAULTS, stateDir: dir })).rejects.toThrow(/owned by this user/);
    } finally {
      uid.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('start', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'botd-d-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('BUG-1623 closes the owner socket and audit if the agent socket cannot start', async () => {
    const { deps } = fakeDeps([]);
    const config = {
      ...DEFAULTS, clientsGroup: undefined as never, agentSocket: join(dir, 'occupied'), ownerSocket: join(dir, 'owner.sock'),
    };
    writeFileSync(config.agentSocket, 'fixture');
    await expect(start(config, deps)).rejects.toThrow(/not a socket/);
    expect(() => statSync(config.ownerSocket)).toThrow(/ENOENT/);
    expect(deps.audit.close).toHaveBeenCalledTimes(1);
  });

  it('BUG-1623 locks before touching audit and releases after an audit open fails', async () => {
    const path = join(dir, 'audit.jsonl');
    const otherAudit = join(dir, 'other-audit.jsonl');
    const audit = await openLockedAudit(dir, path);
    try {
      expect(statSync(join(dir, 'daemon.lock.sqlite')).mode & 0o777).toBe(0o600);
      await expect(openLockedAudit(dir, otherAudit)).rejects.toThrow(/Cannot lock/);
      expect(() => statSync(otherAudit)).toThrow(/ENOENT/);
    } finally {
      await audit.close();
    }

    mkdirSync(otherAudit);
    await expect(openLockedAudit(dir, otherAudit)).rejects.toThrow();
    const reopened = await openLockedAudit(dir, path);
    await reopened.close();
  });

  it('BUG-1623 audit verify reports a torn file without recovery through the CLI', async () => {
    const config = join(dir, 'config.json');
    const journal = join(dir, 'audit.jsonl');
    const torn = Buffer.from('{"seq":');
    writeFileSync(config, JSON.stringify({ stateDir: dir }), { mode: 0o600 });
    writeFileSync(journal, torn, { mode: 0o600 });
    const output = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await expect(runCli(['--config', config, 'audit', 'verify'])).resolves.toBe(3);
    } finally {
      output.mockRestore();
    }
    expect(readFileSync(journal)).toEqual(torn);
    expect(readdirSync(dir).sort()).toEqual(['audit.jsonl', 'config.json']);
  });

  it('serves owner methods only on the owner socket', async () => {
    const { deps } = fakeDeps([]);
    const config = { ...DEFAULTS, clientsGroup: undefined as never, agentSocket: join(dir, 'bot.sock'), ownerSocket: join(dir, 'owner.sock') };
    const stop = await start(config, deps);
    try {
      const agent = await connect(config.agentSocket);
      await expect(agent.call('unlock', { passphrase: 'right' })).rejects.toMatchObject({ error: { code: ERROR.FORBIDDEN } });
      await expect(agent.call('status', {})).resolves.toMatchObject({ locked: true });
      agent.close();
      const owner = await connect(config.ownerSocket);
      await expect(owner.call('unlock', { passphrase: 'right' })).resolves.toEqual({ locked: false });
      owner.close();
    } finally {
      await stop();
    }
    expect(deps.keystore.lock).toHaveBeenCalled();
  });

  it('BUG-1930: an unlock sent while stop drains never brings the key back', async () => {
    const { deps, getState } = fakeDeps([]);
    const create = jest.spyOn(deps, 'createEngine');
    const config = { ...DEFAULTS, clientsGroup: undefined as never, agentSocket: join(dir, 'bot.sock'), ownerSocket: join(dir, 'owner.sock') };
    const stop = await start(config, deps);
    const owner = await connect(config.ownerSocket);
    await owner.call('unlock', { passphrase: 'right' });
    let engineStopped: (() => void) | undefined;
    (create.mock.results[0]!.value.stop as jest.Mock).mockImplementation(() => new Promise<void>((r) => (engineStopped = r)));
    const stopped = stop();
    const late = owner.call('unlock', { passphrase: 'right' }).then(() => 'answered', () => 'refused');
    while (!engineStopped) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    engineStopped();
    await stopped;
    expect(await late).toBe('refused');
    await new Promise((r) => setImmediate(r));
    expect(deps.keystore.unlock).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(getState().locked).toBe(true);
  });

  it('BUG-1930: a second stop (SIGTERM then SIGINT) is the same stop and closes the audit log once', async () => {
    const { deps } = fakeDeps([]);
    const config = { ...DEFAULTS, clientsGroup: undefined as never, agentSocket: join(dir, 'bot.sock'), ownerSocket: join(dir, 'owner.sock') };
    const stop = await start(config, deps);
    const first = stop();
    const second = stop();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(deps.audit.close).toHaveBeenCalledTimes(1);
  });
});

describe('pause against an in-flight order.make', () => {
  const held = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };
  async function unlockedWith(engineOverrides: Record<string, unknown>) {
    const { deps, getState, audited } = fakeDeps([]);
    const base = deps.createEngine;
    // The venue applies the cancel, so the order reads cancelled afterwards.
    const gone = new Set<string>();
    const cancel = jest.fn(async (id: string) => void gone.add(id));
    const order = async (id: string) => ({ orderId: id, status: gone.has(id) ? 'cancelled' : 'open', dvp: true, source: 'CC', sourceAmount: '1', target: 'USDCx', targetAmount: '1' });
    deps.createEngine = ((...a: Parameters<typeof base>) => ({ ...base(...a), cancel, order, ...engineOverrides })) as never;
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    return { d, getState, cancel, deps, audited };
  }

  it('a lock while the gate loads its limits answers LOCKED, not an internal error (round-32 X-1)', async () => {
    const h = held();
    const make = jest.fn(async () => ({ orderId: 'o1' }));
    const { d, deps, getState, audited } = await unlockedWith({ make });
    const load = deps.limits.load;
    let reached!: () => void;
    const atLoad = new Promise<void>((r) => (reached = r));
    deps.limits.load = async () => (reached(), await h.gate, load());
    const commands = (getState().recentCommands ?? []).length;
    const sent = d.handle(order('1'), { owner: false });
    await atLoad;
    const locking = d.handle(req('lock', {}), { owner: true });
    await new Promise((r) => setImmediate(r));
    h.release();
    await locking;
    await expect(sent).rejects.toMatchObject({ code: ERROR.LOCKED });
    // The gate itself refused: nothing allowed, nothing counted, nothing sent.
    const makes = audited.filter((e) => e.method === 'order.make');
    expect(makes.map((e) => e.decision)).toEqual(['deny']);
    expect((getState().recentCommands ?? []).length).toBe(commands);
    expect(make).not.toHaveBeenCalled();
  });

  it('a lock while the make records its intent sends nothing to the API and leaves no intent (round-32 X-2)', async () => {
    const make = jest.fn(async () => ({ orderId: 'o1' }));
    const { d, deps, getState } = await unlockedWith({ make });
    const h = held();
    const save = deps.state.save;
    let reached!: () => void;
    const atWrite = new Promise<void>((r) => (reached = r));
    let armed = true;
    // Hold the first state write that carries the new intent: that is the make's unlessPaused write.
    deps.state.save = async (s) => {
      if (armed && (s.intents ?? []).length > 0) {
        armed = false;
        reached();
        await h.gate;
      }
      return save(s);
    };
    const sent = d.handle(order('1'), { owner: false });
    await atWrite;
    const locking = d.handle(req('lock', {}), { owner: true });
    await new Promise((r) => setImmediate(r));
    h.release();
    await locking;
    await expect(sent).rejects.toMatchObject({ code: ERROR.LOCKED });
    expect(make).not.toHaveBeenCalled();
    expect(getState().intents ?? []).toEqual([]);
    expect(getState().orderTimes ?? []).toEqual([]);
  });

  it('a make whose reference prices arrive after pause returned places nothing', async () => {
    const h = held();
    const make = jest.fn(async () => ({ orderId: 'o1' }));
    const { d, getState } = await unlockedWith({ referencePrices: async () => (await h.gate, {}), make });
    const sent = d.handle(order('1'), { owner: false });
    await expect(d.handle(req('pause', {}), { owner: true })).resolves.toMatchObject({ result: { paused: true } });
    h.release();
    await expect(sent).rejects.toMatchObject({ code: ERROR.PAUSED });
    expect(make).not.toHaveBeenCalled();
    expect(getState().openOrders).toEqual([]);
  });

  it.each([
    ['cancellable', true],
    ['not cancellable', false],
  ])('a make whose orderId arrives after an owner lock is treated as late (%s) (F-11)', async (_name, cancellable) => {
    const h = held();
    let sentToApi!: () => void;
    const reached = new Promise<void>((r) => (sentToApi = r));
    const { d, getState, cancel, deps } = await unlockedWith({
      make: async () => (sentToApi(), await h.gate, { orderId: 'late' }),
      ...(!cancellable && { cancel: jest.fn(async () => Promise.reject(new Error('ECONNRESET'))) }),
    });
    const sent = d.handle(order('1'), { owner: false });
    await reached;
    const locking = d.handle(req('lock', {}), { owner: true });
    // The key is wiped at once, before the held make answers.
    await new Promise((r) => setImmediate(r));
    expect(deps.keystore.lock).toHaveBeenCalled();
    h.release();
    await locking;
    // The lock waited for the trade queue: when it returns, the late make is already resolved.
    expect(getState().intents ?? []).toEqual([]);
    if (cancellable) {
      await expect(sent).rejects.toMatchObject({ code: ERROR.LOCKED });
      expect(cancel).toHaveBeenCalledWith('late');
      expect(getState().openOrders).toEqual([]);
    } else {
      // Not cancelled: a real order is never dropped, it stays booked as a trade.
      await sent.catch(() => undefined);
      expect(getState().openOrders.map((o) => o.orderId)).toEqual(['late']);
    }
    expect(getState().intents ?? []).toEqual([]);
    expect(getState().locked).toBe(true);
  });

  it('a make whose orderId arrives after pause returned is cancelled at once', async () => {
    const h = held();
    let sentToApi!: () => void;
    const reached = new Promise<void>((r) => (sentToApi = r));
    const { d, getState, cancel } = await unlockedWith({ make: async () => (sentToApi(), await h.gate, { orderId: 'late' }) });
    const sent = d.handle(order('1'), { owner: false });
    await reached;
    await d.handle(req('pause', {}), { owner: true });
    h.release();
    await expect(sent).rejects.toMatchObject({ code: ERROR.PAUSED });
    expect(cancel).toHaveBeenCalledWith('late');
    expect(getState().openOrders).toEqual([]);
    expect(getState().intents ?? []).toEqual([]);
  });

  it('an order booked after pause read its state but before pause wrote is still cancelled', async () => {
    const h = held();
    let sentToApi!: () => void;
    const reached = new Promise<void>((r) => (sentToApi = r));
    const { d, getState, cancel, deps } = await unlockedWith({ make: async () => (sentToApi(), await h.gate, { orderId: 'mid' }) });
    const sent = d.handle(order('1'), { owner: false });
    await reached;
    // Pause's first load is held with the snapshot taken before the make lands.
    const realLoad = deps.state.load;
    const snap = held();
    let first = true;
    deps.state.load = async () => {
      if (!first) return realLoad();
      first = false;
      const before = await realLoad();
      await snap.gate;
      return before;
    };
    const paused = d.handle(req('pause', {}), { owner: true });
    h.release();
    await sent;
    expect(getState().openOrders.map((o) => o.orderId)).toEqual(['mid']);
    snap.release();
    await paused;
    expect(cancel).toHaveBeenCalledWith('mid');
    expect(getState().openOrders).toEqual([]);
  });
});

describe('owner lock when the audit write fails', () => {
  it.each(['append', 'recordAudit'] as const)('drops the key and stops the engine first (%s fails)', async (which) => {
    const { deps } = fakeDeps([]);
    const signerDestroy = jest.fn();
    (deps.keystore.unlock as jest.Mock).mockImplementation(async () => ({ destroy: signerDestroy }));
    const create = jest.spyOn(deps, 'createEngine');
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    if (which === 'append') (deps.audit.append as jest.Mock).mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    else deps.state.recordAudit = async () => Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    await expect(d.handle(req('lock', {}), { owner: true })).rejects.toThrow(/locked.*audit/);
    expect(signerDestroy).toHaveBeenCalled();
    expect(deps.keystore.lock).toHaveBeenCalled();
    expect(create.mock.results[0]!.value.stop).toHaveBeenCalled();
  });
});

describe('BUG-1929 an unlock that fails after the key is decrypted', () => {
  const enospc = () => Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  it.each(['createEngine', 'state write'] as const)('drops the key, keeps the daemon locked, and a retry starts the engine (%s fails)', async (which) => {
    const { deps, getState } = fakeDeps([]);
    const signerDestroy = jest.fn();
    (deps.keystore.unlock as jest.Mock).mockImplementation(async () => ({ destroy: signerDestroy }));
    const realCreate = deps.createEngine;
    const create = jest.fn(realCreate);
    deps.createEngine = create;
    const realSave = deps.state.save;
    if (which === 'createEngine') create.mockImplementationOnce(() => { throw enospc(); });
    else deps.state.save = () => Promise.reject(enospc());
    const d = createDispatcher(deps);

    await expect(d.handle(req('unlock', { passphrase: 'right' }), { owner: true })).rejects.toThrow(/ENOSPC/);
    expect(signerDestroy).toHaveBeenCalled();
    expect(deps.keystore.lock).toHaveBeenCalled();
    expect(getState().locked).toBe(true);
    for (const r of create.mock.results.filter((x) => x.type === 'return')) expect(r.value.start).not.toHaveBeenCalled();
    deps.state.save = realSave;
    await expect(d.handle(order('1'), { owner: false })).rejects.toMatchObject({ code: ERROR.LOCKED });

    await expect(d.handle(req('unlock', { passphrase: 'right' }), { owner: true })).resolves.toMatchObject({ result: { locked: false } });
    expect(create.mock.results.at(-1)!.value.start).toHaveBeenCalled();
    expect(getState().locked).toBe(false);
  });
});

describe('the network comes from the API host (CAN-2979)', () => {
  it('refuses plain http to the dev host before any engine or API call', async () => {
    const fetchImpl = jest.fn();
    await expect(defaultDeps({ ...DEFAULTS, baseUrl: 'http://api-dev.cancore.app', stateDir: '/nonexistent-botd' }, { fetchImpl })).rejects.toThrow(/must be an https URL/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ baseUrl: 'https://unknown.example', network: undefined }],
    [{ baseUrl: 'https://unknown.example', network: 'mainnet' as const }],
    [{ baseUrl: 'https://api.cancore.io.example', network: undefined }],
  ])('refuses %j, a host that is not a Cancore API, before any engine or API call', async (over) => {
    const fetchImpl = jest.fn();
    // stateDir does not exist: the refusal must come first, before anything is opened.
    await expect(defaultDeps({ ...DEFAULTS, stateDir: '/nonexistent-botd', ...over }, { fetchImpl })).rejects.toThrow(/not a Cancore API host/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ network: 'testnet' as const }],
    [{ network: 'mainnet' as const }],
    [{ baseUrl: 'https://api.cancore.io', network: 'devnet' as const }],
    [{ baseUrl: 'https://api-testnet.cancore.app', network: 'mainnet' as const }],
  ])('refuses %j: a network label that is not the host\'s', async (over) => {
    const fetchImpl = jest.fn();
    await expect(defaultDeps({ ...DEFAULTS, stateDir: '/nonexistent-botd', ...over }, { fetchImpl })).rejects.toThrow(/does not match/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['https://api-dev.cancore.app', undefined],
    ['https://api-testnet.cancore.app', undefined],
    ['https://api.cancore.io', undefined],
    ['https://api.cancore.io', 'mainnet' as const],
    ['https://api-testnet.cancore.app', 'testnet' as const],
  ])('starts on %s (network %s) without calling the API', async (baseUrl, network) => {
    const stateDir = mkdtempSync(join(tmpdir(), 'botd-net-'));
    try {
      const fetchImpl = jest.fn();
      const deps = await defaultDeps({ ...DEFAULTS, stateDir, baseUrl, ...(network && { network }) }, { fetchImpl });
      await expect(defaultDeps({ ...DEFAULTS, stateDir, baseUrl, ...(network && { network }) }, { fetchImpl })).rejects.toThrow(/Cannot lock/);
      await deps.audit.close();
      expect(deps.createEngine).toEqual(expect.any(Function));
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('hands the config\'s extra pins to the engine, and nothing when the config sets none', async () => {
    const seen: Record<string, unknown>[] = [];
    jest.resetModules();
    jest.doMock('./engine/index', () => ({ ...jest.requireActual('./engine/index'), createEngine: (o: Record<string, unknown>) => (seen.push(o), {}) }));
    const { defaultDeps: withFakeEngine } = await import('./daemon');
    const stateDir = mkdtempSync(join(tmpdir(), 'botd-pins-'));
    try {
      const pins = { network: 'testnet' as const, instrumentAdmins: { Amulet: ['DSO::1220aa'] }, networkFeeRecipients: ['op::1220bb'] };
      const testnet = await withFakeEngine({ ...DEFAULTS, stateDir, baseUrl: 'https://api-testnet.cancore.app', ...pins });
      testnet.createEngine({} as never, {} as never);
      await testnet.audit.close();
      const mainnet = await withFakeEngine({ ...DEFAULTS, stateDir, baseUrl: 'https://api.cancore.io' });
      mainnet.createEngine({} as never, {} as never);
      await mainnet.audit.close();
      expect(seen[0]).toMatchObject({ baseUrl: 'https://api-testnet.cancore.app', ...pins });
      expect(seen[1]).toMatchObject({ baseUrl: 'https://api.cancore.io' });
      expect(seen[1]).not.toHaveProperty('instrumentAdmins');
      expect(seen[1]).not.toHaveProperty('networkFeeRecipients');
    } finally {
      jest.dontMock('./engine/index');
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it.each([
    [{ baseUrl: 'https://api.cancore.io', network: 'devnet' }],
    [{ baseUrl: 'https://api-dev.cancore.app', network: 'mainnet' }],
  ])('refuses a loaded config %j: the host decides, a label cannot move it', async (file) => {
    const d = mkdtempSync(join(tmpdir(), 'botd-cfg-'));
    try {
      const path = join(d, 'config.json');
      writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
      const fetchImpl = jest.fn();
      await expect(defaultDeps({ ...loadConfig(path), stateDir: '/nonexistent-botd' }, { fetchImpl })).rejects.toThrow(/does not match/);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('refuses a state dir owned by another user, even with mode 0700 (X5, CAN-2833)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'botd-uid-'));
    const uid = jest.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      await expect(defaultDeps({ ...DEFAULTS, stateDir: d })).rejects.toThrow(/owned by this user/);
    } finally {
      uid.mockRestore();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('defaults to the dev API: mainnet, with real funds, only by an explicit baseUrl', () => {
    expect(DEFAULTS).toMatchObject({ baseUrl: 'https://api-dev.cancore.app' });
    expect(DEFAULTS).not.toHaveProperty('network');
  });
});

describe('BUG-1928 the gate decides on the state, limits and clock read after its network calls', () => {
  async function heldAt(method: 'referencePrices' | 'order') {
    const { deps, getState, audited } = fakeDeps([]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atFetch = new Promise<void>((r) => (reached = r));
    let fetches = 0;
    let take!: jest.Mock;
    const base = deps.createEngine;
    deps.createEngine = ((...a: Parameters<typeof base>) => {
      // Prices the fake order (1 CC for 1 USDCx) is within limits at, so only the limits can refuse it.
      const engine = { ...base(...a), referencePrices: async () => ({ 'CC/USDCx': '1' }), usdPrices: async () => ({ CC: '1', USDCx: '1' }) };
      take = engine.take as jest.Mock;
      const held = engine[method] as (...args: unknown[]) => Promise<unknown>;
      return { ...engine, [method]: async (...args: unknown[]) => (fetches++, reached(), await gate, held(...args)) };
    }) as never;
    const d = createDispatcher(deps);
    await d.handle(req('unlock', { passphrase: 'right' }), { owner: true });
    return { d, deps, getState, audited, atFetch, release, fetches: () => fetches, take: () => take };
  }

  it('limits and fills that change while prices are fetched reach the risk gate, and the command is counted at the later time', async () => {
    const { d, deps, getState, atFetch, release } = await heldAt('referencePrices');
    const sent = d.handle(order('1'), { owner: false });
    await atFetch;
    const tightened = { allowedPairs: [], perOrderUsd: '0' } as unknown as Limits;
    deps.limits.load = async () => tightened;
    await deps.state.save({ ...getState(), fills: [{ at: 1_000_000, instrument: 'CC', amount: '1', usdValue: '1' }] });
    deps.now = () => 1_040_000;
    release();
    await sent;
    const [, state, limits, now] = (deps.riskgate as jest.Mock).mock.calls.at(-1);
    expect(limits).toMatchObject(tightened);
    expect(state.fills).toHaveLength(1);
    expect(now).toBe(1_040_000);
    expect(getState().recentCommands).toContain(1_040_000);
  });

  it('a paused daemon refuses before it asks the API for prices', async () => {
    const { d, deps, getState, fetches, release } = await heldAt('referencePrices');
    release();
    await deps.state.save({ ...getState(), paused: true });
    await expect(d.handle(order('1'), { owner: false })).rejects.toMatchObject({ code: ERROR.PAUSED });
    expect(fetches()).toBe(0);
  });

  it('a pause that lands while prices are fetched is refused by the gate itself and not counted', async () => {
    const { d, deps, getState, audited, atFetch, release } = await heldAt('referencePrices');
    const commands = getState().recentCommands.length;
    const sent = d.handle(order('1'), { owner: false });
    await atFetch;
    await deps.state.save({ ...getState(), paused: true });
    release();
    await expect(sent).rejects.toMatchObject({ code: ERROR.PAUSED });
    expect(audited.filter((e) => e.method === 'order.make').map((e) => e.decision)).toEqual(['deny']);
    expect(getState().recentCommands).toHaveLength(commands);
  });

  it('a take whose pair the owner removes while the order is read is refused', async () => {
    const { d, deps, audited, atFetch, release, take } = await heldAt('order');
    deps.limits.load = async () => ({
      allowedPairs: ['CC/USDCx'], maxOrderAmount: { CC: '100' }, maxOrderNotional: { USDCx: '15' }, maxDailyVolume: { CC: '1000' }, maxPosition: { CC: '500' },
      maxOpenOrders: 3, maxPriceDeviationBps: 100, maxCommandsPerMinute: 5, perOrderUsd: '1000', perDayUsd: '100000', usdCapsOptOut: false,
    });
    const sent = d.handle(req('order.take', { orderId: 'x', amount: '1' }), { owner: false });
    await atFetch;
    deps.limits.load = async () => ({ allowedPairs: [] }) as unknown as Limits;
    release();
    await expect(sent).rejects.toMatchObject({ code: ERROR.DENIED, data: { reason: 'no_rule' } });
    expect(audited.filter((e) => e.method === 'order.take').map((e) => e.decision)).toEqual(['deny']);
    expect(take()).not.toHaveBeenCalled();
  });
});
