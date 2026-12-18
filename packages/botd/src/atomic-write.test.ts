import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rm } from 'fs/promises';
import { writeFileAtomic } from './atomic-write';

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
});
