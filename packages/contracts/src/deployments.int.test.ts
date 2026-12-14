/**
 * CAN-2331 against the published package and the dev chains: `@cancore/contracts`
 * installed from the npm registry into a project that is not this repository,
 * its `DEPLOYMENTS.devnet` routers read on their own chains over public RPCs.
 * Read-only: no key, no transaction.
 *
 *   mkdir /tmp/consumer && cd /tmp/consumer && npm init -y && npm install @cancore/contracts@next
 *   CANCORE_CONTRACTS_INSTALLED=/tmp/consumer npm run test:int -- deployments
 *
 * Skipped without CANCORE_CONTRACTS_INSTALLED. In this repository's CI the
 * `deployments` job installs the package and runs this suite.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CANCORE_ROUTER_ABI } from './generated/CancoreRouter';
import { DEPLOYMENTS as SOURCE_DEPLOYMENTS, type EvmDeployment } from './deployments';
import { FILLER_GATEWAYS as SOURCE_GATEWAYS } from './protocol/gateway';
import { routerDomain } from './protocol/typedData';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const INSTALLED = process.env.CANCORE_CONTRACTS_INSTALLED;
const live = INSTALLED ? describe : describe.skip;

/** Public RPCs of the dev networks, in order of preference. Read-only. */
const RPCS: Record<string, readonly string[]> = {
  sepolia: ['https://ethereum-sepolia-rpc.publicnode.com', 'https://sepolia.drpc.org'],
  bnb_testnet: ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.binance.org:8545'],
  arbitrum_sepolia: ['https://sepolia-rollup.arbitrum.io/rpc', 'https://arbitrum-sepolia-rpc.publicnode.com'],
  robinhood_testnet: ['https://rpc.testnet.chain.robinhood.com'],
  base_sepolia: ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'],
  ethereum: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'],
  bnb: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'],
  arbitrum: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
  robinhood: ['https://rpc.mainnet.chain.robinhood.com'],
  base: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
};

// base_sepolia is on devnet with its HTLC only: evm-contracts deployments/router/dev has no router there (CAN-3364).
const ROUTER_NETWORKS = ['sepolia', 'bnb_testnet', 'arbitrum_sepolia', 'robinhood_testnet'];

interface Installed {
  version: string;
  devnet: EvmDeployment[];
  ticketSigners: string[];
  sepoliaRouter: string | undefined;
  testnet: EvmDeployment[];
  testnetTicketSigners: string[];
  mainnet: EvmDeployment[];
}

/** What the installed package exports, read by a plain `node` in the consumer project (ESM, no jest transform). */
const readInstalled = (dir: string): Installed =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DEPLOYMENTS, FILLER_GATEWAYS, deploymentOf } from '@cancore/contracts';
         import { readFileSync } from 'node:fs';
         const { version } = JSON.parse(readFileSync('node_modules/@cancore/contracts/package.json', 'utf8'));
         console.log(JSON.stringify({ version, devnet: DEPLOYMENTS.devnet, ticketSigners: FILLER_GATEWAYS.devnet.ticketSigners, sepoliaRouter: deploymentOf('devnet', 'sepolia')?.router, testnet: DEPLOYMENTS.testnet, testnetTicketSigners: FILLER_GATEWAYS.testnet.ticketSigners, mainnet: DEPLOYMENTS.mainnet }));`,
      ],
      { cwd: dir, encoding: 'utf8' },
    ),
  ) as Installed;

async function rpc<T>(network: string, method: string, params: readonly unknown[]): Promise<T> {
  const errors: string[] = [];
  for (const url of RPCS[network] ?? []) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const body = (await response.json()) as { result?: T; error?: { message: string } };
        if (body.error) throw new Error(body.error.message);
        return body.result as T;
      } catch (error) {
        errors.push(`${url}: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }
  throw new Error(`${network} ${method}: no RPC answered (${errors.join('; ')})`);
}

/** ERC-5267 `eip712Domain()` answer: `(bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, ...)`. */
function decodeEip712Domain(answer: string): { name: string; version: string; chainId: bigint; verifyingContract: string } {
  const word = (i: number) => answer.slice(2 + 64 * i, 2 + 64 * (i + 1));
  const text = (offsetWord: number) => {
    const at = Number(BigInt(`0x${word(offsetWord)}`)) / 32;
    const length = Number(BigInt(`0x${word(at)}`));
    return Buffer.from(answer.slice(2 + 64 * (at + 1), 2 + 64 * (at + 1) + 2 * length), 'hex').toString('utf8');
  };
  return { name: text(1), version: text(2), chainId: BigInt(`0x${word(3)}`), verifyingContract: `0x${word(4).slice(24)}` };
}

const selector = (signature: string) => `0x${bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8)}`;

