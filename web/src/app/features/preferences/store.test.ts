import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  },
});
const load = async () => ({
  ...(await import('../../state/settings')),
  ...(await import('./store')),
});

test('every setting reads back what was written, and changes nothing but itself', async () => {
  const { LENSES, getSettings } = await load();
  const written = {
    theme: ['system', 'light', 'dark'],
    messageLayout: ['compact', 'modern'],
    enterKey: ['newline', 'send'],
    imageFit: ['fill', 'whole'],
    imagesInARow: ['apart', 'lines', 'line'],
    mediaAutoLoad: ['never', 'unmetered', 'always'],
    showMembership: [false, true],
    showProfileChanges: [true, false],
    downloadAsk: [false, true],
    monochrome: [true, false],
  } as const;
  const keys = Object.keys(LENSES) as (keyof typeof LENSES)[];
  let settings = getSettings();
  Object.entries(written).forEach(([key, values]) => {
    values.forEach((value) => {
      const before = Object.fromEntries(keys.map((one) => [one, LENSES[one].get(settings)]));
      const lens = LENSES[key as 'theme'];
      settings = { ...settings, ...lens.set(value as 'dark', settings) };
      const after = Object.fromEntries(keys.map((one) => [one, LENSES[one].get(settings)]));
      assert.deepEqual(after, { ...before, [key]: value });
    });
  });
});

test('two themes chosen for the system count as the one theme they both are', async () => {
  const { chosenTheme } = await load();
  const system = { useSystemTheme: true, themeId: undefined };
  assert.equal(chosenTheme(system), 'system');
  assert.equal(chosenTheme({ ...system, lightThemeId: 'dark-theme' }), 'dark');
  assert.equal(chosenTheme({ ...system, darkThemeId: 'silver-theme' }), 'light');
  assert.equal(chosenTheme({ useSystemTheme: false }), 'light');
  assert.equal(chosenTheme({ useSystemTheme: false, themeId: 'butter-theme' }), 'dark');
});
