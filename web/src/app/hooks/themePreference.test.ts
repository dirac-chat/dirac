import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { definitionOf, type OldStore } from '../state/preferences/table';
import { resolveTheme, ThemeKind } from './themePreference';

const html = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8');
const bootstrap = html.match(/<script id="theme-bootstrap">([\s\S]*?)<\/script>/)?.[1];
assert.ok(bootstrap);

const firstPaintTheme = (settings: string | null, systemTheme: ThemeKind, around: object = {}) => {
  const classes = new Set<string>();
  runInNewContext(bootstrap, {
    document: { documentElement: { classList: classes } },
    localStorage: {
      getItem: (key: string) => {
        assert.equal(key, 'settings');
        return settings;
      },
    },
    window: { matchMedia: () => ({ matches: systemTheme === ThemeKind.Dark }), ...around },
  });
  assert.equal(classes.size, 1);
  return [...classes][0];
};

/** The theme the page shows with what is stored. */
const shownTheme = (settings: OldStore, systemTheme: ThemeKind) => {
  const read = <K extends 'theme' | 'themeWhenLight' | 'themeWhenDark'>(name: K) => {
    const definition = definitionOf(name);
    return definition.check(definition.fromOld(settings)) ?? definition.fallback();
  };
  return resolveTheme(
    { theme: read('theme'), whenLight: read('themeWhenLight'), whenDark: read('themeWhenDark') },
    systemTheme
  );
};

const { Light, Dark } = ThemeKind;
const cases: {
  name: string;
  settings: OldStore;
  system: ThemeKind;
  expected: ThemeKind;
}[] = [
  { name: 'defaults to the OS in light mode', settings: {}, system: Light, expected: Light },
  { name: 'defaults to the OS in dark mode', settings: {}, system: Dark, expected: Dark },
  {
    name: 'maps explicitly chosen Silver to Light',
    settings: { useSystemTheme: false, themeId: 'silver-theme' },
    system: Dark,
    expected: Light,
  },
  {
    name: 'maps explicitly chosen Butter to Dark',
    settings: { useSystemTheme: false, themeId: 'butter-theme' },
    system: Light,
    expected: Dark,
  },
  {
    name: 'maps the saved light preference and ignores the explicit choice when following the OS',
    settings: { useSystemTheme: true, themeId: 'dark-theme', lightThemeId: 'silver-theme' },
    system: Light,
    expected: Light,
  },
  {
    name: 'maps the saved dark preference and ignores the explicit choice when following the OS',
    settings: { useSystemTheme: true, themeId: 'light-theme', darkThemeId: 'butter-theme' },
    system: Dark,
    expected: Dark,
  },
  {
    name: 'accepts a known ID in either OS preference slot',
    settings: { useSystemTheme: true, lightThemeId: 'butter-theme', darkThemeId: 'silver-theme' },
    system: Light,
    expected: Dark,
  },
  {
    name: 'uses the matching OS theme when a saved preference is unknown',
    settings: { useSystemTheme: true, darkThemeId: 'unknown' },
    system: Dark,
    expected: Dark,
  },
  {
    name: 'defaults explicit mode to Light when its saved ID is unknown',
    settings: { useSystemTheme: false, themeId: 'unknown' },
    system: Dark,
    expected: Light,
  },
];

cases.forEach(({ name, settings, system, expected }) => {
  test(name, () => {
    assert.equal(shownTheme(settings, system), expected);
    assert.equal(firstPaintTheme(JSON.stringify(settings), system), `${expected}-theme`);
  });
});

test('first paint follows the OS when persisted settings are absent or malformed', () => {
  assert.equal(firstPaintTheme(null, Dark), 'dark-theme');
  assert.equal(firstPaintTheme('{', Light), 'light-theme');
});

test('at its start the app shows the theme it kept, whatever the webview still holds', () => {
  const start = (whenLight: ThemeKind, whenDark: ThemeKind) => ({
    __diracKeptTheme: { whenLight, whenDark },
    performance: { navigation: { type: 0 } },
  });
  const stale = JSON.stringify({ useSystemTheme: false, themeId: 'light-theme' });
  assert.equal(firstPaintTheme(stale, Light, start(Dark, Dark)), 'dark-theme');
  assert.equal(firstPaintTheme(null, Dark, start(Light, Light)), 'light-theme');
  assert.equal(firstPaintTheme(stale, Dark, start(Light, Dark)), 'dark-theme');
  // A reload shows what was chosen since.
  const reload = { ...start(Dark, Dark), performance: { navigation: { type: 1 } } };
  assert.equal(firstPaintTheme(stale, Light, reload), 'light-theme');
});

test('the deployed policies allow the first-paint script', () => {
  const hash = `'sha256-${createHash('sha256').update(bootstrap).digest('base64')}'`;
  const headers = readFileSync(new URL('../../../public/_headers', import.meta.url), 'utf8');
  // The one definition the deployment check and every host send.
  const definition = readFileSync(new URL('../../../page-policy.json', import.meta.url), 'utf8');
  const appPolicy = headers.split('\n').find((line) => line.includes("frame-ancestors 'none'"));
  assert.ok(appPolicy?.includes(hash), `public/_headers lacks ${hash}`);
  assert.ok(definition.includes(hash), `web/page-policy.json lacks ${hash}`);
});

test('first paint tells the desktop app the theme under each system theme', () => {
  const reported: { command: string; args: unknown }[] = [];
  const report = (settings: OldStore, system: ThemeKind) => {
    reported.length = 0;
    runInNewContext(bootstrap, {
      document: { documentElement: { classList: new Set<string>() } },
      localStorage: { getItem: () => JSON.stringify(settings) },
      window: {
        matchMedia: () => ({ matches: system === Dark }),
        __TAURI_INTERNALS__: {
          invoke: (command: string, args: unknown) => {
            reported.push({ command, args });
            return Promise.resolve();
          },
        },
      },
    });
    // Made in the script's own realm: compared as plain data.
    return JSON.parse(JSON.stringify(reported));
  };
  cases.forEach(({ name, settings, system }) => {
    assert.deepEqual(
      report(settings, system),
      [
        {
          command: 'set_appearance',
          args: {
            whenLight: shownTheme(settings, Light),
            whenDark: shownTheme(settings, Dark),
            dark: shownTheme(settings, system) === Dark,
          },
        },
      ],
      name
    );
  });
});
