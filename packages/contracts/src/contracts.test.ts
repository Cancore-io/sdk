import { keccak_256 } from '@noble/hashes/sha3.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as abi from './abi';
import { FEE_CLAIM_TYPES } from './eip712';
import { BUILD_HASHES, BYTECODE_HASHES, CONTRACTS_RELEASE, describeRevert } from './index';
import { DEPLOYMENTS, deploymentOf } from './deployments';
import { NETWORKS, NETWORK_ALIASES, networkByChainId, networkKindOf, networkOf } from './networks';

const specDir = join(__dirname, '..', 'spec', 'abi');
const snapshots = readdirSync(specDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
// The generator's naming rule, restated here so the test checks it rather than reuses it.
const upper = (name: string) =>
  name.replace(/([A-Z]{2,})([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
const constName = (name: string) => `${upper(name)}_ABI`;

// The TypeScript is generated from the JSON; if someone edits one and not the
// other, the package ships an ABI nobody reviewed.
test.each(snapshots)('%s: the exported ABI equals the reviewed JSON snapshot', (name) => {
  const json = JSON.parse(readFileSync(join(specDir, `${name}.json`), 'utf8'));
  const exported = (abi as unknown as Record<string, unknown>)[constName(name)];
  expect(exported).toBeDefined();
  expect(exported).toEqual(json);
});

test('the snapshot set is the whole contracts surface, not a sample of it', () => {
  expect(snapshots).toEqual([
    'AttestorSet', 'CNRX', 'CNRXStaking', 'CancoreRouter', 'FeeVault', 'HTLC', 'IAttribute', 'IBurnMintERC20', 'ICancoreRouter', 'IFormula', 'IHTLC',
    'IPayment', 'IPermit2', 'IResolver', 'IStep', 'IVariableRole', 'MultiBalanceChecker', 'PointsClaim',
  ]);
});

// Export names are API: once published they do not move. 0.1.0 shipped the
// IBURN_MINT_ERC20 / IHTLC / IPERMIT2 spellings; CNRX_STAKING is the first name
// the acronym rule splits.
test('the ABI export names are exactly these', () => {
  expect(Object.keys(abi).filter((k) => k.endsWith('_ABI')).sort()).toEqual([
    'ATTESTOR_SET_ABI', 'CANCORE_ROUTER_ABI', 'CNRX_ABI', 'CNRX_STAKING_ABI', 'FEE_VAULT_ABI', 'HTLC_ABI',
    'IATTRIBUTE_ABI', 'IBURN_MINT_ERC20_ABI', 'ICANCORE_ROUTER_ABI', 'IFORMULA_ABI', 'IHTLC_ABI',
    'IPAYMENT_ABI', 'IPERMIT2_ABI', 'IRESOLVER_ABI', 'ISTEP_ABI', 'IVARIABLE_ROLE_ABI', 'MULTI_BALANCE_CHECKER_ABI', 'POINTS_CLAIM_ABI',
  ]);
});

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
type Input = { type: string; components?: Input[] };
const canonical = (i: Input): string =>
  i.type.startsWith('tuple') ? `(${(i.components ?? []).map(canonical).join(',')})${i.type.slice(5)}` : i.type;

// The selector tables are data an integrator decodes reverts with; a wrong
// selector is a revert that reads as "unknown". Recompute every one, for every
// snapshot that declares errors (SDK-2).
const withErrors = snapshots.filter((name) =>
  (JSON.parse(readFileSync(join(specDir, `${name}.json`), 'utf8')) as Array<{ type: string }>).some((e) => e.type === 'error'),
);

test('the error tables cover the router, its interface and the attestor set', () => {
  expect(withErrors).toEqual(expect.arrayContaining(['AttestorSet', 'CNRX', 'CancoreRouter', 'FeeVault', 'HTLC', 'ICancoreRouter']));
});

test.each(withErrors)('%s: every custom error has its keccak selector, and nothing else is in the table', (name) => {
  const json = JSON.parse(readFileSync(join(specDir, `${name}.json`), 'utf8')) as Array<{ type: string; name: string; inputs: Input[] }>;
  const table = (abi as unknown as Record<string, Readonly<Record<string, string>>>)[`${upper(name)}_ERRORS`];
  const expected: Record<string, string> = {};
  for (const e of json.filter((x) => x.type === 'error')) {
    const sig = `${e.name}(${e.inputs.map(canonical).join(',')})`;
    expected[`0x${hex(keccak_256(new TextEncoder().encode(sig)).slice(0, 4))}`] = sig;
  }
  expect(table).toEqual(expected);
});

// The Cancore app kept this table by hand (CAN-1042). The generated one must
// agree on every pair it lists — that is the proof the generator computes what
// the hand table meant, and it is what lets the app delete its copy.
test('the HTLC selectors agree with the table the app maintained by hand', () => {
  const handWritten: Record<string, string> = {
    '0xd92e233d': 'ZeroAddress()',
    '0x1f2a2005': 'ZeroAmount()',
    '0xe4280dc5': 'InvalidPreImage()',
    '0xbb53f262': 'ClaimTimeExpired()',
    '0x91624fbf': 'RetakeTimeNotReached()',
    '0x700925ab': 'UnauthorizedClaim()',
    '0xc2103d62': 'UnauthorizedRetake()',
    '0x748d1509': 'LockAlreadyExists()',
    '0xc10ddcde': 'LockNotFound()',
    '0x90b8ec18': 'TransferFailed()',
    '0x9e23841f': 'SenderEqualsReceiver()',
    '0x56d69198': 'InvalidFeeRate()',
    '0xa5574da6': 'InvalidUnlockTime()',
  };
  for (const [selector, sig] of Object.entries(handWritten)) expect(abi.HTLC_ERRORS[selector]).toBe(sig);
  expect(describeRevert('0xc10ddcde000000', [abi.HTLC_ERRORS])).toBe('LockNotFound()');
  expect(describeRevert('0x00000000', [abi.HTLC_ERRORS, abi.FEE_VAULT_ERRORS])).toBeUndefined();
});

test('BUG-1950 describeRevert names only a selector the table itself holds, never an inherited key', () => {
  for (const key of ['__proto__', 'toString', 'valueOf']) {
    expect(describeRevert(key, [abi.HTLC_ERRORS])).toBeUndefined();
  }
});

test('BUG-1950 an inherited key is neither an alias nor a network', () => {
  for (const key of ['__proto__', 'toString', 'constructor']) {
    expect(networkOf(key)).toBeUndefined();
    expect(networkKindOf(key)).toBeUndefined();
  }
  expect(networkOf('eth')?.id).toBe('ethereum');
});

test("BUG-1950 deploymentOf resolves the 'eth' alias as networkOf does", () => {
  expect(deploymentOf('mainnet', 'eth')).toBe(deploymentOf('mainnet', 'ethereum'));
  expect(deploymentOf('mainnet', 'eth')).toBeDefined();
  expect(deploymentOf('mainnet', '__proto__')).toBeUndefined();
});

test('the release identity names the contracts version and a build hash per contract in the release', () => {
  expect(CONTRACTS_RELEASE.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(CONTRACTS_RELEASE.commit).toMatch(/^[0-9a-f]{40}$/);
  for (const name of ['HTLC', 'FeeVault', 'CNRX', 'MultiBalanceChecker', 'CancoreRouter']) {
    const build = BUILD_HASHES[name as keyof typeof BUILD_HASHES];
    expect(build.creationHexSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(build.runtimeHexSha256).toMatch(/^[0-9a-f]{64}$/);
    // The length of a 0x-prefixed hex text: even, and more than the prefix.
    for (const length of [build.creationHexLength, build.runtimeHexLength]) {
      expect(length % 2).toBe(0);
      expect(length).toBeGreaterThan(2);
    }
  }
});

// The deprecated name must keep serving exactly the values it always did, so a
// consumer can move to BUILD_HASHES without anything changing underneath it.
test('BYTECODE_HASHES is the same data as BUILD_HASHES under the old field names', () => {
  expect(Object.keys(BYTECODE_HASHES)).toEqual(Object.keys(BUILD_HASHES));
  for (const [name, old] of Object.entries(BYTECODE_HASHES)) {
    expect(BUILD_HASHES[name as keyof typeof BUILD_HASHES]).toEqual({
      creationHexSha256: old.bytecodeHash,
      runtimeHexSha256: old.deployedBytecodeHash,
      creationHexLength: old.bytecodeLength,
      runtimeHexLength: old.deployedBytecodeLength,
    });
  }
});

describe('networks', () => {
  test('ids are the keys, chain ids are unique, and every EVM chain has one', () => {
    for (const [id, n] of Object.entries(NETWORKS)) expect(n.id).toBe(id);
    const chainIds = Object.values(NETWORKS).filter((n) => n.chainId !== undefined).map((n) => n.chainId);
    expect(new Set(chainIds).size).toBe(chainIds.length);
    for (const n of Object.values(NETWORKS)) expect(n.kind === 'evm').toBe(n.chainId !== undefined);
  });

  test('aliases resolve, kinds branch, chain ids look up', () => {
    expect(networkOf('eth')?.id).toBe('ethereum');
    expect(networkKindOf('tron_nile')).toBe('tron');
    expect(networkKindOf('canton')).toBe('canton');
    expect(networkKindOf('nope')).toBeUndefined();
    expect(networkByChainId(11155111)?.id).toBe('sepolia');
    // CAN-3261: Base is registered before any deployment row exists, so a wallet
    // on Base resolves to an EVM network the API names.
    expect(networkByChainId(8453)?.id).toBe('base');
    expect(networkByChainId(84532)?.id).toBe('base_sepolia');
    expect(networkKindOf('base_sepolia')).toBe('evm');
    for (const alias of Object.keys(NETWORK_ALIASES)) expect(networkOf(alias)).toBeDefined();
  });
});

describe('deployments', () => {
  test('every deployment names a registered network with the same chain id, and a checksummed-looking address', () => {
    for (const rows of Object.values(DEPLOYMENTS)) {
      for (const d of rows) {
        expect(NETWORKS[d.network]?.chainId).toBe(d.chainId);
        expect(d.htlc).toMatch(/^0x[0-9a-fA-F]{40}$/);
      }
    }
    expect(deploymentOf('mainnet', 'ethereum')?.htlc).toBe('0xB3f8BD762fa2a895Ba8Cd35142b7b82b8b413F76');
    expect(deploymentOf('devnet', 'ethereum')).toBeUndefined();
  });

  test('every devnet chain with an intent router has it at its deployment block (evm-contracts deployments/router/dev, CAN-2331)', () => {
    // Values as recorded in evm-contracts deployments/router/dev/<network>.json and export.env.
    const records: Record<string, [router: string, block: number]> = {
      sepolia: ['0xfd227a0de77807206f4eEF9eE6eDd5795a45EF95', 11913649],
      bnb_testnet: ['0x57A8ad8392C5fF21aF52Fc3Cf246C1a464aCc6B1', 136752813],
      arbitrum_sepolia: ['0x7e27831316F7Ee8E44B96056F4354A6D1a22953a', 319105856],
      robinhood_testnet: ['0xF833A980ae858fe3cD14a79a9f610525AbB95BF9', 135089078],
    };
    const routed = DEPLOYMENTS.devnet.filter((d) => d.router !== undefined);
    expect(routed.map((d) => d.network).sort()).toEqual(Object.keys(records).sort());
    // Base Sepolia carries the HTLC rail only; the intent rail on Base follows its prod rollout (CAN-3260).
    expect(deploymentOf('devnet', 'base_sepolia')).toMatchObject({ htlc: '0xdA2bbf80d1F3e5689eDbF56488201bB05bCCBc5E' });
    expect(deploymentOf('devnet', 'base_sepolia')?.router).toBeUndefined();
    for (const [network, [router, block]] of Object.entries(records)) {
      expect(deploymentOf('devnet', network)).toMatchObject({ router, routerBlock: block });
    }
    const routers = routed.map((d) => d.router!.toLowerCase());
    expect(new Set(routers).size).toBe(routers.length);
  });

  test('CAN-3914: every mainnet chain has its own intent router at its deployment block (evm-contracts deployments/router/mainnet, CAN-2530)', () => {
    // Values as recorded in evm-contracts deployments/router/mainnet/<network>.json.
    const records: Record<string, [router: string, block: number]> = {
      ethereum: ['0x14b1Fa19FF8E9b966caa85Ec72B8e522b611aed4', 26607203],
      bnb: ['0x7E445DcA1ABF9066cDae7c5e07300BE9E08ebEd1', 138728111],
      arbitrum: ['0x7E445DcA1ABF9066cDae7c5e07300BE9E08ebEd1', 532363458],
      robinhood: ['0x25784cB63423eD76492aB82366d11Da1feba373A', 135546182],
      base: ['0x15A3e8B3d03a8171A0aCF50bea041a236ec8978e', 69021619],
    };
    expect(DEPLOYMENTS.mainnet.map((d) => d.network).sort()).toEqual(Object.keys(records).sort());
    for (const [network, [router, block]] of Object.entries(records)) {
      expect(deploymentOf('mainnet', network)).toMatchObject({ router, routerBlock: block });
    }
    const others = new Set([...DEPLOYMENTS.devnet, ...DEPLOYMENTS.testnet].flatMap((d) => (d.router ? [d.router.toLowerCase()] : [])));
    expect(Object.values(records).some(([router]) => others.has(router.toLowerCase()))).toBe(false);
  });

  test('every testnet chain has its own intent router at its deployment block (evm-contracts deployments/router/testnet, CAN-2529)', () => {
    // Values as recorded in evm-contracts deployments/router/testnet/<network>.json and export.env.
    const records: Record<string, [router: string, block: number]> = {
      sepolia: ['0x47aB91BdE6fd3f64569F564bC16683Ca5F4e95E2', 12146929],
      bnb_testnet: ['0x5738179f689072738637100f66a8aba8C0285106', 143053812],
      arbitrum_sepolia: ['0xE730cAC55E115e578dF2057242ee30f70bCe27e5', 329760799],
      robinhood_testnet: ['0xEd5ee3476202510F62D8b1dec1e833834033fe3F', 154049182],
      base_sepolia: ['0xBb6429843614fE4F81641B0404b7591Eae4275E8', 59527026],
    };
    expect(DEPLOYMENTS.testnet.map((d) => d.network).sort()).toEqual(Object.keys(records).sort());
    for (const [network, [router, block]] of Object.entries(records)) {
      expect(deploymentOf('testnet', network)).toMatchObject({ router, routerBlock: block });
    }
    // The testnet stand runs its own routers, never the dev stand's.
    const dev = new Set(DEPLOYMENTS.devnet.flatMap((d) => (d.router ? [d.router.toLowerCase()] : [])));
    expect(Object.values(records).some(([router]) => dev.has(router.toLowerCase()))).toBe(false);
  });
});

test('the FeeClaim struct is the contract’s, field for field, in order', () => {
  expect(FEE_CLAIM_TYPES.FeeClaim.map((f) => `${f.type} ${f.name}`)).toEqual([
    'address token', 'address to', 'uint256 amount', 'uint256 nonce', 'uint256 deadline',
  ]);
});
