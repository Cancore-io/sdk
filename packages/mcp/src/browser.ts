import { spawn } from 'node:child_process';

/**
 * Only a web page may reach the launcher (BUG-1931): `open`, `xdg-open` and
 * rundll32 hand `file:`, `smb:` and OS protocol handlers to the system, which
 * runs a program instead of showing a page.
 */
export function isWebPage(url: URL): boolean {
  return url.protocol === 'https:' || url.protocol === 'http:';
}

/**
 * Never through a shell (BUG-1618): `start` is a cmd.exe builtin, and cmd.exe
 * runs whatever follows a `&`, `|` or `^` in the link. rundll32 is a plain
 * executable that hands the link to the default browser as one argument.
 */
function launcher(platform: NodeJS.Platform): [string, ...string[]] {
  if (platform === 'darwin') return ['open'];
  if (platform === 'win32') return ['rundll32', 'url.dll,FileProtocolHandler'];
  return ['xdg-open'];
}

/**
 * Open the owner's browser at the consent page. Best effort by design: this
 * server also runs headless and over SSH, where there is no browser to ask —
 * the tool prints the URL either way, so a failure here costs a click.
 */
export function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const page = URL.parse(url);
  if (!page || !isWebPage(page)) return Promise.resolve(false);
  const [command, ...args] = launcher(platform);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [...args, page.href], { stdio: 'ignore', detached: true, shell: false });
      // A missing or non-executable launcher (ENOENT/EACCES) arrives as a later 'error' event, not a throw (BUG-1947).
      child.on('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
