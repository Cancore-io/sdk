import Ajv2020 from 'ajv/dist/2020';
import { keccak256, recoverAddress, Signature, SigningKey } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILL_PROOF_TYPES, FILL_PROOF_TYPE_STRING, fillProofDomain } from '../eip712';
import { hashOrder } from '../order';
import { gatewayBodyHash, hashTypedData, jcs } from './hash';
import { fillerIdHash } from './identity';
import { ERROR_HTTP_STATUS } from './messages';
import { messageSchemaRef, MESSAGE_DIRECTIONS, PROTOCOL_SCHEMAS, REST_ENDPOINTS, SCHEMA_VOCABULARY } from './schemas';
import {
  cantonSigEntries, isCantonSource, settleAttestationsErrors, settleAttestationsPayload, settleAttestationsPayloadHash, settleAttestationsShapeErrors, settleSigs,
  type SettleAttestations, type SettleAttestationsPayload,
} from './settleAttestations';
import { FILLER_PROTOCOL_DOMAIN, GATEWAY_MESSAGE_TYPES, ORDER_TYPES, type Hex, type Order } from './typedData';

type Case = {
  note: string;
  domain: { chainId: string; verifyingContract: Hex };
  order: Order;
  digest: Hex;
  set: { setId: number; threshold: number; members: Hex[] };
  rsv?: Hex[];
  ws: SettleAttestations;
  rest: SettleAttestations;
  payloadJcs: string;
  payloadHash: Hex;
};
const vectors = JSON.parse(readFileSync(join(__dirname, '..', '..', 'spec', 'protocol', 'vectors', 'settle-attestations.json'), 'utf8')) as {
  fillProofTypeString: string;
  gateway: Hex;
  attestors: { role: string; address: Hex; pubKey: Hex }[];
  outsider: Hex;
  cases: { evm: Case; canton: Case };
  invalid: { note: string; rule: string; payload: SettleAttestationsPayload }[];
};
const { evm, canton } = vectors.cases;
const CASES = [['evm', evm], ['canton', canton]] as const;

const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addVocabulary([...SCHEMA_VOCABULARY]);
for (const s of Object.values(PROTOCOL_SCHEMAS)) ajv.addSchema(s as object);
const errorsOf = (frame: unknown) => (ajv.validate(messageSchemaRef('settle.attestations', 'S2F'), frame) ? [] : ajv.errors!);
const clone = <T>(v: T): T => structuredClone(v);

const proofDigest = (c: Case, proof = c.ws.proof) =>
  hashTypedData({ domain: fillProofDomain(BigInt(c.domain.chainId), c.domain.verifyingContract), types: FILL_PROOF_TYPES, primaryType: 'FillProof', message: { ...proof } });

/** Minimal DER → 64-byte r ‖ s, refusing a non-minimal or malformed encoding (what Daml's verifier aborts on). */
function rsFromMinimalDer(der: Hex): { r: string; s: string } {
  const b = Buffer.from(der.slice(2), 'hex');
  expect(b[0]).toBe(0x30);
  expect(b[1]).toBe(b.length - 2);
  let i = 2;
  const int = () => {
    expect(b[i]).toBe(0x02);
    const len = b[i + 1]!;
    const v = b.subarray(i + 2, i + 2 + len);
    i += 2 + len;
    expect(len).toBeGreaterThan(0);
    if (len > 1) expect(v[0] === 0 && v[1]! < 0x80).toBe(false); // no superfluous leading zero
    expect(v[0]! & 0x80).toBe(0); // positive
    return v.toString('hex').replace(/^00/, '').padStart(64, '0');
  };
  const r = int();
  const s = int();
  expect(i).toBe(b.length);
  return { r, s };
}
const addressOfSpki = (spki: Hex) => `0x${keccak256(`0x${spki.slice(2 + 46 + 2)}`).slice(26)}`;

