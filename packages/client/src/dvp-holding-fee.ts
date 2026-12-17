import type { Value } from '@canton-network/core-ledger-proto';
import { AMULET, fieldsOf, holdingOf, nodeType, numericOf, units, type Create, type Nodes } from './dvp-verify';

/** A Daml `Round.number`: an Int on the ledger. */
const roundOf = (value: Value | undefined): bigint | null => (value?.sum.oneofKind === 'int64' && /^\d+$/.test(value.sum.int64) ? BigInt(value.sum.int64) : null);

/** The party's DSO-signed Amulet (or LockedAmulet) as Splice ages it: created in `round`, losing `rate` a round, holding `amount`. */
function expiring(contract: Create, party: string, dso: string): { round: bigint; rate: bigint; amount: bigint } | null {
  const holding = holdingOf(contract);
  if (holding?.owner !== party || holding.instrument !== AMULET || !contract.signatories.includes(dso)) return null;
  const top = fieldsOf(contract.argument);
  const amount = [top, fieldsOf(top?.get('amulet'))].map((record) => fieldsOf(record?.get('amount'))).find((a) => a?.has('createdAt'));
  const round = roundOf(fieldsOf(amount?.get('createdAt'))?.get('number'));
  const rate = units(numericOf(fieldsOf(amount?.get('ratePerRound'))?.get('rate')));
  return round === null || rate < 0n ? null : { round, rate, amount: holding.amount };
}

/**
 * The most Splice may burn of the signer's Amulet inputs as holding fee: each consumed Amulet loses
 * `ratePerRound` per round since it was created, never more than it holds. The current round is the
 * latest one a created Amulet carries; with none created, nothing accrues. Only Amulets the DSO signs
 * count: a look-alike of a far-off round would otherwise free the whole input to be burnt. Only inputs
 * the transaction discloses accrue: an expired lock Splice unlocks within it recreates its Amulet with
 * the same round, and that fee is burnt once.
 */
export function accruedHoldingFee(nodes: Nodes, inputs: Map<string, Create>, created: Map<string, Create>, party: string, dso: string): bigint {
  const now = [...created.values()].reduce((max, contract) => {
    const round = expiring(contract, party, dso)?.round ?? -1n;
    return round > max ? round : max;
  }, -1n);
  let fee = 0n;
  for (const node of nodes.values()) {
    const type = nodeType(node);
    if (type?.oneofKind !== 'exercise' || !type.exercise.consuming) continue;
    const contract = inputs.get(type.exercise.contractId);
    const spent = contract && expiring(contract, party, dso);
    if (!spent || now < spent.round) continue;
    const accrued = spent.rate * (now - spent.round);
    fee += accrued < spent.amount ? accrued : spent.amount;
  }
  return fee;
}
