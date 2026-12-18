/**
 * BUG-1914, against the real filler-gateway of the intent stand: a close the SDK starts itself — a missed heartbeat or
 * a socket error — settles the session without the adapter's close event. The socket here is the native one wrapped
 * so that, once muted, it delivers nothing more: no frame (filler-gateway's pings stop arriving, as on a half-open TCP
 * connection) and no close (an adapter that never reports one); on a socket error its `close` also throws. The SDK
 * must still report the disconnect, which turns the REST fallback on, and log in again on a fresh socket.
 *
 *   INTENT_STAND_ENV=<stand env> npx jest --selectProjects int --runInBand packages/trader/test/BUG-1914-session-self-close.stand.int.test.ts
 */
import type { FillerEvent, FillerStage, StageEvent } from '../src/filler/events';
import type { FillerSocketHandlers, WebSocketFactory } from '../src/filler/runtime';
import { CLOSE_HEARTBEAT, CLOSE_SOCKET_ERROR } from '../src/filler/protocol/session';
import { GATEWAY_KEYS, nativeWebSocket, standFiller, standSuite, until, type StandFiller } from './stand/filler-gateway';

interface MutableSocket {
  /** From here on the socket reports nothing; with `closeThrows` its `close` also throws (after closing for real). */
  mute(options?: { closeThrows?: boolean }): void;
  /** The socket reports an error, as the adapter would. */
  error(error: unknown): void;
}

function mutableSockets(): { factory: WebSocketFactory; sockets: MutableSocket[] } {
  const sockets: MutableSocket[] = [];
  const factory: WebSocketFactory = (url, handlers: FillerSocketHandlers, protocols) => {
    let muted = false;
    let closeThrows = false;
    const inner = nativeWebSocket(
      url,
      {
        onOpen: () => handlers.onOpen(),
        onMessage: (text) => !muted && handlers.onMessage(text),
        onClose: (code, reason) => !muted && handlers.onClose(code, reason),
        onError: (error) => !muted && handlers.onError(error),
      },
      protocols,
    );
    sockets.push({
      mute: (options = {}) => {
        muted = true;
        closeThrows = options.closeThrows ?? false;
      },
      error: (error) => handlers.onError(error),
    });
    return {
      send: (text) => inner.send(text),
      close: (code, reason) => {
        inner.close(code, reason);
        if (closeThrows) throw new Error('close refused by the adapter');
      },
    };
  };
  return { factory, sockets };
}

const stages = (stand: StandFiller, stage: FillerStage) => stand.events.events.filter((e: FillerEvent): e is StageEvent => e.type === 'stage' && e.stage === stage);

standSuite('BUG-1914: an SDK-initiated close settles the session without the adapter', GATEWAY_KEYS, () => {
  let stand: StandFiller | undefined;
  let ws: ReturnType<typeof mutableSockets>;

  const startOnStand = async () => {
    ws = mutableSockets();
    stand = standFiller({ webSocket: ws.factory });
    await stand.filler.start();
    await until('the first auth.ok', async () => stages(stand!, 'authenticated')[0], 60_000, stand.diagnostics);
  };
  afterEach(async () => {
    await stand?.filler.stop();
    stand = undefined;
  });

  test('BUG-1914: filler-gateway goes silent and the close is never reported — disconnected (4500), then a new login', async () => {
    await startOnStand();
    const s = stand!;
    const heartbeatIntervalMs = Number(stages(s, 'authenticated')[0]!.detail?.heartbeatIntervalMs);
    ws.sockets[0]!.mute();
    // Three silent intervals, plus up to one more until the timer looks, plus margin.
    const disconnected = await until('the disconnect after missed heartbeats', async () => stages(s, 'disconnected')[0], heartbeatIntervalMs * 5, s.diagnostics);
    expect(disconnected.detail?.code).toBe(CLOSE_HEARTBEAT);
    await until('a login on a fresh socket', async () => stages(s, 'authenticated')[1], 60_000, s.diagnostics);
    expect(ws.sockets.length).toBeGreaterThanOrEqual(2);
    expect(stages(s, 'disconnected')).toHaveLength(1);
  }, 240_000);

  test('BUG-1914: a socket error whose close throws — disconnected (4503), then a new login', async () => {
    await startOnStand();
    const s = stand!;
    ws.sockets[0]!.mute({ closeThrows: true });
    ws.sockets[0]!.error(new Error('read ECONNRESET'));
    const disconnected = await until('the disconnect after the socket error', async () => stages(s, 'disconnected')[0], 5_000, s.diagnostics);
    expect(disconnected.detail?.code).toBe(CLOSE_SOCKET_ERROR);
    expect(s.logger.entries).toContainEqual(expect.objectContaining({ message: 'filler-gateway: close failed' }));
    await until('a login on a fresh socket', async () => stages(s, 'authenticated')[1], 60_000, s.diagnostics);
    expect(stages(s, 'disconnected')).toHaveLength(1);
  }, 120_000);
});
