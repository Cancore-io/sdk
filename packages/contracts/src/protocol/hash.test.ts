import { keccak256, toUtf8Bytes } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fillerMessageBodyHash, gatewayBodyHash, jcs, requestIdHash } from './hash';

const dir = join(__dirname, '..', '..', 'spec', 'protocol');
const load = <T>(...p: string[]): T => JSON.parse(readFileSync(join(dir, ...p), 'utf8')) as T;

type JcsCase = { note: string; texts: string[]; canonical: string; keccak256: string };
const { cases } = load<{ cases: JcsCase[] }>('vectors', 'jcs.json');

describe('JCS (RFC 8785) golden cases', () => {
  test.each(cases.map((c) => [c.note, c] as const))('%s', (_n, c) => {
    expect(c.texts.length).toBeGreaterThanOrEqual(2);
    for (const text of c.texts) expect(jcs(JSON.parse(text))).toBe(c.canonical);
    expect(keccak256(toUtf8Bytes(c.canonical))).toBe(c.keccak256);
  });

  test('the cases cover arrays, null, non-BMP keys and 2^53 − 1', () => {
    const all = cases.map((c) => c.canonical).join('');
    for (const needle of ['[', 'null', '😀', '9007199254740991']) expect(all).toContain(needle);
  });

  test.each([
    ['a fraction', { a: 1.5 }],
    ['an unsafe integer', { a: 2 ** 53 }],
    ['NaN', { a: Number.NaN }],
    ['a bigint', { a: 1n }],
    ['top-level undefined', undefined],
    ['undefined inside an array', [1, undefined]],
    ['a function', { a: () => 1 }],
  ])('refuses %s: no canonical form the gateway and a taker would agree on', (_n, value) => {
    expect(() => jcs(value)).toThrow(TypeError);
  });

  test('omits undefined object properties (including nested) like JSON.stringify, while keeping null', () => {
    expect(jcs({ a: undefined })).toBe('{}');
    expect(jcs({ b: 1, a: undefined })).toBe('{"b":1}');
    expect(jcs({ a: null, b: undefined, c: 0, d: false, e: '' })).toBe('{"a":null,"c":0,"d":false,"e":""}');

    const nested = {
      z: undefined,
      b: { y: undefined, x: 2, deep: { keep: true, drop: undefined } },
      a: [{ d: undefined, c: 'ok' }],
    };
    expect(jcs(nested)).toBe('{"a":[{"c":"ok"}],"b":{"deep":{"keep":true},"x":2}}');
    expect(jcs(nested)).toBe(jcs(JSON.parse(JSON.stringify(nested))));
  });

  test.each([
    ['a sparse array', Object.assign(new Array<number>(3), { 0: 1, 2: 2 })],
    ['a Date', new Date(0)],
    ['a class instance', new (class Point { x = 1; })()],
    ['a Map', new Map([['a', 1]])],
  ])('BUG-1950 refuses %s instead of writing text JSON.stringify would not', (_n, value) => {
    expect(() => jcs(value)).toThrow(TypeError);
  });

  test('BUG-1950 a null-prototype object is still a plain object', () => {
    const bare = Object.assign(Object.create(null), { b: 2, a: 1 });
    expect(jcs(bare)).toBe('{"a":1,"b":2}');
  });

  test('still throws TypeError for top-level undefined and array [undefined]', () => {
    expect(() => jcs(undefined)).toThrow(TypeError);
    expect(() => jcs([undefined])).toThrow(TypeError);
  });

  test('a lone surrogate is refused too', () => {
    expect(() => jcs({ a: '\ud800' })).toThrow();
  });
});

type GatewayVector = { note: string; body: Record<string, unknown>; jcs: string; message: { bodyHash: string } };
const gateway = load<{ vectors: GatewayVector[] }>('typed-data', 'GatewayMessage.json').vectors;

