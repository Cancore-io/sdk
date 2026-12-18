/**
 * BUG-1975 against the real filler-gateway of the intent stand: a `GET /v1/filler/tickets` that never answers is given
 * up after `TICKET_PULL_TIMEOUT_MS`, so the ticket pull after a dropped socket reaches filler-gateway again, and
 * `stop()` is not held by it. The hang is made on the filler's side, by holding the real gateway's answer to the first
 * pull after login.
 *
 *   INTENT_STAND_ENV=<stand env> npx jest --selectProjects int --runInBand -- packages/trader/test/BUG-1975-ticket-pull-timeout.stand.int.test.ts
 */
import { TICKET_PULL_TIMEOUT_MS } from '../src/filler/protocol/client';
import type { FillerSocket, HttpFetch } from '../src/filler/runtime';
import { GATEWAY_KEYS, nativeWebSocket, sleep, standFiller, standSuite, until } from './stand/filler-gateway';

const TICKETS = '/v1/filler/tickets';

/** The real fetch, except that the first ticket pull's answer is held until `release()`; records every ticket pull sent and answered. */
function holdingFirstPull() {
  const state = { sent: 0, pulls: 0, answered: [] as number[] };
  let release: () => void = () => undefined;
  const fetchThrough: HttpFetch = async (url, request) => {
    if (new URL(url).pathname === TICKETS) state.sent++;
    const answer = await fetch(url, request as RequestInit);
    if (new URL(url).pathname !== TICKETS) return answer;
    if (state.pulls++ === 0) await new Promise<void>((resolve) => (release = resolve));
    state.answered.push(answer.status);
    return answer;
  };
  return { fetch: fetchThrough, state, release: () => release() };
}

function standOn(fetchThrough: HttpFetch) {
  const sockets: FillerSocket[] = [];
  const s = standFiller({
    fetch: fetchThrough,
    webSocket: (url, handlers, protocols) => {
      const socket = nativeWebSocket(url, handlers, protocols);
      sockets.push(socket);
      return socket;
    },
  });
  return { ...s, sockets };
}

standSuite('BUG-1975: a ticket pull filler-gateway never answers', GATEWAY_KEYS, () => {
  test('TC-SDK-1975-STAND-01: given up after TICKET_PULL_TIMEOUT_MS — the pull after a dropped socket reaches filler-gateway again', async () => {
    const http = holdingFirstPull();
    const s = standOn(http.fetch);
    try {
      await s.filler.start();
      await until('the pull after login sent', async () => (http.state.pulls > 0 ? true : undefined), 20_000, s.diagnostics);
      await sleep(TICKET_PULL_TIMEOUT_MS + 1_000);
      expect(http.state.answered).toEqual([]);

      s.sockets.at(-1)!.close(1000, 'BUG-1975 drop');
      await until('a ticket pull answered after the hung one', async () => (http.state.answered.length > 0 ? true : undefined), 30_000, s.diagnostics);
      expect(http.state.answered[0]).toBe(200);
    } finally {
      await s.filler.stop();
    }
  }, 120_000);

  test('TC-SDK-1975-STAND-02: stop() is not held by it for longer than TICKET_PULL_TIMEOUT_MS, and its answer after stop() sends nothing more', async () => {
    const http = holdingFirstPull();
    const s = standOn(http.fetch);
    let began: number | undefined;
    try {
      await s.filler.start();
      await until('the pull after login sent', async () => (http.state.pulls > 0 ? true : undefined), 20_000, s.diagnostics);
      began = Date.now();
    } finally {
      await s.filler.stop();
    }
    expect(Date.now() - began!).toBeLessThanOrEqual(TICKET_PULL_TIMEOUT_MS + 2_000);

    http.release();
    await until('the held pull answered', async () => (http.state.answered.length > 0 ? true : undefined), 10_000);
    await sleep(2_000);
    expect(http.state.sent).toBe(1);
  }, 120_000);
});
