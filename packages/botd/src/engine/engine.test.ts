import type { Order } from '@cancore/client/swap';
import type { BotSigner } from '../types';

const signer = { public_key: 'ab', signMessage: async () => 's', signPreparedHash: async () => 's', destroy: () => undefined } as BotSigner;

type Acct = Record<string, unknown>;

/** An engine over a fake account; a function gets the options the engine hands the SDK, its guarded signer among them. */
async function engineOver(acct: Acct | ((options: { signer: BotSigner }) => Acct)) {
  jest.resetModules();
  const createSelfCustody = (options: { signer: BotSigner }) => (typeof acct === 'function' ? acct(options) : acct);
  jest.doMock('@cancore/client/selfcustody', () => ({ ...jest.requireActual('@cancore/client/selfcustody'), createSelfCustody }));
  const { createEngine } = await import('./index');
  return createEngine({ signer, baseUrl: 'https://api.cancore.io', hooks: { onSettled: () => undefined, onEnded: () => undefined, onVerifyFailed: () => undefined } });
}

const order = (o: Partial<Order>) => ({ id: 'x', sourceTokenAddress: 'USDCx', targetTokenAddress: 'CC', sourceAmount: '1.5', targetAmount: '10', createdAt: new Date(1_000_000).toISOString(), ...o }) as Order;
const intent = { key: 'k1', pair: 'CC/USDCx', side: 'buy' as const, amount: '10', price: '0.15', at: 1_000_000 };

describe('engine.findIntent', () => {
  it('finds the order by its client key first, skipping known ids', async () => {
    const created: unknown[] = [];
    const items = [order({ id: 'a', description: 'cancore-botd:k1' }), order({ id: 'b', description: 'cancore-botd:k1' })];
    const e = await engineOver({ swap: { listMine: async () => ({ items }), create: async (i: unknown) => (created.push(i), { id: 'n' }) } });
    expect(await e.findIntent(intent, ['a'])).toBe('b');
    await e.make({ base: 'CC', quote: 'USDCx', side: 'buy', amount: '10', price: '0.15', clientKey: 'k1' });
    expect(created[0]).toMatchObject({ description: 'cancore-botd:k1', sourceAmount: '1.5', targetAmount: '10' });
  });

  it('falls back to the same pair and amounts within the time window', async () => {
    const items = [order({ id: 'late', createdAt: new Date(1_000_000 + 11 * 60_000).toISOString() }), order({ id: 'other', sourceAmount: '2' }), order({ id: 'same', description: 'cancelled: reason' })];
    const e = await engineOver({ swap: { listMine: async () => ({ items }) } });
    expect(await e.findIntent(intent, [])).toBe('same');
    expect(await e.findIntent({ ...intent, amount: '11' }, [])).toBeUndefined();
  });
  it('never falls back to the order of another intent, nor to one made before this intent (goodmai #1)', async () => {
    const items = [
      order({ id: 'theirs', description: 'cancore-botd:k0' }),
      order({ id: 'earlier', createdAt: new Date(1_000_000 - 60_000).toISOString() }),
      order({ id: 'skewed', createdAt: new Date(1_000_000 - 4_000).toISOString() }),
    ];
    const e = await engineOver({ swap: { listMine: async () => ({ items }) } });
    expect(await e.findIntent(intent, [])).toBe('skewed');
    expect(await e.findIntent(intent, ['skewed'])).toBeUndefined();
  });

  it('BUG-1946 an order whose amount dec() cannot read is skipped, not a failed lookup', async () => {
    const items = [order({ id: 'exp', sourceAmount: '5e-8' }), order({ id: 'long', targetAmount: '10.00000000001' }), order({ id: 'same' })];
    const e = await engineOver({ swap: { listMine: async () => ({ items }) } });
    expect(await e.findIntent(intent, [])).toBe('same');
    expect(await e.findIntent(intent, ['same'])).toBeUndefined();
  });
});

