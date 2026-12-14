import { CAPTURE, CAPTURE_V31 } from './topology.capture';
import { cantonHash, fromBase64, multiHashInput } from './hashing';
import { bytesToHex } from '../bytes';
import { decodeTopology, TopologyRefusal, verifyPartyTopology, type PartyExpectation } from './topology';

// CAN-2414: the check runs on what a real Canton 3.4.11 participant generates,
// not on topology built by hand (see topology.capture.ts).
const { own, otherConfirmer, observer, foreignKey } = CAPTURE.cases;
const expectA: PartyExpectation = { partyId: own.partyId, publicKey: CAPTURE.keyA, participantUid: CAPTURE.localParticipant };

const refusedWith = (run: () => void, detail: RegExp): void => {
  expect(run).toThrow(TopologyRefusal);
  expect(run).toThrow(detail);
};

describe('the topology of a new party is signed only when it is the expected one (CAN-2414)', () => {
  test('a real allocation for the key, on the expected participant alone, passes', () => {
    expect(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, expectA)).not.toThrow();
    expect(() => verifyPartyTopology(own.topologyTransactions, `0x${own.multiHash.toUpperCase()}`, expectA)).not.toThrow();
  });

  test('the participant matches with or without the PAR:: prefix', () => {
    expect(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, { ...expectA, participantUid: `PAR::${CAPTURE.localParticipant}` })).not.toThrow();
  });

  test('no transactions to check: the leg is never signed blind', () => {
    refusedWith(() => verifyPartyTopology(undefined, own.multiHash, expectA), /no topology transactions/);
    refusedWith(() => verifyPartyTopology([], own.multiHash, expectA), /no topology transactions/);
  });

  test('a multihash of other transactions', () => {
    refusedWith(() => verifyPartyTopology(own.topologyTransactions, observer.multiHash, expectA), /not the multihash/);
  });

  test('a second confirming participant', () => {
    refusedWith(() => verifyPartyTopology(otherConfirmer.topologyTransactions, otherConfirmer.multiHash, expectA), /hosting threshold is 2/);
  });

  test('another participant observing', () => {
    refusedWith(() => verifyPartyTopology(observer.topologyTransactions, observer.multiHash, expectA), /hosted elsewhere/);
  });

  test('hosting on a participant other than the expected one', () => {
    refusedWith(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, { ...expectA, participantUid: CAPTURE.otherParticipant }), /hosted elsewhere/);
  });

  test('another key’s party', () => {
    refusedWith(() => verifyPartyTopology(foreignKey.topologyTransactions, foreignKey.multiHash, expectA), /another signing key/);
    refusedWith(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, { ...expectA, publicKey: CAPTURE.keyB }), /namespace of the signing key/);
  });

  test('a party other than the expected one', () => {
    refusedWith(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, { ...expectA, partyId: own.partyId.replace('cancore_cap', 'someone') }), /hosting is for another party/);
  });

  // devsecops on sdk#276 (F1, F2): a field this check does not know is refused, so it and Canton
  // never read two different topologies; that includes a hosting participant still onboarding.
  test.each([
    ['an onboarding flag on the hosting participant', [0x1a, 0x00], 'participant', /still onboarding/],
    ['an unknown field on the hosting', [0x38, 0x01], 'hosting', /does not decode/],
    ['an unknown field on the transaction', [0x20, 0x01], 'transaction', /does not decode/],
    // devsecops on ab44196 (N1): only Canton's own encoding. Field 1 under wire type 5 is
    // skipped by Canton but read by protobuf-ts, so the two would parse the bytes after it apart.
    ['a known field under another wire type', [0x0d, 0x81, 0x00, 0x10, 0x01], 'transaction', /does not decode/],
    ['a field repeated', [0x10, 0x01], 'transaction', /does not decode/],
  ] as const)('a transaction carrying %s', (_name, extra, where, detail) => {
    const tx = withExtra(own.topologyTransactions[0], [...extra], where);
    const multihash = bytesToHex(cantonHash(55, multiHashInput([cantonHash(11, fromBase64(tx))])));
    refusedWith(() => verifyPartyTopology([tx], multihash, expectA), detail);
  });

  test.each([
    ['length above uint32', [0x0a, 0x80, 0x80, 0x80, 0x80, 0x10]],
    ['version above int32', [0x0a, 0x00, 0x10, 0x80, 0x80, 0x80, 0x80, 0x08]],
  ] as const)('rejects a versioned wrapper with a %s (CAN-2414)', (_name, bytes) => {
    expect(() => decodeTopology(Uint8Array.from(bytes))).toThrow('varint out of range');
  });

  test('a versioned wrapper of another version', () => {
    const bytes = fromBase64(own.topologyTransactions[0]);
    const bumped = Uint8Array.from(bytes);
    bumped[bumped.length - 1] = 32;
    const tx = Buffer.from(bumped).toString('base64');
    const multihash = bytesToHex(cantonHash(55, multiHashInput([cantonHash(11, bumped)])));
    refusedWith(() => verifyPartyTopology([tx], multihash, expectA), /does not decode/);
  });

  describe('Canton 3.7 writes topology version 31, with its own hosting fields (CAN-3570)', () => {
    const expectV31: PartyExpectation = { partyId: CAPTURE_V31.partyId, publicKey: CAPTURE_V31.key, participantUid: CAPTURE_V31.participant };
    const v31With = (...swaps: Array<readonly [string, string]>): [string, string] => {
      let hex = bytesToHex(fromBase64(CAPTURE_V31.topologyTransactions[0]));
      for (const [from, to] of swaps) {
        expect(hex.split(from)).toHaveLength(2);
        hex = hex.replace(from, to);
      }
      const bytes = Buffer.from(hex, 'hex');
      return [bytes.toString('base64'), bytesToHex(cantonHash(55, multiHashInput([cantonHash(11, bytes)])))];
    };

    test('a real testnet (Canton 3.7.3, topology v31) allocation for the key, on the expected participant alone, passes', () => {
      expect(() => verifyPartyTopology(CAPTURE_V31.topologyTransactions, CAPTURE_V31.multiHash, expectV31)).not.toThrow();
    });

    test.each([
      ['a hosting participant only nominated', '10021804', '10021801', /hosting state is 1, not Active/],
      ['a hosting participant freezing', '10021804', '10021802', /hosting state is 2, not Active/],
      ['a hosting participant still onboarding', '10021804', '10021803', /hosting state is 3, not Active/],
      ['a hosting participant in a state past Active', '10021804', '10021805', /hosting state is 5, not Active/],
      ['a hosting state written as unspecified', '10021804', '10021800', /does not decode/],
      ['the signing keys under the v30 field number', '223b0a37', '323b0a37', /does not decode/],
      ['the hosting moved to another mapping field', '1af6014af301', '1af60142f301', /does not decode/],
    ] as const)('a v31 transaction carrying %s', (_name, from, to, detail) => {
      const [tx, multihash] = v31With([from, to]);
      refusedWith(() => verifyPartyTopology([tx], multihash, expectV31), detail);
    });

    // Each of these decodes under a schema that declares more than v31 does: only the strict v31 schema refuses it.
    test.each([
      ['an unknown field on the v31 hosting participant', [['0afd01', '0aff01'], ['1af6014af301', '1af8014af501'], ['1a5d0a57', '1a5f0a57'], ['10021804223b', '100218042801223b']]],
      ['an unknown field on the v31 hosting', [['0afd01', '0aff01'], ['1af6014af301', '1af8014af501'], ['30011001101f', '300110012801101f']]],
    ] as const)('a v31 transaction carrying %s', (_name, swaps) => {
      const [tx, multihash] = v31With(...swaps);
      refusedWith(() => verifyPartyTopology([tx], multihash, expectV31), /does not decode/);
    });

    test('a well-formed v31 PartyToKeyMapping is not a v31 allocation', () => {
      const keyMapping = Uint8Array.from([0x0a, 0x09, 0x08, 0x01, 0x10, 0x01, 0x1a, 0x03, 0x82, 0x01, 0x00, 0x10, 0x1f]);
      const multihash = bytesToHex(cantonHash(55, multiHashInput([cantonHash(11, keyMapping)])));
      refusedWith(() => verifyPartyTopology([Buffer.from(keyMapping).toString('base64')], multihash, expectV31), /does not decode/);
    });

    test('a v31 hosting participant with no state is not Active', () => {
      const [tx, multihash] = v31With(['0afd01', '0afb01'], ['1af6014af301', '1af4014af101'], ['1a5d0a57', '1a5b0a57'], ['10021804223b', '1002223b']);
      refusedWith(() => verifyPartyTopology([tx], multihash, expectV31), /hosting state is 0, not Active/);
    });

    test('the v31 hosting holds to the same party, threshold and participant as v30', () => {
      refusedWith(() => verifyPartyTopology(CAPTURE_V31.topologyTransactions, CAPTURE_V31.multiHash, { ...expectV31, participantUid: CAPTURE.localParticipant }), /hosted elsewhere/);
      const [twoOfThem, multihash] = v31With(['3810011a5d', '3810021a5d']);
      refusedWith(() => verifyPartyTopology([twoOfThem], multihash, expectV31), /hosting threshold is 2/);
    });
  });

  test('a key that is not 32 bytes, and bytes that are not base64', () => {
    refusedWith(() => verifyPartyTopology(own.topologyTransactions, own.multiHash, { ...expectA, publicKey: CAPTURE.keyA.slice(2) }), /not a 32-byte Ed25519 key/);
    refusedWith(() => verifyPartyTopology(['not base64!'], own.multiHash, expectA), /not base64/);
  });
});

