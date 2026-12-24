import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { iconSource, pngInfo, prepareIos } from './prepare-ios.mjs';

const root = new URL('..', import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), 'utf8');

/** A generated project as far as the script reads it, with these settings. */
const project = (t, settings) => {
  const genDir = mkdtempSync(join(tmpdir(), 'gen-apple-'));
  t.after(() => rmSync(genDir, { recursive: true, force: true }));
  mkdirSync(join(genDir, 'dirac.xcodeproj'));
  writeFileSync(join(genDir, 'project.yml'), 'name: dirac\n');
  writeFileSync(join(genDir, 'dirac.xcodeproj/project.pbxproj'), settings.join(';\n'));
  return genDir;
};
const FAMILY = 'TARGETED_DEVICE_FAMILY = "1,2"';
const ICON = 'ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon';

test("the Xcode project gets Dirac's icon in the place of Tauri's, once and for all", (t) => {
  const genDir = project(t, [FAMILY, ICON]);
  const set = join(genDir, 'Assets.xcassets/AppIcon.appiconset');
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, 'AppIcon-20x20@1x.png'), "Tauri's");
  writeFileSync(join(set, 'Contents.json'), '{"images":[]}');
  prepareIos(genDir);
  const look = () => readdirSync(set).map((name) => [name, readFileSync(join(set, name), 'latin1')]);
  const once = look();
  assert.deepEqual(once.map(([name]) => name).sort(), ['AppIcon.png', 'Contents.json']);
  assert.equal(JSON.parse(readFileSync(join(set, 'Contents.json'), 'utf8')).images[0].filename, 'AppIcon.png');
  prepareIos(genDir);
  assert.deepEqual(look(), once);
});

test('a project that would run on an iPad as an iPhone app, or has no icon, is refused', (t) => {
  assert.throws(() => prepareIos(project(t, ['TARGETED_DEVICE_FAMILY = 1', ICON])), /DEVICE_FAMILY/);
  assert.throws(() => prepareIos(project(t, [FAMILY])), /APPICON/);
});

test('without a generated Xcode project it says how to make one', () => {
  assert.throws(() => prepareIos(join(tmpdir(), 'gen-apple-missing')), /tauri ios init/);
});

test('the icon is one the App Store takes: 1024 pixels, no alpha channel', () => {
  assert.deepEqual(pngInfo(readFileSync(iconSource)), { width: 1024, height: 1024, alpha: false });
});

test('the iOS app has scenes, no updater, and only its own capability', () => {
  // Without them an app built with the iOS 27 SDK does not launch.
  assert.match(read('src-tauri/Info.ios.plist'), /<key>UIApplicationSceneManifest<\/key>/);
  const config = JSON.parse(read('src-tauri/tauri.ios.conf.json'));
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  const on = (platform) =>
    readdirSync(join(root, 'src-tauri/capabilities')).filter((name) =>
      JSON.parse(read(join('src-tauri/capabilities', name))).platforms.includes(platform)
    );
  assert.deepEqual(on('iOS'), ['ios-window.json']);
  assert.deepEqual(on('android'), ['mobile-window.json']);
  for (const platform of ['linux', 'macOS', 'windows']) {
    assert.deepEqual(on(platform), ['main-window.json', 'questions-window.json']);
  }
});