describe('gatewayBodyHash', () => {
  test.each(gateway.map((v) => [v.note, v] as const))('%s: canonical text and bodyHash of the vector', (_n, v) => {
    const { sig: _sig, ...unsigned } = v.body;
    expect(jcs(unsigned)).toBe(v.jcs);
    expect(gatewayBodyHash(v.body)).toBe(v.message.bodyHash);
  });

  // A5: key order and whitespace do not change what the gateway signed.
  test('A5: two texts of one ticket.offer, keys and spacing permuted, hash alike', () => {
    const offer = gateway[0]!.body;
    const permuted = Object.fromEntries(Object.entries(offer).reverse());
    const text1 = JSON.stringify(offer);
    const text2 = JSON.stringify(permuted, null, 3);
    expect(text1).not.toBe(text2);
    expect(gatewayBodyHash(JSON.parse(text2))).toBe(gatewayBodyHash(JSON.parse(text1)));
    expect(gatewayBodyHash(JSON.parse(text1))).toBe(gateway[0]!.message.bodyHash);
  });

  test('sig is outside the body; every other field is inside it', () => {
    const offer = gateway[0]!.body;
    expect(gatewayBodyHash({ ...offer, sig: `0x${'22'.repeat(65)}` })).toBe(gatewayBodyHash(offer));
    expect(gatewayBodyHash({ ...offer, x: 1 })).not.toBe(gatewayBodyHash(offer));
  });

  test('omits optional undefined fields to match JSON.stringify wire bytes', () => {
    const offer = gateway[0]!.body;
    const withUndefined = { ...offer, optionalTop: undefined, nested: { a: 1, skip: undefined } };
    const withoutUndefined = { ...offer, nested: { a: 1 } };
    expect(gatewayBodyHash({ ...offer, optionalTop: undefined })).toBe(gatewayBodyHash(offer));
    expect(gatewayBodyHash(withUndefined)).toBe(gatewayBodyHash(withoutUndefined));
    expect(gatewayBodyHash(withUndefined)).toBe(gatewayBodyHash(JSON.parse(JSON.stringify(withUndefined))));
  });
});

type FillerVector = { note: string; body: Record<string, unknown>; jcs: string; message: { bodyHash: string } };
const filler = load<{ vectors: FillerVector[] }>('typed-data', 'FillerMessage.json').vectors;

describe('fillerMessageBodyHash', () => {
  test.each(filler.map((v) => [v.note, v] as const))('%s: canonical text and bodyHash of the vector', (_n, v) => {
    const { msgSig: _m, ...unsigned } = v.body;
    expect(jcs(unsigned)).toBe(v.jcs);
    expect(fillerMessageBodyHash(v.body)).toBe(v.message.bodyHash);
    expect(keccak256(toUtf8Bytes(v.jcs))).toBe(v.message.bodyHash);
  });

  test('msgSig is outside the body; id, fillerId, sentAt and the inner sig are inside it', () => {
    const intent = filler[0]!.body;
    expect(intent.sig).toBeDefined();
    expect(fillerMessageBodyHash({ ...intent, msgSig: `0x${'22'.repeat(65)}` })).toBe(fillerMessageBodyHash(intent));
    for (const [field, value] of [['id', 'i-2'], ['fillerId', 'zeta-liquidity'], ['sentAt', 1790000021001], ['sig', `0x${'33'.repeat(65)}`]] as const) {
      expect([field, fillerMessageBodyHash({ ...intent, [field]: value })]).not.toEqual([field, fillerMessageBodyHash(intent)]);
    }
  });

  test('the twin of gatewayBodyHash: each drops only its own signature field', () => {
    const body = { type: 'pong', id: 'x', fillerId: 'acme', sentAt: 1790000000000, re: 'y' };
    expect(fillerMessageBodyHash({ ...body, msgSig: '0x01' })).toBe(gatewayBodyHash({ ...body, sig: '0x01' }));
    expect(fillerMessageBodyHash({ ...body, sig: '0x01' })).not.toBe(fillerMessageBodyHash(body));
  });

  test('omits optional undefined fields to match JSON.stringify wire bytes', () => {
    const intent = filler[0]!.body;
    const withUndefined = { ...intent, optionalNote: undefined, meta: { tag: 'v1', extra: undefined } };
    const withoutUndefined = { ...intent, meta: { tag: 'v1' } };
    expect(fillerMessageBodyHash({ ...intent, optionalNote: undefined })).toBe(fillerMessageBodyHash(intent));
    expect(fillerMessageBodyHash(withUndefined)).toBe(fillerMessageBodyHash(withoutUndefined));
    expect(fillerMessageBodyHash(withUndefined)).toBe(fillerMessageBodyHash(JSON.parse(JSON.stringify(withUndefined))));
  });
});

describe('requestIdHash', () => {
  type QuoteVector = { requestIdString: string; message: { requestId: string } };
  const quotes = load<{ vectors: QuoteVector[] }>('typed-data', 'FillerQuote.json').vectors;

  test('keccak256(utf8(requestId)) of every FillerQuote vector', () => {
    for (const v of quotes) expect(requestIdHash(v.requestIdString)).toBe(v.message.requestId);
  });
  test.each([[''], ['x'.repeat(65)], ['has space'], ['non-ascii-é'], ['tab\t']])('refuses %j: not 1..64 printable ASCII', (id) => {
    expect(() => requestIdHash(id)).toThrow();
  });
});