live('CAN-2331: dev routers of the installed @cancore/contracts on their chains', () => {
  jest.setTimeout(120_000);
  const installed = INSTALLED ? readInstalled(INSTALLED) : ({} as Installed);
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string };
  const routed = (): EvmDeployment[] => installed.devnet.filter((d) => d.router !== undefined);

  test('TC-SDK-2331-01: the installed package names a router for every devnet chain that has one; deploymentOf(devnet, sepolia).router answers', () => {
    expect(routed().map((d) => d.network)).toEqual(expect.arrayContaining(ROUTER_NETWORKS));
    for (const d of routed()) {
      expect(d.router).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(Number.isSafeInteger(d.routerBlock)).toBe(true);
    }
    expect(installed.sepoliaRouter).toBe(installed.devnet.find((d) => d.network === 'sepolia')?.router);
  });

  test('TC-SDK-2331-02: the installed devnet routers are the ones of this source (when the installed version is this manifest)', () => {
    if (installed.version !== manifest.version) {
      // A release PR moves the manifest ahead of the registry; the chain checks below still hold the published data.
      expect(installed.version).toMatch(/^0\.2\.0-rc\.\d+$/);
      return;
    }
    const pick = (rows: readonly EvmDeployment[]) => rows.map(({ network, chainId, router, routerBlock }) => ({ network, chainId, router, routerBlock }));
    expect(pick(installed.devnet)).toEqual(pick(SOURCE_DEPLOYMENTS.devnet));
    expect(installed.ticketSigners).toEqual([...SOURCE_GATEWAYS.devnet.ticketSigners]);
  });

  test('TC-SDK-2331-03: every RPC is on the chain the deployment names, and every router has code there', async () => {
    await expectRoutersOnChain(installed.devnet);
  });

  test("TC-SDK-2331-04: the environment's ticket signers are ticket signers of every devnet router", async () => {
    await expectTicketSigners(routed(), installed.ticketSigners);
  });
});

live('CAN-2529: testnet routers of the installed @cancore/contracts on their chains', () => {
  jest.setTimeout(120_000);
  const installed = INSTALLED ? readInstalled(INSTALLED) : ({} as Installed);
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string };
  const routed = (): EvmDeployment[] => installed.testnet.filter((d) => d.router !== undefined);

  test('TC-SDK-2529-01: the installed testnet rows and signers are the ones of this source (when the installed version is this manifest)', () => {
    if (installed.version !== manifest.version) {
      expect(installed.version).toMatch(/^0\.2\.0-rc\.\d+$/);
      return;
    }
    const pick = (rows: readonly EvmDeployment[]) => rows.map(({ network, chainId, router, routerBlock }) => ({ network, chainId, router, routerBlock }));
    expect(pick(installed.testnet)).toEqual(pick(SOURCE_DEPLOYMENTS.testnet));
    expect(routed()).toHaveLength(installed.testnet.length);
    expect(installed.testnetTicketSigners).toEqual([...SOURCE_GATEWAYS.testnet.ticketSigners]);
  });

  test('TC-SDK-2529-02: every testnet RPC is on the chain the deployment names, and every router has code there', async () => {
    await expectRoutersOnChain(installed.testnet);
  });

  test("TC-SDK-2529-03: the testnet ticket signers are ticket signers of every testnet router", async () => {
    await expectTicketSigners(routed(), installed.testnetTicketSigners);
  });
});

live('CAN-3914: mainnet routers of the installed @cancore/contracts on their chains', () => {
  jest.setTimeout(120_000);
  const installed = INSTALLED ? readInstalled(INSTALLED) : ({} as Installed);
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string };
  // Releases before rc.31 carry no mainnet router; the source rows are what this branch ships.
  const rows = (): readonly EvmDeployment[] => (installed.version === manifest.version ? installed.mainnet : SOURCE_DEPLOYMENTS.mainnet);

  test('TC-SDK-3914-01: the installed mainnet rows are the ones of this source (when the installed version is this manifest)', () => {
    if (installed.version !== manifest.version) {
      expect(installed.version).toMatch(/^0\.2\.0-rc\.\d+$/);
      return;
    }
    const pick = (rows: readonly EvmDeployment[]) => rows.map(({ network, chainId, router, routerBlock }) => ({ network, chainId, router, routerBlock }));
    expect(pick(installed.mainnet)).toEqual(pick(SOURCE_DEPLOYMENTS.mainnet));
  });

  test('TC-SDK-3914-02: every mainnet RPC is on the chain the deployment names, and every router has code there', async () => {
    expect(rows().every((d) => d.router !== undefined)).toBe(true);
    await expectRoutersOnChain(rows());
  });

  test("TC-SDK-3914-03: every mainnet router's eip712Domain() is the domain routerDomain builds", async () => {
    for (const d of rows()) {
      const answer = await rpc<string>(d.network, 'eth_call', [{ to: d.router, data: selector('eip712Domain()') }, 'latest']);
      const expected = routerDomain(d.chainId, d.router!);
      expect(decodeEip712Domain(answer)).toEqual({
        name: expected.name, version: expected.version, chainId: BigInt(d.chainId), verifyingContract: d.router!.toLowerCase(),
      });
    }
  });
});

async function expectRoutersOnChain(rows: readonly EvmDeployment[]): Promise<void> {
  for (const d of rows) expect(BigInt(await rpc<string>(d.network, 'eth_chainId', []))).toBe(BigInt(d.chainId));
  const lengths: number[] = [];
  for (const d of rows.filter((r) => r.router !== undefined)) {
    const code = await rpc<string>(d.network, 'eth_getCode', [d.router, 'latest']);
    expect(code.length).toBeGreaterThan(2);
    lengths.push((code.length - 2) / 2);
  }
  // One router build on every chain: immutables differ, the length does not.
  if (lengths.length > 0) expect(new Set(lengths).size).toBe(1);
}

async function expectTicketSigners(rows: readonly EvmDeployment[], signers: readonly string[]): Promise<void> {
  expect(CANCORE_ROUTER_ABI.some((e) => e.type === 'function' && e.name === 'ticketSigners')).toBe(true);
  if (rows.length > 0) expect(signers.length).toBeGreaterThan(0);
  for (const d of rows) {
    for (const signer of signers) {
      const data = `${selector('ticketSigners(address)')}${signer.slice(2).toLowerCase().padStart(64, '0')}`;
      const answer = await rpc<string>(d.network, 'eth_call', [{ to: d.router, data }, 'latest']);
      expect(BigInt(answer)).toBe(1n);
    }
  }
}