/**
 * The captured `own` transaction with `extra` appended inside one of its messages, every
 * enclosing length grown to match. Its layout (one byte of length each, as captured):
 * wrapper{1: tx{1, 2, 3: mapping{9: hosting{1, 2, 3: participant{1, 2}, 6}}}, 2: 30}.
 */
function withExtra(b64: string, extra: number[], where: 'participant' | 'hosting' | 'transaction'): string {
  const b = Array.from(fromBase64(b64));
  // Each level: the offset of its length (two bytes, < 0x4000) and of its end.
  const read = (at: number): [number, number] => (b[at]! < 0x80 ? [b[at]!, at + 1] : [(b[at]! & 0x7f) | (b[at + 1]! << 7), at + 2]);
  const levels: Array<{ lenAt: number; end: number }> = [];
  const enter = (tagAt: number): number => {
    const [len, start] = read(tagAt + 1);
    levels.push({ lenAt: tagAt + 1, end: start + len });
    return start;
  };
  const txStart = enter(0); // wrapper data
  let at = txStart;
  while (b[at] !== 0x1a) at += 2; // fields 1, 2: one-byte varints
  const mapStart = enter(at);
  const hostStart = enter(mapStart);
  if (where === 'transaction') levels.splice(1);
  let insertAt = levels[levels.length - 1]!.end;
  if (where !== 'transaction') {
    at = hostStart;
    while (b[at] !== 0x1a) at += 1 + (b[at] === 0x10 ? 1 : 1 + read(at + 1)[0] + (b[at + 1]! < 0x80 ? 0 : 1));
    if (where === 'participant') {
      enter(at);
      insertAt = levels[levels.length - 1]!.end;
    } else levels.splice(4);
  }
  b.splice(insertAt, 0, ...extra);
  for (const { lenAt } of levels) {
    const [len] = read(lenAt);
    const grown = len + extra.length;
    if ((b[lenAt]! < 0x80) !== (grown < 0x80)) throw new Error('fixture length crosses a varint byte');
    if (grown < 0x80) b[lenAt] = grown;
    else [b[lenAt], b[lenAt + 1]] = [(grown & 0x7f) | 0x80, grown >> 7];
  }
  return Buffer.from(b).toString('base64');
}
