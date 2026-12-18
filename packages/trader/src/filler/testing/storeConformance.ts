import type { Hex, TicketIssuedCanton } from '@cancore/contracts';
import { type AttestationRecord, type FillerStore, type FillRecord, type InFlightTransaction, PROOF_AFTER_REFUND_MS, type TicketRecord } from '../store';

/** Runner-independent cases. Give each case a fresh store and your runner's deep equality assertion. */
export interface FillerStoreConformanceCase {
  name: string;
  run(store: FillerStore, equal: (actual: unknown, expected: unknown) => void): Promise<void>;
}

const ORDER: Hex = `0x${'ab'.repeat(32)}`;
const orderAt = (i: number): Hex => `0x${String(10 + i).repeat(32)}`;
const ADDRESS: Hex = `0x${'11'.repeat(20)}`;
const ticket = (state: TicketRecord['state']): TicketRecord => ({ orderHash: ORDER, attempt: 0, state, updatedAtMs: 1 });
const fill: FillRecord = { orderHash: ORDER, attempt: 0, chain: 'eip155:1', txRef: '', amount: '100', state: 'pending', owner: 'replica-a', leaseUntilMs: 500, updatedAtMs: 1 };

export const fillerStoreConformance: readonly FillerStoreConformanceCase[] = [
  {
    name: 'ticket checking and delivery timestamps survive a read',
    async run(store, equal) {
      const record: TicketRecord = { ...ticket('checking'), issuedAtMs: 7, sentAtMs: 8, unsent: true };
      await store.withOrder(ORDER, (tx) => tx.putTicket(record));
      equal(await store.withOrder(ORDER, (tx) => tx.getTicket(0)), record);
      equal(await store.withOrder(ORDER, (tx) => tx.listTickets()), [record]);
    },
  },
  {
    name: 'all fill states retain recovery and inclusion metadata',
    async run(store, equal) {
      for (const state of ['pending', 'sent', 'included', 'confirmed', 'failed'] as const) {
        const record: FillRecord = {
          ...fill, state, received: '99', nonce: '7', sentAtMs: 9, reason: 'observed',
          inclusion: { blockNumber: '12', blockHash: `0x${'bc'.repeat(32)}`, header: { number: '0xc' }, receipt: { status: '0x1' }, seenAtMs: 10 },
        };
        await store.withOrder(ORDER, (tx) => tx.putFill(record));
        equal(await store.withOrder(ORDER, (tx) => tx.getFill(0)), record);
      }
      await store.withOrder(ORDER, (tx) => tx.putFill(fill));
      equal(await store.withOrder(ORDER, (tx) => tx.getFill(0)), fill);
    },
  },
  {
    name: 'pending settlement claims survive and are cleared by the next state',
    async run(store, equal) {
      const pending = { orderHash: ORDER, attempt: 0, state: 'pending' as const, owner: 'replica-a', leaseUntilMs: 500, updatedAtMs: 1 };
      await store.withOrder(ORDER, (tx) => tx.putSettlement(pending));
      equal(await store.withOrder(ORDER, (tx) => tx.getSettlement()), pending);
      const sent = { orderHash: ORDER, attempt: 0, state: 'sent' as const, chain: 'eip155:1' as const, txHash: `0x${'bc'.repeat(32)}` as Hex, updatedAtMs: 2 };
      await store.withOrder(ORDER, (tx) => tx.putSettlement(sent));
      equal(await store.withOrder(ORDER, (tx) => tx.getSettlement()), sent);
    },
  },
  {
    name: 'a Canton-source settlement keeps the update id of its SwapIntent_SettleWithProof (CAN-2146)',
    async run(store, equal) {
      const confirmed = { orderHash: ORDER, attempt: 0, state: 'confirmed' as const, chain: 'canton:devnet' as const, updateId: `1220${'ab'.repeat(32)}`, updatedAtMs: 1 };
      await store.withOrder(ORDER, (tx) => tx.putSettlement(confirmed));
      equal(await store.withOrder(ORDER, (tx) => tx.getSettlement()), confirmed);
    },
  },
  {
    name: 'an unsent decline stays open until sent, while an unsettled fill stays open',
    async run(store, equal) {
      await store.withOrder(ORDER, (tx) => tx.putTicket(ticket('declined')));
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putTicket({ ...ticket('declined'), sentAtMs: 2, unsent: true }));
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, (tx) => tx.putFill(fill));
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putSettlement({ orderHash: ORDER, attempt: 0, state: 'settled', updatedAtMs: 3 }));
      equal(await store.listOpenOrders(), []);
    },
  },
  {
    name: 'a failed fill and a refunded settlement close the order; a retried or confirmed settlement keeps it open',
    async run(store, equal) {
      const refunded = 'refunded: the maker refunded before settle (R-5)';
      const settlement = (state: 'failed' | 'confirmed', reason: string) => ({ orderHash: ORDER, attempt: 1, state, reason, updatedAtMs: 3 });
      await store.withOrder(ORDER, async (tx) => {
        await tx.putTicket(ticket('expired'));
        await tx.putFill({ ...fill, state: 'failed', reason: 'cancelled: validUntil passed before the fill was included' });
      });
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, async (tx) => {
        await tx.putTicket({ ...ticket('filled'), attempt: 1 });
        await tx.putFill({ ...fill, attempt: 1, state: 'sent' });
      });
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putFill({ ...fill, attempt: 1, state: 'confirmed' }));
      await store.withOrder(ORDER, (tx) => tx.putSettlement(settlement('failed', 'reverted in block 12')));
      equal(await store.listOpenOrders(), [ORDER]);
      // Only a `failed` settlement closes by its reason; a reason carried over to a later state does not.
      await store.withOrder(ORDER, (tx) => tx.putSettlement(settlement('confirmed', refunded)));
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putSettlement(settlement('failed', refunded)));
      equal(await store.listOpenOrders(), []);
    },
  },
  {
    name: 'an attempt the SDK no longer moves does not keep its order open, even without ticket.expired (BUG-1878)',
    async run(store, equal) {
      const failed: FillRecord = { ...fill, state: 'failed', reason: 'reverted in block 12' };
      const dead: readonly (readonly [TicketRecord, FillRecord?])[] = [
        [{ ...ticket('receipted'), sentAtMs: 2 }, failed],
        [{ ...ticket('receipted'), sentAtMs: 2, unsent: true }],
        [{ ...ticket('intent-sent'), sentAtMs: 2, unsent: true }],
      ];
      for (const [i, [record, deadFill]] of dead.entries()) {
        const orderHash = orderAt(i);
        await store.withOrder(orderHash, async (tx) => {
          await tx.putTicket({ ...record, orderHash });
          if (deadFill) await tx.putFill({ ...deadFill, orderHash });
        });
        equal(await store.listOpenOrders(), []);
      }
    },
  },
  {
    name: 'a receipt not yet sent, a sent receipt whose fill did not fail, a failed fill of another attempt and an intent still to send keep the order open (BUG-1878)',
    async run(store, equal) {
      const failed: FillRecord = { ...fill, state: 'failed', reason: 'reverted in block 12' };
      const live: readonly (readonly [TicketRecord, FillRecord?])[] = [
        [ticket('receipted'), failed],
        [{ ...ticket('receipted'), sentAtMs: 2 }, { ...failed, attempt: 1 }],
        [{ ...ticket('receipted'), sentAtMs: 2 }, { ...fill, state: 'confirmed' }],
        [{ ...ticket('receipted'), sentAtMs: 2 }],
        [{ ...ticket('intent-sent'), sentAtMs: 2 }, failed],
        [ticket('intent-sent')],
        [{ ...ticket('intent-sent'), sentAtMs: 2 }],
        [{ ...ticket('checking'), sentAtMs: 2, unsent: true }],
      ];
      const open: Hex[] = [];
      for (const [i, [record, liveFill]] of live.entries()) {
        const orderHash = orderAt(i);
        await store.withOrder(orderHash, async (tx) => {
          await tx.putTicket({ ...record, orderHash });
          if (liveFill) await tx.putFill({ ...liveFill, orderHash });
          // A settled order leaves the ticket as the only thing that can keep it open.
          await tx.putSettlement({ orderHash, attempt: 0, state: 'settled', updatedAtMs: 3 });
        });
        open.push(orderHash);
        equal(await store.listOpenOrders(), open);
      }
    },
  },
  {
    name: 'a dead attempt does not hide a fill still in play on its order until the order settles (BUG-1878)',
    async run(store, equal) {
      const settled = (orderHash: Hex) => ({ orderHash, attempt: 1, state: 'settled' as const, updatedAtMs: 4 });
      const unsentReceipt = orderAt(0);
      await store.withOrder(unsentReceipt, async (tx) => {
        await tx.putTicket({ ...ticket('receipted'), orderHash: unsentReceipt, sentAtMs: 2, unsent: true });
        await tx.putFill({ ...fill, orderHash: unsentReceipt, chain: 'canton:devnet', sentAtMs: 2 });
      });
      equal(await store.listOpenOrders(), [unsentReceipt]);
      await store.withOrder(unsentReceipt, (tx) => tx.putSettlement(settled(unsentReceipt)));
      equal(await store.listOpenOrders(), []);
      const failedThenFilled = orderAt(1);
      await store.withOrder(failedThenFilled, async (tx) => {
        await tx.putTicket({ ...ticket('receipted'), orderHash: failedThenFilled, sentAtMs: 2 });
        await tx.putFill({ ...fill, orderHash: failedThenFilled, state: 'failed', reason: 'reverted in block 12' });
        await tx.putTicket({ ...ticket('filled'), orderHash: failedThenFilled, attempt: 1 });
        await tx.putFill({ ...fill, orderHash: failedThenFilled, attempt: 1, state: 'confirmed' });
      });
      equal(await store.listOpenOrders(), [failedThenFilled]);
      await store.withOrder(failedThenFilled, (tx) => tx.putSettlement(settled(failedThenFilled)));
      equal(await store.listOpenOrders(), []);
    },
  },
  {
    name: 'a late ticket.issued moving an unsent intent to checking reopens the order (BUG-1878)',
    async run(store, equal) {
      const unsentIntent: TicketRecord = { ...ticket('intent-sent'), sentAtMs: 2, unsent: true };
      await store.withOrder(ORDER, (tx) => tx.putTicket(unsentIntent));
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, (tx) => tx.putTicket({ ...unsentIntent, state: 'checking', issuedAtMs: 3, updatedAtMs: 3 }));
      equal(await store.listOpenOrders(), [ORDER]);
    },
  },
  {
    name: 'BUG-1837: a refunded Canton delivery of unknown outcome stays open until its attestations are verified, for PROOF_AFTER_REFUND_MS',
    async run(store, equal) {
      const now = await store.now();
      const refunded = (updatedAtMs: number) => ({ orderHash: ORDER, attempt: 0, state: 'failed' as const, reason: 'refunded: the maker refunded before settle (R-5)', updatedAtMs });
      const attestations = (verified: boolean, reason?: string): AttestationRecord => ({ orderHash: ORDER, attempt: 0, channel: 'ws', raw: new TextEncoder().encode('{}'), verified, ...(reason ? { reason } : {}), receivedAtMs: now });
      const issued: TicketIssuedCanton = { type: 'ticket.issued', id: 'm-1', sentAt: 1, sig: '0x', form: 'canton', orderHash: ORDER, attempt: 0, deliveryOrderCid: '00ab', validUntil: '2000000000', repayTo: ADDRESS };
      await store.withOrder(ORDER, async (tx) => {
        await tx.putTicket({ ...ticket('filled'), issued });
        await tx.putFill({ ...fill, chain: 'canton:devnet', state: 'sent' });
        await tx.putSettlement(refunded(now));
      });
      equal(await store.listOpenOrders(), [ORDER]);
      for (const state of ['pending', 'failed'] as const) {
        await store.withOrder(ORDER, (tx) => tx.putFill({ ...fill, chain: 'canton:devnet', state }));
        equal(await store.listOpenOrders(), []);
      }
      await store.withOrder(ORDER, (tx) => tx.putFill({ ...fill, chain: 'canton:devnet', state: 'sent' }));
      await store.withOrder(ORDER, (tx) => tx.putAttestations(attestations(false)));
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putAttestations(attestations(false, 'insufficient-signatures: 1 of 2')));
      equal(await store.listOpenOrders(), [ORDER]);
      await store.withOrder(ORDER, (tx) => tx.putAttestations(attestations(true)));
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, async (tx) => {
        await tx.putAttestations(attestations(false));
        await tx.putSettlement(refunded(now - PROOF_AFTER_REFUND_MS - 1));
      });
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, async (tx) => {
        await tx.putSettlement(refunded(now));
        await tx.putFill({ ...fill, chain: 'canton:devnet', state: 'sent', txRef: 'update-1' });
      });
      equal(await store.listOpenOrders(), []);
      await store.withOrder(ORDER, async (tx) => {
        await tx.putFill({ ...fill, chain: 'canton:devnet', state: 'sent' });
        await tx.putSettlement({ orderHash: ORDER, attempt: 0, state: 'settled', updatedAtMs: now });
      });
      equal(await store.listOpenOrders(), []);
    },
  },
  {
    name: 'order writes roll back together and returned records cannot mutate the store',
    async run(store, equal) {
      await store.withOrder(ORDER, (tx) => tx.putTicket(ticket('offered')));
      const error = new Error('rollback');
      let caught: unknown;
      try {
        await store.withOrder(ORDER, async (tx) => { await tx.putTicket(ticket('filled')); await tx.putFill(fill); throw error; });
      } catch (e) { caught = e; }
      equal(caught, error);
      equal(await store.withOrder(ORDER, (tx) => tx.getFill(0)), undefined);
      const read = await store.withOrder(ORDER, (tx) => tx.getTicket(0));
      if (!read) throw new Error('ticket missing');
      read.state = 'filled';
      equal(await store.withOrder(ORDER, (tx) => tx.getTicket(0)), ticket('offered'));
    },
  },
  {
    name: 'reconfirmed quotes retain their signed frame and ack exactly once',
    async run(store, equal) {
      const quote = { type: 'quote' as const, requestId: 'r1', amountOut: '100', validUntil: '20', nonce: '1', sig: '0x' as Hex };
      const via = { type: 'quote.reconfirm.reply' as const, id: 'reply', fillerId: 'filler', sentAt: 1, msgSig: '0x' as Hex, orderHash: ORDER, accept: true, validUntil: '20', nonce: '1', sig: '0x' as Hex };
      const stored = { requestId: 'r1', quoteHash: ORDER, quote, via, sentAtMs: 2 };
      equal(await store.quotes.recordQuote(stored), true);
      equal(await store.quotes.recordQuote(stored), false);
      const ack = { type: 'quote.ack' as const, id: 'ack', sentAt: 3, sig: '0x' as Hex, requestId: 'r1', quoteHash: ORDER, receivedAt: 3, status: 'COUNTED' as const };
      equal(await store.quotes.recordAck(ack), true);
      equal(await store.quotes.recordAck(ack), false);
      equal(await store.quotes.listQuotes('r1'), [{ ...stored, ack }]);
    },
  },
  {
    name: 'evidence staged in a rolled back order is not committed',
    async run(store, equal) {
      const entry = { id: ORDER, direction: 'from-gateway' as const, type: 'ticket.issued', orderHash: ORDER, raw: new Uint8Array([0, 255, 1]), atMs: 1 };
      const error = new Error('rollback evidence');
      let caught: unknown;
      try {
        await store.withOrder(ORDER, async (tx) => { equal(await tx.appendEvidence(entry), true); throw error; });
      } catch (e) { caught = e; }
      equal(caught, error);
      equal(await store.appendEvidence(entry), true);
      equal(await store.appendEvidence(entry), false);
    },
  },
  {
    name: 'nonce payloads survive replacement history and only the holder can write',
    async run(store, equal) {
      const where = { chain: 'eip155:1' as const, address: ADDRESS };
      const lease = await store.nonces.allocate({ ...where, owner: 'replica-a', ttlMs: 60_000, chainNonce: 7n });
      const record: InFlightTransaction = { hash: ORDER, raw: '0x02', kind: 'settle', orderHash: ORDER, attempt: 0, to: ADDRESS, data: '0x1234', value: 2n ** 255n, gasLimit: 50_000n, maxFeePerGas: 100n, maxPriorityFeePerGas: 2n, sentAtMs: 10 };
      equal(await store.nonces.recordTransaction(lease, record), true);
      equal(await store.nonces.recordTransaction(lease, record), true);
      const cancel: InFlightTransaction = { ...record, kind: 'cancel', hash: `0x${'bc'.repeat(32)}`, data: '0x', value: 0n, gasLimit: 21_000n };
      equal(await store.nonces.recordTransaction(lease, cancel), true);
      equal(await store.nonces.recordTransaction({ ...lease, owner: 'replica-b' }, cancel), false);
      equal(await store.nonces.renew({ ...lease, owner: 'replica-b' }, 60_000), null);
      const open = await store.nonces.listOpen(where.chain, where.address);
      equal(open.map((n) => n.transactions), [[record, cancel]]);
      equal(await store.nonces.complete({ ...lease, owner: 'replica-b' }, cancel.hash), false);
      equal(await store.nonces.complete(lease, cancel.hash), true);
      equal(await store.nonces.listOpen(where.chain, where.address), []);
    },
  },
  {
    name: 'TC-SDK-BUG-1911-11: a takeover by the same owner invalidates the lease read before it',
    async run(store, equal) {
      const where = { chain: 'eip155:1' as const, address: ADDRESS };
      const stale = await store.nonces.allocate({ ...where, owner: 'replica-a', ttlMs: 0, chainNonce: 3n });
      const [retaken] = await store.nonces.claimExpired({ ...where, owner: 'replica-a', ttlMs: 60_000 });
      equal(retaken?.generation, stale.generation + 1);
      const tx: InFlightTransaction = { hash: ORDER, raw: '0x02', kind: 'fill', orderHash: ORDER, attempt: 0, to: ADDRESS, data: '0x', value: 0n, gasLimit: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, sentAtMs: 1 };
      const staleHeld = { ...stale, expiresAtMs: retaken!.expiresAtMs };
      equal(await store.nonces.recordTransaction(staleHeld, tx), false);
      equal(await store.nonces.renew(staleHeld, 60_000), null);
      equal(await store.nonces.complete(staleHeld, tx.hash), false);
      equal(await store.nonces.recordTransaction(retaken!, tx), true);
      equal((await store.nonces.renew(retaken!, 60_000))?.generation, retaken!.generation);
    },
  },
  {
    name: 'a transaction of no order (an approve, a gap cancel) reads back with no orderHash or attempt',
    async run(store, equal) {
      const where = { chain: 'eip155:1' as const, address: ADDRESS };
      const lease = await store.nonces.allocate({ ...where, owner: 'replica-a', ttlMs: 60_000, chainNonce: 3n });
      const approve: InFlightTransaction = { hash: ORDER, raw: '0x02', kind: 'approve', to: ADDRESS, data: '0x095ea7b3', value: 0n, gasLimit: 60_000n, maxFeePerGas: 100n, maxPriorityFeePerGas: 2n, sentAtMs: 10 };
      equal(await store.nonces.recordTransaction(lease, approve), true);
      // A refused broadcast keeps its record only when the read-back matches the call field by field: a null here never does (BUG-1910).
      equal((await store.nonces.listOpen(where.chain, where.address)).map((n) => n.transactions), [[approve]]);
    },
  },
];