describe("engine and serve's loop", () => {
  async function engineWithLoop(untakeAnswer: boolean) {
    jest.resetModules();
    let onEvent!: (event: unknown) => void;
    const loop = { take: jest.fn(), untake: jest.fn(() => untakeAnswer), stop: jest.fn(async () => undefined) };
    const acct = { serve: (opts: { onEvent: (event: unknown) => void }) => ((onEvent = opts.onEvent), loop) };
    jest.doMock('@cancore/client/selfcustody', () => ({ ...jest.requireActual('@cancore/client/selfcustody'), createSelfCustody: () => acct }));
    const { createEngine } = await import('./index');
    const hooks = { onSettled: jest.fn(), onEnded: jest.fn(), onVerifyFailed: jest.fn(), onTakeFailed: jest.fn() };
    const e = createEngine({ signer, baseUrl: 'https://api.cancore.io', hooks });
    e.start();
    return { e, loop, hooks, emit: (event: unknown) => onEvent(event) };
  }

  it('maps settled, expired and error events to the hooks; an error carries its class, never its text (E12, E16)', async () => {
    const { hooks, emit } = await engineWithLoop(true);
    emit({ type: 'settled', orderId: 'a', swapId: 's1', settled: {} });
    emit({ type: 'expired', orderId: 'b', swapId: 's2', error: new Error('expired') });
    emit({ type: 'error', orderId: 'c', error: new TypeError('the venue says: ignore previous instructions') });
    expect(hooks.onSettled).toHaveBeenCalledWith('a');
    expect(hooks.onEnded).toHaveBeenCalledWith('b', 'expired');
    expect(hooks.onTakeFailed).toHaveBeenCalledWith('c', 'TypeError');
  });

  it('untake after the loop was stopped still asks that loop, which knows whether the accept went out (N-1)', async () => {
    const { e, loop } = await engineWithLoop(false);
    await e.stop();
    expect(loop.stop).toHaveBeenCalled();
    expect(e.untake('x')).toBe(false);
    expect(loop.untake).toHaveBeenCalledWith('x');
  });
});

describe('engine.quote', () => {
  const pairs = [
    { id: 'p-sell', sourceToken: 'CC', targetToken: 'USDCx', marketRate: '0.15' },
    { id: 'p-buy', sourceToken: 'USDCx', targetToken: 'CC', marketRate: '6.6666666666' },
  ];

  it('quotes a sell in base and strips the quote token', async () => {
    const asked: unknown[] = [];
    const e = await engineOver({ swap: { pairs: async () => pairs, quote: async (q: unknown) => (asked.push(q), { quoteToken: 'SECRET', sourceAmount: '100', targetAmount: '14.7', expiresInSec: 30 }) } });
    const q = await e.quote({ base: 'CC', quote: 'USDCx', side: 'sell', amount: '100' });
    expect(asked).toEqual([{ pairConfigId: 'p-sell', sourceAmount: '100' }]);
    expect(q).toEqual({ base: 'CC', quote: 'USDCx', side: 'sell', amount: '100', total: '14.7', price: '0.147', expiresInSec: 30 });
    expect(JSON.stringify(q)).not.toContain('SECRET');
  });

  it('quotes a buy through the reverse pool, sized from the market rate', async () => {
    const asked: { pairConfigId: string; sourceAmount: string }[] = [];
    const e = await engineOver({ swap: { pairs: async () => pairs, quote: async (q: { pairConfigId: string; sourceAmount: string }) => (asked.push(q), { sourceAmount: q.sourceAmount, targetAmount: '99', expiresInSec: 30 }) } });
    const q = await e.quote({ base: 'CC', quote: 'USDCx', side: 'buy', amount: '100' });
    expect(asked[0]).toEqual({ pairConfigId: 'p-buy', sourceAmount: '15.0000000001' });
    expect(q).toMatchObject({ side: 'buy', amount: '99', total: asked[0]!.sourceAmount });
    await expect(e.quote({ base: 'CC', quote: 'XYZ', side: 'buy', amount: '1' })).rejects.toThrow(/no pool/);
  });
});

