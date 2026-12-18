import * as fs from 'fs';
import * as path from 'path';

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

function floorOf(range: string, sibling: string): string {
  const spec = range.replace(/^workspace:/, '');
  if (['^', '~', '*'].includes(spec)) return versionOf.get(sibling)!;
  const floor = /^(?:\^|~|>=)\s*(\d[^\s]*)/.exec(spec)?.[1];
  if (!floor) throw new Error(`${sibling}@${range}: no lower bound to read`);
  return floor;
}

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

const packageOf = (specifier: string): string => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

function runtimeImports(dir: string): Set<string> {
  const files = filesUnder(path.join(PACKAGES, dir, 'src')).filter((file) => SHIPPED_SOURCE.test(file) && !TEST_ONLY_SOURCE.test(file));
  // A daemon's bins build in the shared HTTP/1.1 installer (CAN-3344): its imports are that package's runtime imports.
  const tsupConfig = path.join(PACKAGES, dir, 'tsup.config.ts');
  if (fs.existsSync(tsupConfig) && fs.readFileSync(tsupConfig, 'utf8').includes('daemonBinConfig(')) {
    files.push(path.join(ROOT, 'scripts', 'http1-dispatcher.ts'));
  }
  return new Set(files.flatMap((file) =>
    [...fs.readFileSync(file, 'utf8').matchAll(RUNTIME_IMPORT)].map((match) => packageOf(match[1] ?? match[2]))));
}

describe('BUG-1934 published manifests', () => {
  test.each(siblingRanges)('%s admits no %s older than the one in this tree (%s)', (_, sibling, range) => {
    expect(floorOf(range, sibling)).toBe(versionOf.get(sibling));
  });

  const published = manifests.filter(({ manifest }) => !manifest.private && manifest.dependencies);
  test.each(published.map(({ dir, manifest }) => [manifest.name, dir]))('every runtime dependency of %s is imported by its shipped source', (_, dir) => {
    const { manifest } = manifests.find((entry) => entry.dir === dir)!;
    const imported = runtimeImports(dir);
    expect(Object.keys(manifest.dependencies!).filter((dependency) => !imported.has(dependency))).toEqual([]);
  });
});
