import * as fs from 'fs';
import * as path from 'path';
import { builtinModules } from 'module';

/**
 * What a stranger's install resolves from our manifests, read as text. CI packs
 * every package with its siblings from this tree, so a sibling range that admits
 * an older published release, or a runtime dependency nothing ships, passes CI
 * and reaches only the consumer. BUG-1934.
 */
const PACKAGES = path.join(__dirname);
const ROOT = path.join(PACKAGES, '..');

type Manifest = {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

const manifests: Array<{ dir: string; manifest: Manifest }> = fs
  .readdirSync(PACKAGES)
  .filter((dir) => fs.existsSync(path.join(PACKAGES, dir, 'package.json')))
  .map((dir) => ({ dir, manifest: JSON.parse(fs.readFileSync(path.join(PACKAGES, dir, 'package.json'), 'utf8')) as Manifest }));
const versionOf = new Map(manifests.map(({ manifest }) => [manifest.name, manifest.version]));

/** A range's lower bound and its exclusive upper bound; no upper bound means the range is that one version. */
function boundsOf(range: string, sibling: string): { floor: string; ceiling?: string } {
  const spec = range.replace(/^workspace:/, '');
  const bare = ['^', '~', '*'].includes(spec) ? `${spec === '*' ? '>=' : spec}${versionOf.get(sibling)}` : spec;
  const match = /^(\^|~|>=|=)?\s*(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\s+<(\S+))?$/.exec(bare);
  if (!match) throw new Error(`${sibling}@${range}: write the range as ^x, ~x, x or >=x <y so its bounds can be read`);
  const [, operator, floor, below] = match;
  const [major, minor, patch] = floor.split(/[.-]/).map(Number);
  if (operator === '^') return { floor, ceiling: major > 0 ? `${major + 1}.0.0` : minor > 0 ? `0.${minor + 1}.0` : `0.0.${patch + 1}` };
  if (operator === '~') return { floor, ceiling: `${major}.${minor + 1}.0` };
  if (operator === '>=') return { floor, ceiling: below ?? `${Number.MAX_SAFE_INTEGER}.0.0` };
  return { floor };
}

function compareVersions(a: string, b: string): number {
  const parts = (version: string) => version.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    // A release (no prerelease part) sorts after its prereleases.
    if (left[i] === undefined || right[i] === undefined) return left[i] === undefined ? 1 : -1;
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** The oldest sibling release each package works with, and why. A new link needs a row. */
const MINIMUM: Record<string, Record<string, string>> = {
  // The V2 hash refuses a node reached twice (BUG-1617, 0.4.10) and every field scheme V2 does not cover (BUG-1903, 0.4.18).
  '@cancore/client': { '@cancore/wallet': '0.4.18' },
  '@cancore/trader': { '@cancore/wallet': '0.4.18', '@cancore/contracts': '0.2.0-rc.32' },
  // client 0.13.4 is the first to hash with the wallet's port (BUG-1617); trader and botd are unpublished, so their own tree.
  '@cancore/botd': { '@cancore/wallet': '0.4.18', '@cancore/client': '0.13.4', '@cancore/trader': '0.1.0-rc.5' },
  '@cancore/bot-mcp': { '@cancore/botd': '0.1.0-rc.0' },
};

const siblingRanges = manifests.flatMap(({ manifest }) =>
  Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })
    .filter(([name]) => versionOf.has(name))
    .map(([sibling, range]) => [manifest.name, sibling, range] as const));

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}

const SHIPPED_SOURCE = /\.tsx?$/;
const TEST_ONLY_SOURCE = /\.test\.tsx?$|fixtures?\.ts$/;
const RUNTIME_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;
// A dependency a published declaration names only as a type still has to be installed.
const ANY_IMPORT = /^\s*(?:import|export)\s+(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;

const packageOf = (specifier: string): string => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

function importsOf(dir: string, pattern: RegExp): Set<string> {
  const files = filesUnder(path.join(PACKAGES, dir, 'src')).filter((file) => SHIPPED_SOURCE.test(file) && !TEST_ONLY_SOURCE.test(file));
  // A daemon's bins build in the shared HTTP/1.1 installer (CAN-3344): its imports are that package's runtime imports.
  const tsupConfig = path.join(PACKAGES, dir, 'tsup.config.ts');
  if (fs.existsSync(tsupConfig) && fs.readFileSync(tsupConfig, 'utf8').includes('daemonBinConfig(')) {
    files.push(path.join(ROOT, 'scripts', 'http1-dispatcher.ts'));
  }
  return new Set(files.flatMap((file) =>
    [...fs.readFileSync(file, 'utf8').matchAll(pattern)].map((match) => packageOf(match[1] ?? match[2]))));
}

describe('BUG-1934 published manifests', () => {
  test.each(siblingRanges)('%s takes %s from its minimum up to the one in this tree (%s)', (dependent, sibling, range) => {
    const minimum = MINIMUM[dependent]?.[sibling];
    if (!minimum) throw new Error(`${dependent} -> ${sibling}: name the oldest release it works with in MINIMUM`);
    const { floor, ceiling } = boundsOf(range, sibling);
    const inTree = versionOf.get(sibling)!;
    expect(compareVersions(floor, minimum)).toBeGreaterThanOrEqual(0);
    expect(compareVersions(floor, inTree)).toBeLessThanOrEqual(0);
    expect(ceiling === undefined ? compareVersions(floor, inTree) === 0 : compareVersions(inTree, ceiling) < 0).toBe(true);
  });

  const published = manifests.filter(({ manifest }) => !manifest.private);
  test.each(published.map(({ dir, manifest }) => [manifest.name, dir]))('%s declares exactly what its shipped source imports at runtime', (name, dir) => {
    const { manifest } = manifests.find((entry) => entry.dir === dir)!;
    const imported = [...importsOf(dir, RUNTIME_IMPORT)].filter((pkg) => !pkg.startsWith('.') && !pkg.startsWith('node:') && !builtinModules.includes(pkg));
    const declared = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies };
    const named = importsOf(dir, ANY_IMPORT);
    expect(Object.keys(manifest.dependencies ?? {}).filter((dependency) => !named.has(dependency))).toEqual([]);
    expect(imported.filter((pkg) => pkg !== name && !(pkg in declared))).toEqual([]);
  });
});