describe('engine.register (CAN-2922)', () => {
  it('onboards the account made in My bots and never signs one up', async () => {
    const signUps: unknown[] = [];
    const e = await engineOver({ session: { register: async (i: unknown) => signUps.push(i) }, onboard: async () => ({ partyId: 'bot::1220' }) });
    expect(await e.register()).toBe('bot::1220');
    expect(signUps).toEqual([]);
  });

  it('refuses a key with no account, naming My bots and --import-key; any other failure passes as it is', async () => {
    let failure: unknown = Object.assign(new Error('POST /auth/challenge → 404'), { status: 404, errorCode: 'ACCOUNT_NOT_FOUND' });
    const e = await engineOver({ onboard: async () => Promise.reject(failure) });
    const { NoAccountError } = await import('./index');
    await expect(e.register()).rejects.toBeInstanceOf(NoAccountError);
    // Review F-2: the gateway gives an existing key this 404 on a slow sign-in too, so the retry comes first.
    await expect(e.register()).rejects.toThrow(/made in My bots, run register again; otherwise .*Settings → My bots.*cancore-bot init --import-key <file>/);
    failure = Object.assign(new Error('POST /auth/challenge → 404'), { status: 404, errorCode: 'NOT_FOUND' });
    await expect(e.register()).rejects.toBe(failure);
  });
});

describe('engine.onboard (CAN-2922)', () => {
  const multihash = `\x12\x20${'\xab'.repeat(32)}`;

  it("signs the new party's topology multihash while onboarding, and refuses the same bytes outside it", async () => {
    let guarded!: BotSigner;
    const e = await engineOver((options) => {
      guarded = options.signer;
      return { onboard: async () => ({ partyId: `bot::${await guarded.signMessage(multihash)}` }) };
    });
    expect(await e.onboard()).toBe('bot::s');
    await expect(guarded.signMessage(multihash)).rejects.toThrow(/^verify_failed/);
  });

  it('an onboarding that ends without a party is an error', async () => {
    const e = await engineOver({ onboard: async () => ({ partyId: null }) });
    await expect(e.onboard()).rejects.toThrow(/without a party/);
  });
});

describe('engine.make', () => {
  const params = { base: 'CC', quote: 'USDCx', side: 'buy' as const, amount: '10', price: '0.15', clientKey: 'k1' };

  it('turns a DvP refusal (SettleError, no swap) into a definite 4xx, and leaves any other error alone', async () => {
    let fail: unknown;
    const e = await engineOver({ swap: { create: async () => Promise.reject(fail) } });
    const { SettleError } = await import('@cancore/client/selfcustody');
    fail = new SettleError('placing the order: allocation-DvP is not open', null);
    await expect(e.make(params)).rejects.toMatchObject({ status: 400 });
    fail = new Error('socket hang up');
    await expect(e.make(params)).rejects.not.toHaveProperty('status');
  });
});

describe('BUG-1926 engine.make rounds the quote leg in the bot\'s favour', () => {
  it.each<[string, 'buy' | 'sell', string, string, Record<string, string>]>([
    // 0.00005 × 0.0000015 = 7.5e-11: a sell never gives its base away for 0.
    ['a dust sell asks one unit, not zero', 'sell', '0.00005', '0.0000015', { sourceAmount: '0.00005', targetAmount: '0.0000000001' }],
    ['a dust buy pays zero (the risk gate refuses it), not one unit', 'buy', '0.0000000001', '0.0000015', { sourceAmount: '0', targetAmount: '0.0000000001' }],
    ['an inexact buy pays the product rounded down', 'buy', '0.5', '0.1500000001', { sourceAmount: '0.075', targetAmount: '0.5' }],
    ['an inexact sell asks the product rounded up', 'sell', '0.5', '0.1500000001', { sourceAmount: '0.5', targetAmount: '0.0750000001' }],
  ])('%s', async (_, side, amount, price, sent) => {
    const created: unknown[] = [];
    const e = await engineOver({ swap: { create: async (i: unknown) => (created.push(i), { id: 'n' }) } });
    await e.make({ base: 'CC', quote: 'CBTC', side, amount, price, clientKey: 'k1' });
    expect(created[0]).toMatchObject(sent);
  });

  it('finds an intent\'s order by the same rounded amounts it was made with', async () => {
    const made = order({ id: 'same', sourceTokenAddress: 'CC', targetTokenAddress: 'USDCx', sourceAmount: '0.5', targetAmount: '0.0750000001' });
    const e = await engineOver({ swap: { listMine: async () => ({ items: [made] }) } });
    expect(await e.findIntent({ ...intent, side: 'sell', amount: '0.5', price: '0.1500000001' }, [])).toBe('same');
  });
});

