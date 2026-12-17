import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builtAgo, desktopUpdateTile, updateTabWords } from './updateTabWords';

const now = Date.UTC(2026, 11, 10, 12, 0, 0);
const running = '2.0.0-alpha.4';

test('a new version is named, and what a click does is said', () => {
  const waiting = { version: '2.0.0', builtAt: now - 3 * 3_600_000 };
  assert.deepEqual(updateTabWords('available', waiting, running, false, now), {
    title: 'Update Ready',
    detail: 'Dirac 2.0.0 · Click to reload',
  });
  assert.equal(
    updateTabWords('urgent', waiting, running, false, now).detail,
    'Dirac 2.0.0 is out. Reload soon: parts of the version open here may stop loading.'
  );
  assert.equal(
    updateTabWords('reloading', waiting, running, false, now).detail,
    'Reloading into Dirac 2.0.0'
  );
});

test('a build of the same version says when it was made, never the version', () => {
  const waiting = { version: running, builtAt: now - 20 * 60_000 };
  assert.deepEqual(updateTabWords('available', waiting, running, false, now), {
    title: 'Update Ready',
    detail: 'Built 20 minutes ago · Click to reload',
  });
  (['available', 'urgent', 'reloading', 'waiting'] as const).forEach((state) => {
    const { title, detail } = updateTabWords(state, waiting, running, false, now);
    assert.doesNotMatch(`${title} ${detail}`, /alpha|\d+\.\d+\.\d+/);
  });
  assert.equal(
    updateTabWords('urgent', waiting, running, false, now).detail,
    'Dirac was updated 20 minutes ago. Reload soon: parts of the version open here may stop loading.'
  );
  assert.equal(
    updateTabWords('reloading', waiting, running, false, now).detail,
    'Reloading into the update'
  );
});

test('without a known build the words stay true', () => {
  const unknown = { version: null, builtAt: null };
  assert.equal(
    updateTabWords('available', unknown, running, false, now).detail,
    'Dirac was updated · Click to reload'
  );
  assert.match(updateTabWords('urgent', unknown, running, true, now).detail, /failed to load/);
  assert.equal(
    updateTabWords('urgent', unknown, running, 'backend', now).detail,
    'Dirac was updated. Reload this tab to go on.'
  );
  assert.match(updateTabWords('waiting', unknown, running, false, now).detail, /being sent/);
});

test('a build age reads in whole units, and a clock behind the build reads as just now', () => {
  assert.equal(builtAgo(now - 30_000, now), 'just now');
  assert.equal(builtAgo(now + 120_000, now), 'just now');
  assert.equal(builtAgo(now - 60_000, now), '1 minute ago');
  assert.equal(builtAgo(now - 59 * 60_000, now), '59 minutes ago');
  assert.equal(builtAgo(now - 3_600_000, now), '1 hour ago');
  assert.equal(builtAgo(now - 49 * 3_600_000, now), '2 days ago');
});

test("the desktop app's update shows while its updater knows of one not installed", () => {
  const chosen: string[] = [];
  // A fake updater: what it reports, and what a click asks of it.
  const choose = () => {
    chosen.push('choose');
  };
  assert.equal(desktopUpdateTile(undefined, choose), null);
  assert.equal(
    desktopUpdateTile({ label: 'Check for Updates…', enabled: true, version: null }, choose),
    null
  );
  // An older shell that names no version shows nothing.
  assert.equal(desktopUpdateTile({ label: 'Install Update 2.1.0…', enabled: true }, choose), null);

  const found = desktopUpdateTile(
    { label: 'Install Update 2.1.0…', enabled: true, version: '2.1.0', downloading: false },
    choose
  );
  assert.deepEqual(
    { ...found, onClick: undefined },
    {
      state: 'available',
      title: 'Update Ready',
      detail: 'Dirac 2.1.0 · Click to install',
      busy: false,
      urgent: false,
      onClick: undefined,
    }
  );
  found?.onClick?.();
  assert.deepEqual(chosen, ['choose']);

  const downloading = desktopUpdateTile(
    { label: 'Downloading Update…', enabled: false, version: '2.1.0', downloading: true },
    choose
  );
  assert.equal(downloading?.state, 'downloading');
  assert.equal(downloading?.busy, true);
  assert.equal(downloading?.detail, 'Downloading Dirac 2.1.0');
  assert.equal(downloading?.onClick, undefined);

  // Installed for the next start: the tile stays, and a click restarts.
  const installed = desktopUpdateTile(
    {
      label: 'Restart to Update',
      enabled: true,
      version: '2.1.0',
      downloading: false,
      restart: true,
    },
    choose
  );
  assert.equal(installed?.state, 'restart');
  assert.equal(installed?.title, 'Restart to Update');
  assert.equal(installed?.detail, 'Dirac 2.1.0 is installed · Click to restart');
  assert.equal(installed?.busy, false);
  installed?.onClick?.();
  assert.deepEqual(chosen, ['choose', 'choose']);
});
