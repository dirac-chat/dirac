import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  iconSource,
  LIVEKIT,
  pngInfo,
  prepareIos,
  pushEntitlement,
  withOwnCalls,
} from './prepare-ios.mjs';

const root = new URL('..', import.meta.url).pathname;
const read = (path) => readFileSync(join(root, path), 'utf8');

const ENTITLEMENTS = 'dirac_iOS/dirac_iOS.entitlements';
const NONE = '<plist version="1.0">\n<dict/>\n</plist>\n';

/** A generated project as far as the script reads it, with these settings. */
const project = (t, settings) => {
  const genDir = mkdtempSync(join(tmpdir(), 'gen-apple-'));
  t.after(() => rmSync(genDir, { recursive: true, force: true }));
  mkdirSync(join(genDir, 'dirac.xcodeproj'));
  writeFileSync(join(genDir, 'project.yml'), 'name: dirac\n');
  mkdirSync(join(genDir, 'dirac_iOS'));
  writeFileSync(join(genDir, ENTITLEMENTS), NONE);
  const own = [`CODE_SIGN_ENTITLEMENTS = ${ENTITLEMENTS}`, 'PRODUCT_BUNDLE_IDENTIFIER = chat.dirac.dev'];
  writeFileSync(join(genDir, 'dirac.xcodeproj/project.pbxproj'), [...own, ...settings].join(';\n'));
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
  const entitlements = () => readFileSync(join(genDir, ENTITLEMENTS), 'utf8');
  const allowed = entitlements();
  assert.match(allowed, /aps-environment/);
  prepareIos(genDir);
  assert.deepEqual(look(), once);
  assert.equal(entitlements(), allowed);
});

test("only the app under Dirac's own bundle IDs asks Apple for pushes", () => {
  const allowed = pushEntitlement(NONE, 'chat.dirac');
  assert.equal(
    allowed,
    '<plist version="1.0">\n<dict>\n\t<key>aps-environment</key>\n\t<string>development</string>\n</dict>\n</plist>\n'
  );
  assert.equal(pushEntitlement(allowed, 'chat.dirac.dev'), allowed);
  // A free account signs no app with it.
  assert.equal(pushEntitlement(NONE, 'org.example.dirac'), NONE);
  assert.doesNotMatch(pushEntitlement(allowed, 'org.example.dirac'), /aps-environment/);
  const others = NONE.replace('<dict/>', '<dict>\n\t<key>other</key>\n\t<true/>\n</dict>');
  assert.match(pushEntitlement(others, 'chat.dirac'), /aps-environment[^]*<key>other<\/key>\n\t<true\/>/);
  assert.equal(pushEntitlement(pushEntitlement(others, 'chat.dirac'), 'org.example.dirac'), others);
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

/** The parts of Tauri's description of the project that the script looks for. */
const DESCRIPTION = `name: dirac
targets:
  dirac_iOS:
    sources:
      - path: Sources
      - path: Assets.xcassets
    settings:
      base:
        ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES: true
    dependencies:
      - framework: libapp.a
        embed: false
      - sdk: UIKit.framework
`;

test("an app with Dirac's own calls gets LiveKit at one commit, and its Swift part", () => {
  const described = withOwnCalls(DESCRIPTION);
  assert.match(described, /embed: false\n      - package: LiveKit\n/);
  assert.match(described, /- path: \.\.\/\.\.\/plugins\/tauri-plugin-own-calls\/ios\/Sources\n/);
  assert.match(described, /SWIFT_OBJC_BRIDGING_HEADER: .*OwnCalls\.h\n/);
  assert.match(described, /\npackages:\n  LiveKit:\n    url: \S+\n    revision: [0-9a-f]{40}\n$/);
  assert.equal(withOwnCalls(described), described);
  assert.throws(() => withOwnCalls('name: dirac\n'), /no place/);
});

test('a project has the calls the build is to have, or is refused', (t) => {
  const plain = project(t, [FAMILY, ICON]);
  assert.throws(() => prepareIos(plain, { calls: 'own' }), /lacks Dirac's own calls/);
  const own = project(t, [FAMILY, ICON]);
  writeFileSync(join(own, 'project.yml'), DESCRIPTION);
  const file = join(own, 'dirac.xcodeproj/project.pbxproj');
  let made = 0;
  const makeAnew = () => {
    made += 1;
    writeFileSync(file, `${readFileSync(file, 'utf8')};\nrepositoryURL = "${LIVEKIT.url}"`);
  };
  prepareIos(own, { calls: 'own', makeAnew });
  prepareIos(own, { calls: 'own', makeAnew });
  prepareIos(own, { calls: 'own' });
  assert.equal(made, 1);
  assert.throws(() => prepareIos(own, { calls: 'element' }), /has Dirac's own calls/);
});
