import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DEFAULTS, flag, loadConfig, withoutFlag } from './config';

const file = (body: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), 'botd-config-')), 'config.json');
  writeFileSync(path, JSON.stringify(body), { mode: 0o644 });
  return path;
};

describe('loadConfig', () => {
  it('fills defaults under the fields the file sets', () => {
    expect(loadConfig(file({ network: 'devnet', ordersPerHour: 3 }))).toEqual({ ...DEFAULTS, network: 'devnet', ordersPerHour: 3 });
  });

  it('refuses a misspelt key and a wrong type instead of ignoring them', () => {
    expect(() => loadConfig(file({ venuePartyID: 'x' }))).toThrow(/config:.*venuePartyID/);
    expect(() => loadConfig(file({ ordersPerHour: '5' }))).toThrow(/config: ordersPerHour/);
    expect(() => loadConfig(file({ ownerParty: 42 }))).toThrow(/config: ownerParty/);
  });

  it('reads extra instrument admins and network-fee recipients, and refuses empty or mistyped ones (CAN-2979)', () => {
    const pins = { instrumentAdmins: { Amulet: ['DSO::1220aa'] }, networkFeeRecipients: ['op::1220bb'] };
    expect(loadConfig(file(pins))).toEqual({ ...DEFAULTS, ...pins });
    expect(() => loadConfig(file({ instrumentAdmins: { Amulet: [] } }))).toThrow(/config: instrumentAdmins/);
    expect(() => loadConfig(file({ instrumentAdmins: { Amulet: 'DSO::1220aa' } }))).toThrow(/config: instrumentAdmins/);
    expect(() => loadConfig(file({ instrumentAdmins: { Amulet: [''] } }))).toThrow(/config: instrumentAdmins/);
    expect(() => loadConfig(file({ networkFeeRecipients: [] }))).toThrow(/config: networkFeeRecipients/);
    expect(() => loadConfig(file({ networkFeeRecipients: 'op::1220bb' }))).toThrow(/config: networkFeeRecipients/);
  });

  it('refuses a config writable by group or others, and a symlink', () => {
    const path = file({ network: 'devnet' });
    chmodSync(path, 0o664);
    expect(() => loadConfig(path)).toThrow(/writable by group or others/);
    chmodSync(path, 0o644);
    const link = `${path}.link`;
    symlinkSync(path, link);
    expect(() => loadConfig(link)).toThrow();
  });
});

describe('BUG-1952 flag', () => {
  it('reads --name value and --name=value, and an absent flag as undefined', () => {
    expect(flag(['init', '--import-key', '/k'], 'import-key')).toBe('/k');
    expect(flag(['init', '--import-key=/k'], 'import-key')).toBe('/k');
    expect(flag(['init', '--import'], 'import-key')).toBeUndefined();
  });

  it('refuses a flag given without a value instead of reading it as absent', () => {
    expect(() => flag(['init', '--import-key'], 'import-key')).toThrow('--import-key needs a value');
    expect(() => flag(['init', '--import-key='], 'import-key')).toThrow('--import-key needs a value');
    expect(() => flag(['init', '--import-key', '--config', '/c'], 'import-key')).toThrow('--import-key needs a value');
  });

  it('withoutFlag drops both spellings with their value', () => {
    expect(withoutFlag(['--config', '/c', 'status'], 'config')).toEqual(['status']);
    expect(withoutFlag(['--config=/c', 'status'], 'config')).toEqual(['status']);
  });
});