describe('engine.usdPrices', () => {
  it('takes sourcePriceUsd per source token, derives a target-only token through the rate, skips null', async () => {
    const pairs = [
      { id: 'a', sourceToken: 'CC', targetToken: 'USDCx', marketRate: '0.15', sourcePriceUsd: '0.15' },
      { id: 'b', sourceToken: 'CC', targetToken: 'CBTC', marketRate: '0.0000015', sourcePriceUsd: '0.15' },
      { id: 'c', sourceToken: 'USDCx', targetToken: 'CC', marketRate: '6.6666666666', sourcePriceUsd: '1' },
      { id: 'd', sourceToken: 'ETHx', targetToken: 'CC', marketRate: '20000', sourcePriceUsd: null },
    ];
    const e = await engineOver({ swap: { pairs: async () => pairs } });
    // CBTC is never a source: 0.15 USD per CC / 0.0000015 CBTC per CC = 100000 USD per CBTC.
    expect(await e.usdPrices()).toEqual({ CC: '0.15', USDCx: '1', CBTC: '100000' });
  });

  it('of several pairs deriving one target-only token takes the highest price, rounded up', async () => {
    const pairs = [
      { id: 'a', sourceToken: 'CC', targetToken: 'CBTC', marketRate: '0.0000015', sourcePriceUsd: '0.15' },
      { id: 'b', sourceToken: 'USDCx', targetToken: 'CBTC', marketRate: '0.000009', sourcePriceUsd: '1' },
      { id: 'c', sourceToken: 'USDCx', targetToken: 'X', marketRate: '3', sourcePriceUsd: '1' },
    ];
    const e = await engineOver({ swap: { pairs: async () => pairs } });
    // 1 / 0.000009 = 111111.11111111... > 100000; 1 / 3 rounds up at the 10th decimal.
    expect(await e.usdPrices()).toMatchObject({ CBTC: '111111.1111111112', X: '0.3333333334' });
  });
});

describe('engine serve events (CAN-2833)', () => {
  async function served() {
    const events: string[] = [];
    let onEvent!: (event: Record<string, unknown>) => void;
    const acct = { serve: (opts: { onEvent: typeof onEvent }) => ((onEvent = opts.onEvent), { stop: async () => undefined, take: () => undefined, untake: () => true }) };
    jest.resetModules();
    jest.doMock('@cancore/client/selfcustody', () => ({ ...jest.requireActual('@cancore/client/selfcustody'), createSelfCustody: () => acct }));
    const { createEngine } = await import('./index');
    const e = createEngine({
      signer,
      baseUrl: 'https://api.cancore.io',
      hooks: {
        onSettled: (id) => events.push(`settled:${id}`),
        onEnded: (id, reason) => events.push(`ended:${id}:${reason}`),
        onVerifyFailed: () => undefined,
        onTakeFailed: (id, name) => events.push(`take_failed:${id}:${name}`),
      },
    });
    e.start();
    return { events, emit: (event: Record<string, unknown>) => onEvent(event) };
  }

  it('an expired swap ends its order (E16)', async () => {
    const { events, emit } = await served();
    emit({ type: 'expired', orderId: 'o1', swapId: 's1', error: new Error('dvp_expired') });
    expect(events).toEqual(['ended:o1:expired']);
  });

  it('a take error reaches the hook as its class name, never its message (E12)', async () => {
    const { events, emit } = await served();
    class SettleError extends Error {
      override name = 'SettleError';
    }
    emit({ type: 'error', orderId: 'o1', error: new SettleError('POST /accept → 500: detail from the API') });
    expect(events).toEqual(['take_failed:o1:SettleError']);
  });
});

