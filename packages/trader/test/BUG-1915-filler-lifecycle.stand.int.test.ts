/**
 * BUG-1915, against the real filler-gateway and chain of the intent stand: `stop()` ends the filler for good. A stop
 * while `start()` still probes the chain's finality tag rejects that `start()` with `FillerStoppedError` and starts
 * nothing — no login, no socket, no sweep reading the chain — and a `start()` after `stop()` does not bring the
 * delivery and Settler sweeps back.
 *
 *   INTENT_STAND_ENV=<stand env> npx jest --selectProjects int --runInBand packages/trader/test/BUG-1915-filler-lifecycle.stand.int.test.ts
 */
import { FillerStoppedError } from '../src/filler/errors';
import type { FillerEvent, StageEvent } from '../src/filler/events';
import type { EvmRpc, EvmRpcRequest } from '../src/filler/rpc';
import type { HttpFetch, WebSocketFactory } from '../src/filler/runtime';
import { env } from './stand/canton-ledger';
import { GATEWAY_KEYS, httpRpc, nativeWebSocket, sleep, standFiller, standSuite, until, type StandFiller } from './stand/filler-gateway';

/** Every chain read, gateway request and socket of one filler, counted; the `finalized` probe held until released. */
function watched() {
  const rpc = httpRpc(env('EVM_RPC_URL'));
  let releaseProbe!: () => void;
  const probe = new Promise<void>((resolve) => (releaseProbe = resolve));
  const counts = { rpc: 0, http: 0, sockets: 0 };
  const chain: EvmRpc = {
    label: 'watched-anvil',
    request: async <T,>(request: EvmRpcRequest): Promise<T> => {
      counts.rpc++;
      if (request.method === 'eth_getBlockByNumber' && request.params?.[0] === 'finalized') await probe;
      return rpc.request<T>(request);
    },
  };
  const fetch: HttpFetch = (url, request) => {
    counts.http++;
    return (globalThis.fetch as unknown as HttpFetch)(url, request);
  };
  const webSocket: WebSocketFactory = (url, handlers, protocols) => {
    counts.sockets++;
    return nativeWebSocket(url, handlers, protocols);
  };
  return { chain, fetch, webSocket, counts, releaseProbe };
}

const authenticated = (stand: StandFiller) => stand.events.events.filter((e: FillerEvent): e is StageEvent => e.type === 'stage' && e.stage === 'authenticated');

standSuite('BUG-1915: stop() ends the filler for good', GATEWAY_KEYS, () => {
  let stand: StandFiller | undefined;
  afterEach(async () => {
    await stand?.filler.stop();
    stand = undefined;
  });

  test('BUG-1915: stop() during the finality probe rejects start() with FillerStoppedError and starts nothing', async () => {
    const w = watched();
    stand = standFiller({ rpc: [w.chain], fetch: w.fetch, webSocket: w.webSocket, openConfirmations: 'finalized' });
    const started = stand.filler.start();
    started.catch(() => undefined);
    await until('the finality probe', async () => (w.counts.rpc > 0 ? true : undefined), 10_000, stand.diagnostics);
    await stand.filler.stop();
    w.releaseProbe();

    const outcome = await Promise.race([started.then(() => 'resolved', (error: unknown) => error), sleep(10_000).then(() => 'still pending')]);
    expect(outcome).toBeInstanceOf(FillerStoppedError);
    const afterStop = { ...w.counts };
    // A resurrected delivery sweep resumes from the chain at once, and the Settler sweeps on its own.
    await sleep(5_000);
    expect(w.counts).toEqual(afterStop);
    expect(w.counts.sockets).toBe(0);
    expect(w.counts.http).toBe(0);
  }, 60_000);

  test('BUG-1915: start() again returns the same login; after stop() it rejects and nothing touches the chain or filler-gateway', async () => {
    const w = watched();
    w.releaseProbe();
    stand = standFiller({ rpc: [w.chain], fetch: w.fetch, webSocket: w.webSocket });
    await stand.filler.start();
    await until('the first auth.ok', async () => authenticated(stand!)[0], 60_000, stand.diagnostics);
    await stand.filler.start();
    expect(w.counts.sockets).toBe(1);

    await stand.filler.stop();
    await expect(stand.filler.start()).rejects.toBeInstanceOf(FillerStoppedError);
    const afterStop = { ...w.counts };
    await sleep(20_000);
    expect(w.counts).toEqual(afterStop);
    expect(authenticated(stand)).toHaveLength(1);
  }, 120_000);
});
