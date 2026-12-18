import { mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { open, type FileHandle } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { openAuditLog as openUntracked } from './audit';
import { applyFill, auditIntact, createStateStore, fillUsdValue, initialState } from './state';

const dir = mkdtempSync(join(tmpdir(), 'botd-state-'));
let n = 0;
const fresh = () => join(dir, `f${n++}`);

// Node 26 turns a FileHandle closed by the garbage collector into an error, so every log opened here is closed explicitly.
const opened: Awaited<ReturnType<typeof openUntracked>>[] = [];
const openAuditLog: typeof openUntracked = async (path) => {
  const log = await openUntracked(path);
  opened.push(log);
  return log;
};
afterEach(async () => {
  await Promise.all(opened.splice(0).map((log) => log.close()));
});

async function logWith(entries: number) {
  const log = await openAuditLog(fresh());
  const appended = [];
  for (let i = 0; i < entries; i++) appended.push(await log.append({ at: i, method: 'status', riskClass: 'read', decision: 'allow' } as never));
  return { log, appended };
}

describe('auditIntact', () => {
  it('is true when the log still holds the recorded entry, and when it is longer', async () => {
    const { log, appended } = await logWith(3);
    const at = appended[1]!;
    expect(await auditIntact({ ...initialState(), lastAuditSeq: at.seq, lastAuditHash: at.hash }, log)).toBe(true);
  });

  it('is false when the log was cut back past the recorded entry', async () => {
    const { log } = await logWith(2);
    expect(await auditIntact({ ...initialState(), lastAuditSeq: 5, lastAuditHash: 'x' }, log)).toBe(false);
  });

  it('is false when the recorded hash does not match', async () => {
    const { log, appended } = await logWith(2);
    expect(await auditIntact({ ...initialState(), lastAuditSeq: appended[1]!.seq, lastAuditHash: 'forged' }, log)).toBe(false);
  });
});

describe('createStateStore', () => {
  it('a stale save after recordAudit does not move the audit pointer back', async () => {
    const store = createStateStore(fresh());
    await store.recordAudit({ seq: 7, hash: 'h7' });
    await store.save({ ...initialState(), lastAuditSeq: 3, lastAuditHash: 'h3' });
    expect(await store.load()).toMatchObject({ lastAuditSeq: 7, lastAuditHash: 'h7' });
  });

  it('never persists or reads back USD prices: they are fetched fresh per decision', async () => {
    const path = fresh();
    const store = createStateStore(path);
    await store.save({ ...initialState(), usdPrices: { CC: '0.15' } });
    expect(readFileSync(path, 'utf8')).not.toContain('usdPrices');
    writeFileSync(path, JSON.stringify({ ...initialState(), usdPrices: { CC: '999' } }));
    expect((await store.load()).usdPrices).toEqual({});
  });
});

describe('BUG-1945 createStateStore writes through a fresh tmp file', () => {
  it('leaves the target of a symlink planted at the tmp path untouched, fsyncs file and directory, and writes the state 0600', async () => {
    const path = fresh();
    const target = fresh();
    writeFileSync(target, 'untouched');
    symlinkSync(target, `${path}.tmp`);
    const probe = await open(target, 'r');
    await probe.close();
    const sync = jest.spyOn(Object.getPrototypeOf(probe) as FileHandle, 'sync');
    try {
      await createStateStore(path).save(initialState());
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      sync.mockRestore();
    }
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await createStateStore(path).load()).toEqual(initialState());
  });
});

describe('applyFill', () => {
  const open = { orderId: 'o1', pair: 'CC/USDCx', side: 'buy' as const, amount: '3', price: '0.1', at: 0 };

  it('records the fill-time USD value, rounded up', () => {
    // 0.5 x 1e-10 is below the scale: it rounds up to 1e-10, never down to zero.
    expect(fillUsdValue('0.5', '0.0000000001')).toBe('0.0000000001');
    const s = applyFill({ ...initialState(), openOrders: [open] } as never, 'o1', 1000, '0.15');
    expect(s.fills).toEqual([{ at: 1000, instrument: 'CC', amount: '3', usdValue: '0.45' }]);
  });

  it('records no USD value without a price at fill time', () => {
    const s = applyFill({ ...initialState(), openOrders: [open] } as never, 'o1', 1000);
    expect(s.fills).toEqual([{ at: 1000, instrument: 'CC', amount: '3' }]);
  });
});