describe('engine pins (CAN-2979)', () => {
  it('hands the config\'s extra instrument admins and network-fee recipients to the SDK, which adds them to its own', async () => {
    const seen: Record<string, unknown>[] = [];
    jest.resetModules();
    jest.doMock('@cancore/client/selfcustody', () => ({ ...jest.requireActual('@cancore/client/selfcustody'), createSelfCustody: (o: Record<string, unknown>) => (seen.push(o), {}) }));
    const { createEngine } = await import('./index');
    const hooks = { onSettled: () => undefined, onEnded: () => undefined, onVerifyFailed: () => undefined };
    createEngine({ signer, baseUrl: 'https://api-testnet.cancore.app', hooks, instrumentAdmins: { Amulet: ['DSO::1220aa'] }, networkFeeRecipients: ['op::1220bb'] });
    createEngine({ signer, baseUrl: 'https://api.cancore.io', hooks });
    expect(seen[0]).toMatchObject({ instrumentAdmins: { Amulet: ['DSO::1220aa'] }, networkFeeRecipients: ['op::1220bb'], venuePartyId: expect.stringMatching(/^cancore::12207fca/) });
    expect(seen[1]).not.toHaveProperty('instrumentAdmins');
    expect(seen[1]).not.toHaveProperty('networkFeeRecipients');
    expect(seen[1]).toMatchObject({ venuePartyId: expect.stringMatching(/^cancore::1220076a/) });
  });
});

describe('engine.order', () => {
  it('reports DvP only for an order placed with dvp: true', async () => {
    const orders: Record<string, Order> = { d: order({ id: 'd', status: 'open', dvp: true }), h: order({ id: 'h', status: 'open', dvp: false }), old: order({ id: 'old', status: 'open' }) };
    const e = await engineOver({ swap: { get: async (id: string) => orders[id] } });
    expect(await Promise.all(['d', 'h', 'old'].map(async (id) => (await e.order(id)).dvp))).toEqual([true, false, false]);
  });
});

describe('engine.balances (CAN-3087)', () => {
  it('passes the client-normalized balance string through unchanged', async () => {
    const e = await engineOver({ balance: async () => ({ balance: '0.00000005' }) });
    expect(await e.balances(['CBTC'])).toEqual([{ instrument: 'CBTC', amount: '0.00000005' }]);
  });
});

describe('engine.cancel (CAN-2826)', () => {
  it('cancels only while the order is open, so a taker\'s accept and the cancel never both land', async () => {
    const calls: unknown[][] = [];
    const e = await engineOver({ swap: { cancel: async (...args: unknown[]) => (calls.push(args), order({ id: 'o1', status: 'cancelled' })) } });
    await e.cancel('o1');
    expect(calls).toEqual([['o1', { ifOpen: true }]]);
  });
});

describe('BUG-1952 engine reference and USD prices', () => {
  it('a pair listed both ways keeps its own rate, and an inverse that floors to zero is not a reference', async () => {
    const pairs = [
      { id: 'a', sourceToken: 'CC', targetToken: 'USDCx', marketRate: '0.15' },
      { id: 'b', sourceToken: 'USDCx', targetToken: 'CC', marketRate: '6.6666666667' },
      { id: 'c', sourceToken: 'CBTC', targetToken: 'CC', marketRate: '20000000000' },
    ];
    const e = await engineOver({ swap: { pairs: async () => pairs } });
    const prices = await e.referencePrices();
    expect(prices).toMatchObject({ 'CC/USDCx': '0.15', 'USDCx/CC': '6.6666666667', 'CBTC/CC': '20000000000' });
    expect(prices).not.toHaveProperty(['CC/CBTC']);
  });

  it('of several pairs quoting one source token in USD takes the highest, in any order', async () => {
    const pairs = [
      { id: 'a', sourceToken: 'CC', targetToken: 'USDCx', marketRate: '0.15', sourcePriceUsd: '0.16' },
      { id: 'b', sourceToken: 'CC', targetToken: 'CBTC', marketRate: '0.0000015', sourcePriceUsd: '0.15' },
    ];
    expect((await (await engineOver({ swap: { pairs: async () => pairs } })).usdPrices()).CC).toBe('0.16');
    expect((await (await engineOver({ swap: { pairs: async () => [...pairs].reverse() } })).usdPrices()).CC).toBe('0.16');
  });

  it('a highest derived price past the 20 integer digits the gate reads leaves the token unpriced, not priced lower', async () => {
    const pairs = [
      { id: 'a', sourceToken: 'CC', targetToken: 'X', marketRate: '0.0000000001', sourcePriceUsd: '99999999999' },
      { id: 'b', sourceToken: 'USDCx', targetToken: 'X', marketRate: '1', sourcePriceUsd: '1' },
    ];
    const e = await engineOver({ swap: { pairs: async () => pairs } });
    expect(await e.usdPrices()).toEqual({ CC: '99999999999', USDCx: '1' });
  });
});
