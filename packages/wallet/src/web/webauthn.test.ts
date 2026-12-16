import { runInNewContext } from 'node:vm';
import { unwrapSeed, wrapSeed } from '../aesGcm';
import { deriveWrappingKey, WRAP_INFO } from '../hkdf';
import { isWebAuthnSupported, registerPasskey, evalPrf } from './webauthn';

describe('webauthn lib', () => {
  const originalPublicKeyCredential = global.PublicKeyCredential;
  const originalCredentials = navigator.credentials;

  afterEach(() => {
    (global as any).PublicKeyCredential = originalPublicKeyCredential;
    Object.defineProperty(navigator, 'credentials', {
      writable: true,
      value: originalCredentials,
    });
    jest.clearAllMocks();
  });

  it('checks if WebAuthn is supported', () => {
    (global as any).PublicKeyCredential = jest.fn();
    expect(isWebAuthnSupported()).toBe(true);

    delete (global as any).PublicKeyCredential;
    expect(isWebAuthnSupported()).toBe(false);
  });

  it('registers a passkey successfully', async () => {
    (global as any).PublicKeyCredential = jest.fn();

    const mockCredential = {
      rawId: new Uint8Array([1, 2, 3]).buffer,
      authenticatorAttachment: 'platform',
      getClientExtensionResults: () => ({ prf: { enabled: true } }),
      response: {
        getTransports: () => ['internal'],
      },
    };

    Object.defineProperty(navigator, 'credentials', {
      writable: true,
      value: {
        create: jest.fn().mockResolvedValue(mockCredential),
      },
    });

    const result = await registerPasskey('cancore.io', 'alice@cancore.io');
    expect(result.prfEnabled).toBe(true);
    expect(result.authenticatorAttachment).toBe('platform');
    expect(result.transports).toEqual(['internal']);
  });

  it('throws error during registration if credential is null', async () => {
    (global as any).PublicKeyCredential = jest.fn();

    Object.defineProperty(navigator, 'credentials', {
      writable: true,
      value: {
        create: jest.fn().mockResolvedValue(null),
      },
    });

    await expect(registerPasskey('cancore.io', 'alice@cancore.io')).rejects.toThrow(
      'No credential returned (user cancelled or authenticator declined)',
    );
  });

  it('evaluates PRF for an existing credential', async () => {
    (global as any).PublicKeyCredential = jest.fn();

    const prfOutput = new Uint8Array(32).fill(10).buffer;
    const mockAssertion = {
      rawId: new Uint8Array([1, 2, 3]).buffer,
      getClientExtensionResults: () => ({
        prf: { results: { first: prfOutput } },
      }),
    };

    Object.defineProperty(navigator, 'credentials', {
      writable: true,
      value: {
        get: jest.fn().mockResolvedValue(mockAssertion),
      },
    });

    const salt = new Uint8Array(32);
    const result = await evalPrf('AQID', 'cancore.io', salt);
    expect(result).toEqual(new Uint8Array(32).fill(10));
  });

  it('throws error in evalPrf if PRF output is missing', async () => {
    (global as any).PublicKeyCredential = jest.fn();

    const mockAssertion = {
      rawId: new Uint8Array([1, 2, 3]).buffer,
      getClientExtensionResults: () => ({ prf: {} }),
    };

    Object.defineProperty(navigator, 'credentials', {
      writable: true,
      value: {
        get: jest.fn().mockResolvedValue(mockAssertion),
      },
    });

    const salt = new Uint8Array(32);
    await expect(evalPrf('AQID', 'cancore.io', salt)).rejects.toThrow(
      'Authenticator did not return a PRF output',
    );
  });

  describe('a PRF output from another realm (BUG-1904)', () => {
    const salt = new Uint8Array(32).fill(0x07);

    function authenticatorAnswering(first: BufferSource): void {
      (global as any).PublicKeyCredential = jest.fn();
      const assertion = {
        rawId: new Uint8Array([1, 2, 3]).buffer,
        getClientExtensionResults: () => ({ prf: { results: { first } } }),
      };
      Object.defineProperty(navigator, 'credentials', {
        writable: true,
        value: { get: jest.fn().mockResolvedValue(assertion) },
      });
    }

    async function emptyIkmKek(): Promise<CryptoKey> {
      const ikm = await crypto.subtle.importKey('raw', new Uint8Array(0), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(WRAP_INFO) },
        ikm,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt'],
      );
    }

    it('TC-SDK-1904-05: evalPrf returns all 32 bytes of a PRF output built in another realm', async () => {
      const foreign = runInNewContext('new Uint8Array(32).fill(0x5a).buffer') as ArrayBuffer;
      expect(foreign instanceof ArrayBuffer).toBe(false);
      authenticatorAnswering(foreign);

      const prf = await evalPrf('AQID', 'cancore.io', salt);
      expect(Array.from(prf)).toEqual(new Array(32).fill(0x5a));
    });

    it('TC-SDK-1904-06: a seed wrapped after a cross-realm PRF does not open with the empty-IKM key', async () => {
      authenticatorAnswering(runInNewContext('new Uint8Array(32).fill(0x5a).buffer') as ArrayBuffer);
      const seed = new Uint8Array(32).fill(0x11);

      const kek = await deriveWrappingKey(await evalPrf('AQID', 'cancore.io', salt), salt);
      const wrapped = await wrapSeed(kek, seed);

      await expect(unwrapSeed(await emptyIkmKek(), wrapped)).rejects.toThrow();
      expect(await unwrapSeed(kek, wrapped)).toEqual(seed);
    });

    it.each([
      ['an empty', 'new ArrayBuffer(0)', 0],
      ['a 16-byte', 'new Uint8Array(16).fill(1)', 16],
      ['a 64-byte', 'new Uint8Array(64).fill(1).buffer', 64],
    ])('TC-SDK-1904-07: evalPrf refuses %s PRF output', async (_label, code, length) => {
      authenticatorAnswering(runInNewContext(code) as BufferSource);
      await expect(evalPrf('AQID', 'cancore.io', salt)).rejects.toThrow(
        `Authenticator returned a ${length}-byte PRF output, not 32`,
      );
    });

    it('TC-SDK-1904-09: evalPrf refuses a 32-long array-like that is not a buffer', async () => {
      authenticatorAnswering(runInNewContext('({ length: 32 })') as BufferSource);
      await expect(evalPrf('AQID', 'cancore.io', salt)).rejects.toThrow('Expected an ArrayBuffer or an ArrayBuffer view');
    });
  });
});
