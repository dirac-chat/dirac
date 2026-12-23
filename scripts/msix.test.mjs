import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IDENTITY, PROGRAMS, RELAY, STORE_ACTIVATOR, identity, manifest, pack, packageVersion, writeLayout } from './msix.mjs';
import { WINDOWS_FILES } from './os-signing.mjs';

const env = {
  STORE_IDENTITY_NAME: '12345Example.App',
  STORE_PUBLISHER: 'CN=00000000-0000-0000-0000-000000000000',
  STORE_PUBLISHER_DISPLAY_NAME: 'Example & Sons',
  STORE_APP_NAME: 'Example',
};

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-msix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a Store identity is complete', () => {
  assert.throws(() => identity({}), /STORE_IDENTITY_NAME, STORE_PUBLISHER, STORE_PUBLISHER_DISPLAY_NAME, STORE_APP_NAME not set/);
  assert.equal(identity(env).name, '12345Example.App');
  for (const name of Object.values(IDENTITY)) assert.throws(() => identity({ ...env, [name]: ' ' }), new RegExp(`${name} not set`));
  assert.throws(() => identity({ ...env, STORE_PUBLISHER: 'Example' }), /CN=/);
  assert.throws(() => identity({ ...env, STORE_IDENTITY_NAME: 'a b c' }), /not a package name/);
});

test('every version gets a higher package version than the one before, with a last number of 0', () => {
  const versions = ['2.0.0-alpha.6', '2.0.0-alpha.10', '2.0.0-beta.1', '2.0.0-rc.1', '2.0.0', '2.0.1-alpha.1', '2.0.1', '2.1.0-rc.2', '2.1.0', '3.0.0'];
  const packages = versions.map(packageVersion);
  assert.deepEqual(packages.slice(0, 5), ['2.0.6.0', '2.0.10.0', '2.0.301.0', '2.0.601.0', '2.0.999.0']);
  const value = (text) => text.split('.').reduce((sum, part) => sum * 65536 + Number(part), 0);
  for (let i = 1; i < packages.length; i += 1) assert.ok(value(packages[i]) > value(packages[i - 1]), packages[i]);
  for (const text of packages) assert.match(text, /^[1-9]\d*\.\d+\.\d+\.0$/);
  assert.equal(packageVersion('2.0.64'), '2.0.64999.0');
  for (const text of ['2.0.65', '0.9.0', '2.0.0-alpha.300', '2.0.0-rc.399', 'x']) assert.throws(() => packageVersion(text), undefined, text);
});

test('the package holds what the installer installs, without its updater and uninstaller, and the relay beside it', () => {
  assert.deepEqual([...PROGRAMS, 'dirac-update.exe', 'uninstall.exe'], WINDOWS_FILES);
  assert.ok(!WINDOWS_FILES.includes(RELAY));
});

test('the layout has the programs, the icons the manifest names and the identity', (t) => {
  const dir = scratch(t);
  const [programs, relay, layout] = [join(dir, 'programs'), join(dir, 'built.exe'), join(dir, 'layout')];
  mkdirSync(programs);
  const write = () => writeLayout(programs, relay, layout, identity(env), '2.0.0', 'A chat client');
  writeFileSync(join(programs, PROGRAMS[0]), 'app');
  assert.throws(write, /dirac-thumbnails\.exe/);
  writeFileSync(join(programs, PROGRAMS[1]), 'worker');
  assert.throws(write, /built\.exe/);
  writeFileSync(relay, 'relay');
  for (const file of ['dirac-update.exe', 'uninstall.exe']) writeFileSync(join(programs, file), 'not of the package');
  write();
  assert.deepEqual(readdirSync(layout).sort(), ['AppxManifest.xml', 'Assets', ...PROGRAMS, RELAY].sort());
  const text = readFileSync(join(layout, 'AppxManifest.xml'), 'utf8');
  assert.equal(text, manifest(identity(env), '2.0.0', 'A chat client'));
  assert.ok(text.includes('<Identity Name="12345Example.App" Publisher="CN=00000000-0000-0000-0000-000000000000" Version="2.0.999.0"'));
  assert.ok(text.includes('<PublisherDisplayName>Example &#38; Sons</PublisherDisplayName>'));
  const icons = [...text.matchAll(/Assets\\([\w.]+)\.png/g)].map((match) => match[1]);
  assert.equal(icons.length, 3);
  for (const icon of icons) {
    assert.ok(['', '.scale-100'].some((scale) => existsSync(join(layout, 'Assets', `${icon}${scale}.png`))), icon);
  }
});

test('a click on a notification reaches the app through the class the manifest names', () => {
  const text = manifest(identity(env), '2.0.0', 'A chat client');
  assert.ok(text.includes(`<desktop:ToastNotificationActivation ToastActivatorCLSID="${STORE_ACTIVATOR}" />`));
  assert.ok(text.includes(`<com:ExeServer Executable="Dirac.exe" DisplayName="Example">`));
  assert.ok(text.includes(`<com:Class Id="${STORE_ACTIVATOR}" />`));
  // src-tauri/src/windows_notifications.rs: the class of `chat.dirac.store`.
  assert.equal(STORE_ACTIVATOR, '30C817B7-2FA9-8EDD-868C-9B3638597694');
});

test('packing indexes the icons first and never signs', (t) => {
  const dir = scratch(t);
  const calls = [];
  pack(join(dir, 'layout'), join(dir, 'app.msix'), { WINDOWS_SDK_TOOLS: dir }, (tool, args) => calls.push([tool.slice(dir.length + 1), args[0]]));
  assert.deepEqual(calls, [['makepri.exe', 'createconfig'], ['makepri.exe', 'new'], ['makeappx.exe', 'pack']]);
});
