import type { Hex } from '@cancore/contracts';

/** A log of a receipt, as the ABI decoder takes it. */
export interface ReceiptLog {
  address: Hex;
  topics: readonly Hex[];
  data: Hex;
}

export interface TransactionReceipt {
  hash: Hex;
  /** 1 success, 0 reverted. */
  status: 0 | 1;
  blockNumber: bigint;
  blockHash: Hex;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: readonly ReceiptLog[];
  /** The receipt as the RPC returned it (evidence). */
  raw: Readonly<Record<string, unknown>>;
}

/** How deep a receipt's block is at `head`: 1 in the head block itself. */
export const inclusionDepth = (head: bigint, receipt: Pick<TransactionReceipt, 'blockNumber'>): bigint => head - receipt.blockNumber + 1n;
