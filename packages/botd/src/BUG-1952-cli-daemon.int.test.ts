import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect } from './ipc/client';

/**
 * The built `cancore-bot` and `cancore-botd` as real processes: argv, exit codes, stderr and the unix sockets the
 * daemon binds, as an operator meets them. Needs `npm run build` (CI's check job builds before `npm run test:int`).
 */
const CLI = resolve(__dirname, '../dist/cli.js');
const DAEMON = resolve(__dirname, '../dist/daemon.js');

let dir: string;
beforeAll(() => {
  for (const bin of [CLI, DAEMON]) if (!existsSync(bin)) throw new Error(`${bin} is missing: run npm run build first`);
});
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'b1952-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const configFile = (body: Record<string, unknown> = {}) => {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ stateDir: dir, agentSocket: join(dir, 'bot.sock'), ownerSocket: join(dir, 'owner.sock'), ...body }), { mode: 0o600 });
  return path;
};

function run(bin: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [bin, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

function listening(child: ChildProcess): Promise<void> {
  return new Promise((ready, fail) => {
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.includes('listening on')) ready();
    });
    child.once('exit', (code) => fail(new Error(`cancore-botd exited ${code}: ${stderr}`)));
  });
}

describe('BUG-1952 cancore-bot and cancore-botd as processes', () => {
  it('init --import-key without a file exits 1 with the flag error and writes no keystore', async () => {
    const { code, stdout, stderr } = await run(CLI, ['init', '--import-key', '--config', configFile()]);
    expect({ code, stdout, stderr }).toEqual({ code: 1, stdout: '', stderr: 'cancore-bot: --import-key needs a value\n' });
    expect(existsSync(join(dir, 'keystore.json'))).toBe(false);
  });

  it('a config that does not load exits 1 with one line, not an unhandled rejection', async () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{', { mode: 0o600 });
    const { code, stderr } = await run(CLI, ['status', `--config=${bad}`]);
    expect(code).toBe(1);
    expect(stderr).toMatch(/^cancore-bot: [^\n]*\n$/);
  });

  it('audit verify reads --config=<path>', async () => {
    const { code, stdout } = await run(CLI, [`--config=${configFile()}`, 'audit', 'verify']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, entries: 0 });
  });

  it('cancore-botd --dev binds the agent socket 0600 and still serves it', async () => {
    const config = configFile();
    const daemon = spawn(process.execPath, [DAEMON, `--config=${config}`, '--dev'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = new Promise((r) => daemon.once('exit', r));
    try {
      await listening(daemon);
      expect(statSync(join(dir, 'bot.sock')).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'owner.sock')).mode & 0o777).toBe(0o600);
      const agent = await connect(join(dir, 'bot.sock'));
      await expect(agent.call('status', {})).resolves.toMatchObject({ locked: true });
      agent.close();
    } finally {
      daemon.kill('SIGTERM');
      await exited;
    }
  });
});