describe('schema', () => {
  test('one more S→F frame type, addressed, timed and signed', () => {
    expect(MESSAGE_DIRECTIONS['settle.attestations']).toBe('S2F');
  });
  test('proof is the FillProof the source router hashes, field for field, and the vectors were generated from it', () => {
    const fillProof = (PROTOCOL_SCHEMAS.messages as { $defs: Record<string, { required: string[]; properties: object }> }).$defs.fillProof!;
    const names = FILL_PROOF_TYPES.FillProof.map((f) => f.name);
    expect(fillProof.required).toEqual(names);
    expect(Object.keys(fillProof.properties)).toEqual(names);
    expect(vectors.fillProofTypeString).toBe(FILL_PROOF_TYPE_STRING);
  });
  test.each(CASES)('%s: the pushed frame and the REST body validate', (_, c) => {
    expect(errorsOf(c.ws)).toEqual([]);
    expect(errorsOf(c.rest)).toEqual([]);
  });
  test('the entry form follows sourceChainId: an EVM entry on a Canton source is refused, and the other way round', () => {
    expect(errorsOf({ ...clone(canton.ws), signatures: evm.ws.signatures }).length).toBeGreaterThan(0);
    expect(errorsOf({ ...clone(evm.ws), signatures: canton.ws.signatures }).length).toBeGreaterThan(0);
  });
  test.each([
    ['signatures', []],
    ['threshold', 0],
    ['attempt', '0'],
    ['refundAfter', 1790002400],
    ['sourceChainId', 'eip155:01'],
    ['orderHash', `0x${'AB'.repeat(32)}`],
  ])('%s = %j is refused', (field, bad) => {
    const errors = errorsOf({ ...clone(evm.ws), [field]: bad });
    expect(errors.map((e) => e.instancePath)).toContain(`/${field}`);
  });
  test.each(['fillerId', 'repayTo', 'amountDelivered', 'setId'])('proof without %s is refused', (field) => {
    const frame = clone(evm.ws);
    delete (frame.proof as unknown as Record<string, unknown>)[field];
    expect(errorsOf(frame).length).toBeGreaterThan(0);
  });
  test.each([
    ['pubKey', `0x${'00'.repeat(88)}`],
    ['signature', canton.rsv![0]!],
    ['signature', '0x3006020101020101'.slice(0, 10)],
  ])('Canton entry: %s = %j is refused', (field, bad) => {
    const frame = clone(canton.ws);
    (frame.signatures[0] as unknown as Record<string, unknown>)[field] = bad;
    expect(errorsOf(frame).length).toBeGreaterThan(0);
  });
  test('envelope: no sig, no fillerId or sentAt in seconds is refused; an unknown field is ignored (V-2)', () => {
    for (const [k, v] of [['sig', undefined], ['fillerId', undefined], ['sentAt', 1790000160]] as const) expect(errorsOf({ ...clone(evm.ws), [k]: v }).length).toBeGreaterThan(0);
    expect(errorsOf({ ...clone(evm.ws), relayHint: 'x' })).toEqual([]);
  });
  test('REST: GET /v1/filler/attestations/{orderHash} answers the frame; ATTESTATIONS_NOT_READY is a 404', () => {
    const e = REST_ENDPOINTS.find((x) => x.path === '/v1/filler/attestations/{orderHash}');
    expect(e).toEqual({ method: 'GET', path: '/v1/filler/attestations/{orderHash}', auth: 'bearer', response: 'messages.schema.json#/$defs/settle.attestations' });
    expect(ERROR_HTTP_STATUS.ATTESTATIONS_NOT_READY).toBe(404);
    expect(ERROR_HTTP_STATUS.UNKNOWN_TICKET).toBe(404);
  });
});

