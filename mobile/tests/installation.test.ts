import { describe, expect, it, vi } from 'vitest';
import { ecouterInstallation, modeActuel, modeInstallation, proposerInstallation } from '../src/lib/installation';

const ANDROID = 'Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile';
const base = { autonome: false, installee: false, invite: false, userAgent: ANDROID, pointsTactiles: 5 };

describe('modeInstallation', () => {
  it('masque une fois installee ou ouverte en application', () => {
    expect(modeInstallation({ ...base, autonome: true, invite: true })).toBe('masque');
    expect(modeInstallation({ ...base, installee: true })).toBe('masque');
  });
  it('invite, iPhone / iPad, autres navigateurs', () => {
    expect(modeInstallation({ ...base, invite: true })).toBe('invite');
    expect(modeInstallation({ ...base, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' })).toBe('ios');
    expect(modeInstallation({ ...base, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' })).toBe('ios');
    expect(modeInstallation({ ...base, userAgent: 'Mozilla/5.0 (Macintosh)', pointsTactiles: 0 })).toBe('autre');
    expect(modeInstallation(base)).toBe('autre');
  });
});

describe('evenements du navigateur', () => {
  it('beforeinstallprompt retenu, prompt une seule fois, appinstalled masque le bouton', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('navigator', { userAgent: ANDROID, maxTouchPoints: 5 });
    const cible = new EventTarget();
    ecouterInstallation(cible);
    const prompt = vi.fn(async () => ({ outcome: 'dismissed' }));
    const e = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt });
    cible.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(modeActuel()).toBe('invite');
    await proposerInstallation();
    await proposerInstallation();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(modeActuel()).toBe('autre');
    cible.dispatchEvent(new Event('appinstalled'));
    expect(modeActuel()).toBe('masque');
    vi.unstubAllGlobals();
  });
});
