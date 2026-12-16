import { runInNewContext } from 'node:vm';
import {
  base64UrlToBuffer,
  binaryStringToBytes,
  bufferToBase64Url,
  bytesToBinaryString,
  bytesToHex,
  hexToBytes,
  toUint8Array,
} from './bytes';

describe('bytes', () => {
  it('round-trips base64url including padding-edge lengths', () => {
    for (const len of [0, 1, 2, 3, 16, 32, 33]) {
      const bytes = new Uint8Array(len).map((_, i) => i % 256);
      const encoded = bufferToBase64Url(bytes);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(base64UrlToBuffer(encoded)).toEqual(bytes);
    }
  });

  it('converts both ArrayBuffer and typed-array views to Uint8Array', () => {
    const ab = new Uint8Array([1, 2, 3, 4]).buffer;
    expect(toUint8Array(ab)).toEqual(new Uint8Array([1, 2, 3, 4]));

    const backing = new Uint8Array([9, 9, 5, 6, 7, 9, 9]);
    const view = new Uint8Array(backing.buffer, 2, 3); // offset view: [5, 6, 7]
    expect(toUint8Array(view)).toEqual(new Uint8Array([5, 6, 7]));
  });

  describe('a buffer from another realm (BUG-1904)', () => {
    const otherRealm = <T>(code: string): T => runInNewContext(code) as T;

    it('TC-SDK-1904-01: an ArrayBuffer from another realm keeps all its bytes', () => {
      const foreign = otherRealm<ArrayBuffer>('new Uint8Array(32).fill(7).buffer');
      expect(foreign instanceof ArrayBuffer).toBe(false);

      const bytes = toUint8Array(foreign);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(bytes)).toEqual(new Array(32).fill(7));
    });

    it('TC-SDK-1904-02: a view from another realm keeps its offset and length', () => {
      const u8 = otherRealm<Uint8Array<ArrayBuffer>>('new Uint8Array([9, 9, 5, 6, 7, 9, 9]).subarray(2, 5)');
      expect(Array.from(toUint8Array(u8))).toEqual([5, 6, 7]);

      const dv = otherRealm<DataView<ArrayBuffer>>('new DataView(new Uint8Array([9, 1, 2, 3, 9]).buffer, 1, 3)');
      expect(Array.from(toUint8Array(dv))).toEqual([1, 2, 3]);
    });

    it('TC-SDK-1904-03: the result shares memory with the source, as for a same-realm buffer', () => {
      const foreign = otherRealm<ArrayBuffer>('new ArrayBuffer(4)');
      toUint8Array(foreign)[0] = 42;
      expect(new Uint8Array(foreign)[0]).toBe(42);
    });

    it.each([
      ['a number', '32'],
      ['a numeric string', "'32'"],
      ['an array-like', '({ length: 32 })'],
      ['an array', '[1, 2, 3]'],
      ['a SharedArrayBuffer', 'new SharedArrayBuffer(32)'],
      ['a view of a SharedArrayBuffer', 'new Uint8Array(new SharedArrayBuffer(32))'],
    ])('TC-SDK-1904-08: refuses %s from another realm instead of making bytes of it', (_label, code) => {
      expect(() => toUint8Array(otherRealm<BufferSource>(code))).toThrow('Expected an ArrayBuffer or an ArrayBuffer view');
    });
  });

  it('round-trips hex encoding', () => {
    const bytes = new Uint8Array([0, 1, 15, 16, 255]);
    expect(bytesToHex(bytes)).toBe('00010f10ff');
    expect(hexToBytes('00010f10ff')).toEqual(bytes);
    expect(hexToBytes('0X00010F10FF')).toEqual(bytes);
  });

  it('rejects malformed hex input', () => {
    expect(() => hexToBytes('abc')).toThrow('Invalid hex string');
    expect(() => hexToBytes('zz')).toThrow('Invalid hex string');
  });

  it('round-trips the binary-string convention used by signMessage callers', () => {
    const bytes = new Uint8Array(256).map((_, i) => i); // full byte range, including >127
    const str = bytesToBinaryString(bytes);
    expect(str).toHaveLength(256);
    expect(binaryStringToBytes(str)).toEqual(bytes);
  });
});
