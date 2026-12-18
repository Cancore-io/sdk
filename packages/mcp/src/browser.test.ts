import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { openBrowser } from './browser';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

const spawnMock = jest.mocked(spawn);
const LINK = 'https://app.cancore.app/wallet/authorize?code=ABCD&calc';

function fakeChild(started = true): EventEmitter & { unref: jest.Mock } {
  const child = Object.assign(new EventEmitter(), { unref: jest.fn() });
  if (started) process.nextTick(() => child.emit('spawn'));
  return child;
}

beforeEach(() => {
  spawnMock.mockReset();
  spawnMock.mockReturnValue(fakeChild() as never);
});

// BUG-1618: through cmd.exe, a `&` in the link ends the command and runs what follows it.
test.each([
  ['win32', 'rundll32', ['url.dll,FileProtocolHandler', LINK]],
  ['darwin', 'open', [LINK]],
  ['linux', 'xdg-open', [LINK]],
])('on %s the link goes to %s as one argument, never through a shell', async (platform, command, args) => {
  await expect(openBrowser(LINK, platform as NodeJS.Platform)).resolves.toBe(true);

  expect(spawnMock).toHaveBeenCalledTimes(1);
  expect(spawnMock).toHaveBeenCalledWith(command, args, expect.objectContaining({ shell: false }));
});

test('a launcher that cannot start answers false', async () => {
  spawnMock.mockImplementation(() => {
    throw new Error('ENOENT');
  });

  await expect(openBrowser(LINK, 'linux')).resolves.toBe(false);
});

// An EventEmitter throws on an 'error' nobody listens to: that would take the whole server down.
test('a launcher that fails after starting does not crash the server', async () => {
  const child = fakeChild();
  spawnMock.mockReturnValue(child as never);

  await openBrowser(LINK, 'linux');

  expect(() => child.emit('error', new Error('ENOENT'))).not.toThrow();
  expect(child.unref).toHaveBeenCalled();
});

// BUG-1947: a missing xdg-open on a headless box reports ENOENT as an event after spawn returns.
test('BUG-1947 a launcher that is not installed answers false, not opened', async () => {
  const child = fakeChild(false);
  spawnMock.mockReturnValue(child as never);
  process.nextTick(() => child.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })));

  await expect(openBrowser(LINK, 'linux')).resolves.toBe(false);
  expect(child.unref).not.toHaveBeenCalled();
});

test('BUG-1947 opened is reported only once the launcher has started', async () => {
  const child = fakeChild(false);
  spawnMock.mockReturnValue(child as never);
  let settled: boolean | undefined;
  const opened = openBrowser(LINK, 'linux').then((value) => (settled = value));

  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBeUndefined();

  child.emit('spawn');
  await expect(opened).resolves.toBe(true);
  expect(child.unref).toHaveBeenCalled();
});

// BUG-1931: the launchers run what a file: or OS protocol link names instead of showing a page.
test.each([
  'file:///C:/Windows/System32/calc.exe',
  'smb://evil.example/share/payload.exe',
  'ms-msdt:/id',
  'javascript:alert(1)',
  'localhost:3000/wallet/authorize',
  'not a url',
])('BUG-1931 %s never reaches the launcher', async (url) => {
  await expect(openBrowser(url, 'win32')).resolves.toBe(false);

  expect(spawnMock).not.toHaveBeenCalled();
});

test('BUG-1931 a plain http page still opens', async () => {
  await expect(openBrowser('http://localhost:3000/wallet/authorize', 'linux')).resolves.toBe(true);
});

// The parser drops control characters the launcher would still see.
test('BUG-1931 the launcher gets the link as parsed, not as sent', async () => {
  await expect(openBrowser('ht\ttp://localhost:3000/wallet', 'linux')).resolves.toBe(true);

  expect(spawnMock).toHaveBeenCalledWith('xdg-open', ['http://localhost:3000/wallet'], expect.objectContaining({ shell: false }));
});
