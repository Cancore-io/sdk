import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Where an approved grant lives between runs — the same file, format and mode
 * the Go server uses, so the two runtimes share one approval.
 *
 * ponytail: 0600 on the file is the whole protection — no keyring, no
 * encryption at rest. Ceiling: anything running as this user can read it, the
 * same as the ~/.aws or ~/.kube files next to it. Upgrade path if that stops
 * being acceptable is the OS keyring; the grant is revocable and expires either
 * way.
 */
export interface Grant {
  token: string;
  scopes: string[];
  appName: string;
  /** Unix seconds. */
  obtainedAt: number;
  /**
   * Unix seconds; when the server stops accepting the grant. Absent in grants
   * written before CAN-2087 or by the Go server, which keeps working: the server
   * answers 401 then and the grant is dropped on the spot.
   */
  expiresAt?: number;
  /** The app-session id the wallet lists and revokes the grant by. */
  sessionId?: string;
}

/** Keyed by API base URL: a dev grant must never overwrite a mainnet one. */
type GrantFile = Record<string, Grant>;

/** `https://api/` and `https://api` are one stand: a second key would hide its grant (BUG-1947). */
export function withoutTrailingSlash(baseUrl: string): string {
  // A loop, not /\/+$/: that regex backtracks quadratically on a long run of slashes (CodeQL js/polynomial-redos).
  let end = baseUrl.length;
  while (end > 0 && baseUrl[end - 1] === '/') end--;
  return baseUrl.slice(0, end);
}

export function defaultGrantPath(): string {
  const home = homedir();
  if (!home) throw new Error('No home directory for the MCP grant file');
  return join(home, '.config', 'cancore-mcp', 'grants.json');
}

function readFile(path: string): GrantFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as GrantFile) : {};
  } catch {
    return {};
  }
}

/**
 * Every key the stand's grant may sit under, the canonical one first: before
 * BUG-1947 a library caller's `https://api/` was stored as written.
 */
function standKeys(file: GrantFile, baseUrl: string): string[] {
  const key = withoutTrailingSlash(baseUrl);
  const legacy = Object.keys(file).filter((k) => k !== key && withoutTrailingSlash(k) === key);
  return key in file ? [key, ...legacy] : legacy;
}

/** An expired grant is no grant: the server would refuse it on every call. */
function isLive(grant: Grant | undefined, nowSeconds: number): grant is Grant {
  return !!grant?.token && (grant.expiresAt === undefined || grant.expiresAt > nowSeconds);
}

/** The stand's live grants, canonical key first; more than one only when a pre-BUG-1947 key survives. */
export function loadGrants(path: string, baseUrl: string, nowSeconds = Math.floor(Date.now() / 1000)): Grant[] {
  const file = readFile(path);
  return standKeys(file, baseUrl)
    .map((key) => file[key])
    .filter((grant): grant is Grant => isLive(grant, nowSeconds));
}

export function loadGrant(path: string, baseUrl: string, nowSeconds = Math.floor(Date.now() / 1000)): Grant | undefined {
  return loadGrants(path, baseUrl, nowSeconds)[0];
}

function writeGrants(path: string, file: GrantFile): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(file, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Record the grant for one stand, leaving the other stands' grants alone. The
 * stand's old keys go with it: the caller revokes what they held (loadGrants).
 */
export function saveGrant(path: string, baseUrl: string, grant: Omit<Grant, 'obtainedAt'>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const file = readFile(path);
  for (const key of standKeys(file, baseUrl)) delete file[key];
  file[withoutTrailingSlash(baseUrl)] = { ...grant, obtainedAt: Math.floor(Date.now() / 1000) };
  writeGrants(path, file);
}

/**
 * Pass the token that was refused: a forced reconnect may have stored a newer
 * grant meanwhile, and dropping that one orphans a live token (BUG-1947).
 */
export function forgetGrant(path: string, baseUrl: string, refusedToken?: string): void {
  const file = readFile(path);
  const refused = standKeys(file, baseUrl).filter((key) => refusedToken === undefined || file[key]?.token === refusedToken);
  if (refused.length === 0) return;
  for (const key of refused) delete file[key];
  writeGrants(path, file);
}
