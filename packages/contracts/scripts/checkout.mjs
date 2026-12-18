import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

// CONTRACTS_RELEASE names the evm-contracts commit the data came from, read from
// the checkout itself and nowhere else: a directory that is not the root of a git
// checkout, or one with uncommitted changes, is refused before anything is read,
// so the release can never be stamped with a commit its data did not come from.
/** The HEAD commit of `src`, a clean git checkout root; throws for anything else. */
export function cleanCheckoutCommit(src) {
  const git = (...args) => {
    try {
      return execFileSync('git', ['-C', src, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch {
      return null;
    }
  };
  const top = git('rev-parse', '--show-toplevel');
  if (top === null || realpathSync(top) !== realpathSync(src)) {
    throw new Error(`${src} is not the root of a git checkout of evm-contracts; sync from a checkout`);
  }
  const dirty = git('status', '--porcelain');
  if (dirty === null || dirty !== '') throw new Error(`${src} has uncommitted changes; sync from a clean checkout`);
  const commit = git('rev-parse', 'HEAD');
  if (!commit) throw new Error(`${src} has no commit yet; sync from a checkout with one`);
  return commit;
}
