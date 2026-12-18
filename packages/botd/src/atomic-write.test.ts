import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rm, type FileHandle } from 'fs/promises';
import { ReplacedNotDurableError, writeFileAtomic } from './atomic-write';

jest.mock('fs/promises', () => {
  const actual = jest.requireActual<typeof import('fs/promises')>('fs/promises');
  return { ...actual, rm: jest.fn(actual.rm) };
});

describe('BUG-1945 writeFileAtomic', () => {
  let dir: string;
  beforeEach(async () => (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'botd-atomic-'))));
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it.each([
    ['hard link', fs.link],
    ['symlink', fs.symlink],
  ])('refuses a %s planted at the tmp path after the leftover is removed, and leaves its target untouched', async (_, plant) => {
    const file = path.join(dir, 'state.json');
    const target = path.join(dir, 'elsewhere');
    await fs.writeFile(target, 'untouched');
    jest.mocked(rm).mockImplementationOnce(async (p, options) => {
      await fs.rm(p, options);
      await plant(target, String(p));
    });
    await expect(writeFileAtomic(file, 'new')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(target, 'utf8')).toBe('untouched');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  describe('a failed fsync says whether the file was already replaced', () => {
    const eio = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    let file: string;
    let sync: jest.SpyInstance;
    beforeEach(async () => {
      file = path.join(dir, 'limits.json');
      await fs.writeFile(file, 'old');
      const probe = await fs.open(file, 'r');
      await probe.close();
      sync = jest.spyOn(Object.getPrototypeOf(probe) as FileHandle, 'sync');
    });
    afterEach(() => sync.mockRestore());

    it('before the rename: a plain error and the old contents stay', async () => {
      sync.mockRejectedValueOnce(eio());
      const failed = writeFileAtomic(file, 'new');
      await expect(failed).rejects.toMatchObject({ code: 'EIO' });
      await expect(failed).rejects.not.toBeInstanceOf(ReplacedNotDurableError);
      expect(await fs.readFile(file, 'utf8')).toBe('old');
    });

    it('after the rename: ReplacedNotDurableError and the new contents are what readers get', async () => {
      sync.mockResolvedValueOnce(undefined).mockRejectedValueOnce(eio());
      const failed = writeFileAtomic(file, 'new');
      await expect(failed).rejects.toBeInstanceOf(ReplacedNotDurableError);
      await expect(failed).rejects.toMatchObject({ cause: { code: 'EIO' } });
      expect(await fs.readFile(file, 'utf8')).toBe('new');
    });
  });
});