describe.each(CASES)('%s vector', (_, c) => {
  test('WebSocket frame and REST body carry the same payload, byte for byte', () => {
    expect(c.ws.sentAt).not.toBe(c.rest.sentAt);
    expect(jcs(settleAttestationsPayload(c.ws))).toBe(c.payloadJcs);
    expect(jcs(settleAttestationsPayload(c.rest))).toBe(c.payloadJcs);
    expect(settleAttestationsPayloadHash(c.ws)).toBe(c.payloadHash);
    expect(settleAttestationsPayloadHash(c.rest)).toBe(c.payloadHash);
  });
  test('both are signed by the gateway (GatewayMessage over the JCS body)', () => {
    for (const frame of [c.ws, c.rest]) {
      const { sig, ...unsigned } = frame;
      const digest = hashTypedData({ domain: FILLER_PROTOCOL_DOMAIN, types: GATEWAY_MESSAGE_TYPES, primaryType: 'GatewayMessage', message: { bodyHash: gatewayBodyHash(unsigned) } });
      expect(recoverAddress(digest, sig).toLowerCase()).toBe(vectors.gateway);
    }
  });
  test('the order is the 12-field Order the router hashes, field for field', () => {
    expect(Object.keys(c.order)).toEqual(ORDER_TYPES.Order.map((f) => f.name));
  });
  test('the proof is of this order: proof.orderHash and the frame orderHash are hashOrder(order) in the case domain', () => {
    const orderHash = hashOrder(c.order, { chainId: BigInt(c.domain.chainId), verifyingContract: c.domain.verifyingContract });
    expect(c.ws.proof.orderHash).toBe(orderHash);
    expect(c.rest.proof.orderHash).toBe(orderHash);
    expect(c.ws.orderHash).toBe(orderHash);
    expect(c.rest.orderHash).toBe(orderHash);
  });
  test('the proof names the filler of the order (WrongFiller otherwise) and the frame is addressed to it', () => {
    expect(c.ws.proof.fillerId).toBe(c.order.fillerId);
    expect(c.rest.proof.fillerId).toBe(c.order.fillerId);
    expect(fillerIdHash(c.ws.fillerId)).toBe(c.order.fillerId);
    expect(fillerIdHash(c.rest.fillerId)).toBe(c.order.fillerId);
  });
  test('the proof digest is reproduced by the shipped encoder', () => {
    expect(proofDigest(c)).toBe(c.digest);
  });
  test('the structural rules hold: at least threshold signatures, signers ascending, ids matching the proof', () => {
    expect(settleAttestationsErrors(settleAttestationsPayload(c.ws))).toEqual([]);
    expect(c.ws.signatures.length).toBeGreaterThanOrEqual(c.ws.threshold);
  });
  test('every signer is a member of the set and its signature verifies over the digest', () => {
    for (const s of c.ws.signatures) expect(c.set.members).toContain(s.signer);
    if (!isCantonSource(c.ws.sourceChainId)) {
      for (const s of c.ws.signatures) expect(recoverAddress(c.digest, s.signature).toLowerCase()).toBe(s.signer);
      return;
    }
    c.ws.signatures.forEach((s, i) => {
      const entry = s as { signer: Hex; pubKey: Hex; signature: Hex };
      expect(addressOfSpki(entry.pubKey)).toBe(entry.signer);
      expect(vectors.attestors.find((a) => a.address === entry.signer)?.pubKey).toBe(entry.pubKey);
      const { r, s: sv } = rsFromMinimalDer(entry.signature);
      const rsv = c.rsv![i]!;
      expect(`0x${r}${sv}`).toBe(rsv.slice(0, 130));
      const sig = Signature.from(rsv);
      expect(BigInt(sig.s)).toBeLessThanOrEqual(BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0')); // low-s
      expect(SigningKey.recoverPublicKey(c.digest, sig)).toBe(`0x${entry.pubKey.slice(2 + 46)}`);
    });
  });
});

test('the Canton origin id exceeds 2^53: the order is hashed with BigInt(chainId), never a Number', () => {
  expect(BigInt(Number(canton.domain.chainId))).not.toBe(BigInt(canton.domain.chainId));
  expect(hashOrder(canton.order, { chainId: BigInt(canton.domain.chainId), verifyingContract: canton.domain.verifyingContract })).toBe(canton.ws.proof.orderHash);
});

describe('what the filler node submits', () => {
  test('EVM: settleSigs is the signature list in payload order', () => {
    expect(settleSigs(settleAttestationsPayload(evm.ws))).toEqual(evm.ws.signatures.map((s) => s.signature));
    expect(() => settleSigs(settleAttestationsPayload(canton.ws))).toThrow(/Canton source/);
  });
  test('Canton: cantonSigEntries is the Daml bundle, hex without 0x', () => {
    const bundle = cantonSigEntries(settleAttestationsPayload(canton.ws));
    expect(bundle).toHaveLength(canton.ws.signatures.length);
    for (const e of bundle) {
      expect(e.pubKey).toMatch(/^3056301006072a8648ce3d020106052b8104000a03420004[0-9a-f]{128}$/);
      expect(e.sig).toMatch(/^30[0-9a-f]+$/);
    }
    expect(() => cantonSigEntries(settleAttestationsPayload(evm.ws))).toThrow(/not a Canton source/);
  });
});

describe('invalid payloads a filler MUST refuse (T-7)', () => {
  const structural = ['threshold', 'ascending', 'attempt', 'setId', 'orderHash'];
  test.each(vectors.invalid.map((v) => [v.note, v] as const))('%s', (_, v) => {
    // schema-valid: the schema cannot see any of these
    expect(errorsOf({ ...v.payload, type: 'settle.attestations', id: evm.ws.id, fillerId: 'acme-markets', sentAt: evm.ws.sentAt, sig: evm.ws.sig })).toEqual([]);
    const errors = settleAttestationsErrors(v.payload);
    if (structural.includes(v.rule)) {
      expect(errors.length).toBeGreaterThan(0);
      return;
    }
    expect(errors).toEqual([]);
    const digest = proofDigest(evm, v.payload.proof);
    const ok = (v.payload.signatures as { signer: Hex; signature: Hex }[]).every(
      (s) => evm.set.members.includes(s.signer) && recoverAddress(digest, s.signature).toLowerCase() === s.signer,
    );
    expect(ok).toBe(false);
  });
  test('the outsider signs validly but is not a member', () => {
    expect(evm.set.members).not.toContain(vectors.outsider);
  });
});

describe('BUG-1916: a payload the rules cannot read is refused, never thrown on', () => {
  const valid = settleAttestationsPayload(evm.ws);
  const cantonValid = settleAttestationsPayload(canton.ws);
  test('BUG-1916: threshold 0 or missing with no signatures is an error, not an empty list', () => {
    expect(settleAttestationsErrors({ ...valid, threshold: 0, signatures: [] })).toContainEqual('threshold 0 is below 1');
    expect(settleAttestationsErrors({ ...valid, threshold: undefined as never, signatures: [] })).toContainEqual('threshold is malformed');
  });
  test.each([
    ['proof.orderHash missing', { ...valid, proof: { ...valid.proof, orderHash: undefined } }, 'proof.orderHash is malformed'],
    ['a signature without signer', { ...valid, signatures: [{ signature: '0x00' }] }, 'signatures[0].signer is malformed'],
    ['a null signature', { ...valid, signatures: [null] }, 'signatures[0] is not an object'],
    ['amountDelivered not decimal', { ...valid, proof: { ...valid.proof, amountDelivered: '1e18' } }, 'proof.amountDelivered is malformed'],
    ['refundAfter a number', { ...valid, refundAfter: 1 }, 'refundAfter is malformed'],
    ['proof null', { ...valid, proof: null }, 'proof is not an object'],
    ['proof.destination shorter than bytes32', { ...valid, proof: { ...valid.proof, destination: '0x12' } }, 'proof.destination is malformed'],
    ['proof.filledAt beyond uint64', { ...valid, proof: { ...valid.proof, filledAt: '18446744073709551616' } }, 'proof.filledAt is malformed'],
    ['proof.kind beyond uint8', { ...valid, proof: { ...valid.proof, kind: 256 } }, 'proof.kind is malformed'],
    ['a signer shorter than an address', { ...valid, signatures: [{ ...valid.signatures[0]!, signer: '0x01' }] }, 'signatures[0].signer is malformed'],
    ['signatures not a list', { ...valid, signatures: {} }, 'signatures is not a list'],
    ['a Canton entry with a malformed pubKey', { ...cantonValid, signatures: [{ ...cantonValid.signatures[0]!, pubKey: 1 }] }, 'signatures[0].pubKey is malformed'],
    ['a Canton entry without pubKey', { ...cantonValid, signatures: [valid.signatures[0]] }, 'signatures[0].pubKey is malformed'],
  ])('BUG-1916: %s', (_, payload, message) => {
    expect(() => settleAttestationsErrors(payload as never)).not.toThrow();
    expect(settleAttestationsErrors(payload as never)).toContainEqual(message);
    expect(settleAttestationsShapeErrors(payload)).toContainEqual(message);
  });
  const PROOF_KEYS = ['kind', 'orderHash', 'destination', 'fillRef', 'recipient', 'outputAsset', 'amountDelivered', 'filledAt', 'fillerId', 'repayTo', 'attempt', 'setId'];
  const fieldCases = (name: string, payload: SettleAttestationsPayload, entryKeys: string[]) => [
    ...['orderHash', 'attempt', 'sourceChainId', 'setId', 'threshold', 'refundAfter'].map((key) => [name, key, (bad: unknown) => ({ ...payload, [key]: bad })] as const),
    ...PROOF_KEYS.map((key) => [name, `proof.${key}`, (bad: unknown) => ({ ...payload, proof: { ...payload.proof, [key]: bad } })] as const),
    ...entryKeys.map((key) => [name, `signatures[0].${key}`, (bad: unknown) => ({ ...payload, signatures: [{ ...payload.signatures[0]!, [key]: bad }] })] as const),
  ];
  test.each([...fieldCases('EVM', valid, ['signer', 'signature']), ...fieldCases('Canton', cantonValid, ['signer', 'pubKey', 'signature'])])(
    'BUG-1916: %s payload, %s missing or of another JSON type is malformed',
    (_, path, withField) => {
      for (const bad of [undefined, { wrong: true }]) expect(settleAttestationsShapeErrors(withField(bad))).toEqual([`${path} is malformed`]);
    },
  );
  test('BUG-1916: both vector payloads have the shape; a non-object payload has none', () => {
    expect(settleAttestationsShapeErrors(valid)).toEqual([]);
    expect(settleAttestationsShapeErrors(cantonValid)).toEqual([]);
    expect(settleAttestationsShapeErrors(null)).toEqual(['payload is not an object']);
  });
});
