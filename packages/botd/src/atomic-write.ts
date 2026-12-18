import { constants } from 'fs';
import { open, rename, rm } from 'fs/promises';
import { dirname } from 'path';

/** The new contents are in place and every reader sees them; only their survival of a power loss is unconfirmed. */
export class ReplacedNotDurableError extends Error {}

/**
 * Replaces `path` with `data` (mode 0600) through `${path}.tmp` and a rename, fsyncing the file
 * and then the directory: a power loss leaves the old or the new contents, never a torn or empty file.
 * Callers serialize writes to one path: they share the tmp name.
 */
export async function writeFileAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  // A fresh inode: a leftover tmp may be a symlink or a hard link into some other file.
  // O_EXCL refuses one planted again after the rm, a symlink included.
  await rm(tmp, { force: true });
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  try {
    const dir = await open(dirname(path), 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch (error) {
    throw new ReplacedNotDurableError(`${path}: replaced, but its directory fsync failed`, { cause: error });
  }
}
