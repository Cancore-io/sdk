import { constants } from 'fs';
import { open } from 'fs/promises';
import { ReplacedNotDurableError, writeFileAtomic } from './atomic-write';
import { errorCode, RpcFault } from './ipc/server';
import { ERROR } from './protocol/index';
import { z } from 'zod';
import { dec } from './decimal';
import type { Limits } from './types';

// Positive, at most 10 decimals, below 1e15: a cap the owner could mean.
const cap = z
  .string()
  .regex(/^\d{1,15}(\.\d{1,10})?$/, 'decimal string, at most 15 integer and 10 fraction digits')
  .refine((s) => dec(s) > 0n, 'must be positive');
const caps = z.record(z.string().min(1), cap).default({});

const schema = z
  .object({
    allowedPairs: z
      .array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'BASE/QUOTE'))
      .max(100)
      .default([]),
    maxOrderAmount: caps,
    maxOrderNotional: caps,
    maxDailyVolume: caps,
    maxPosition: caps,
    maxOpenOrders: z.number().int().min(0).max(1000).default(0),
    maxPriceDeviationBps: z.number().int().min(0).max(10_000).default(0),
    maxCommandsPerMinute: z.number().int().min(0).max(600).default(0),
    perOrderUsd: cap.optional(),
    perDayUsd: cap.optional(),
    usdCapsOptOut: z.boolean().default(false),
  })
  .strict();

/** Parses owner-supplied limits; throws on anything malformed. Omitted fields allow nothing. */
export function parseLimits(raw: unknown): Limits {
  return schema.parse(raw);
}

/** Nothing allowed. The starting point before the owner sets limits. */
export function emptyLimits(): Limits {
  return schema.parse({});
}

/**
 * Reads the owner's limits file. Refused unless owned by root or the daemon's
 * user and writable by nobody else: an agent able to edit it could raise its own caps.
 * The daemon only reads this file.
 */
export async function loadLimits(path: string): Promise<Limits> {
  // One descriptor for the checks and the read, and no symlink: the file vetted is the file parsed.
  // O_NONBLOCK so a FIFO put in its place is refused below instead of hanging every trade.
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path}: not a regular file`);
    const uid = process.getuid?.();
    if (st.uid !== 0 && st.uid !== uid) throw new Error(`${path}: owned by uid ${st.uid}, expected root or ${uid}`);
    if (st.mode & 0o022) throw new Error(`${path}: writable by group or others (mode ${(st.mode & 0o777).toString(8)})`);
    return parseLimits(JSON.parse(await fh.readFile('utf8')));
  } finally {
    await fh.close();
  }
}

/**
 * A failed `limits.set` as the owner sees it. Once the rename is done the risk gate already trades on the new
 * limits, so that failure must not read as "nothing changed": it says they apply and asks for a repeat to make them stick.
 */
export function savedLimitsFault(err: unknown): never {
  if (!(err instanceof ReplacedNotDurableError)) throw err;
  throw new RpcFault(ERROR.INTERNAL, `limits applied, but not confirmed on disk (${errorCode(err)}); set them again`, { reason: 'applied_not_durable' } as never);
}

export function fileLimits(path: string) {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    async load() {
      try {
        // Ownership and mode checked on every read: a limits file someone else can write is refused.
        return await loadLimits(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyLimits();
        throw err;
      }
    },
    save(limits: Limits) {
      // Saves share one tmp file: run one at a time so two writers never interleave in it.
      const saved = queue.then(() => writeFileAtomic(path, JSON.stringify(limits, null, 2)));
      queue = saved.catch(() => undefined);
      return saved;
    },
  };
}
