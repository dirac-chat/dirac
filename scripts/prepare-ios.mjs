#!/usr/bin/env node
// Prepares the generated Xcode project (src-tauri/gen/apple), which is not
// committed: `tauri ios init` writes it anew, and everything Dirac changes in
// it is changed here. `before-build.mjs` runs this before every iOS build.
//
// What Tauri itself puts in from committed files needs nothing here: the
// deployment target (tauri.ios.conf.json) and the Info.plist
// (src-tauri/Info.plist and Info.ios.plist).

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The app icon: one opaque picture, from which Xcode makes every size. */
export const iconSource = join(repoRoot, 'src-tauri/icons/ios/AppIcon.png');

const iconContents = {
  images: [{ filename: 'AppIcon.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }],
  info: { author: 'xcode', version: 1 },
};

/** Width, height and whether a PNG can hold transparency, from its header. */
export function pngInfo(bytes) {
  if (bytes.toString('latin1', 1, 4) !== 'PNG') throw new Error('not a PNG');
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    // Color types 4 and 6 have an alpha channel.
    alpha: [4, 6].includes(bytes[25]),
  };
}

/** Puts Dirac's icon in the place of Tauri's. */
function prepareIcon(genDir) {
  const { width, height, alpha } = pngInfo(readFileSync(iconSource));
  // The App Store refuses an icon with an alpha channel.
  if (width !== 1024 || height !== 1024 || alpha) {
    throw new Error(`${iconSource} must be 1024x1024 without an alpha channel`);
  }
  const set = join(genDir, 'Assets.xcassets/AppIcon.appiconset');
  mkdirSync(set, { recursive: true });
  for (const name of readdirSync(set)) {
    if (name.endsWith('.png') && name !== 'AppIcon.png') rmSync(join(set, name));
  }
  copyFileSync(iconSource, join(set, 'AppIcon.png'));
  writeFileSync(join(set, 'Contents.json'), `${JSON.stringify(iconContents, null, 2)}\n`);
}

/** The app's own bundle IDs: a copy signed under another has no push service. */
const PUSHED_TO = ['chat.dirac', 'chat.dirac.dev'];
const PUSH_KEY = /\n?[ \t]*<key>aps-environment<\/key>\s*<string>[^<]*<\/string>/;

/**
 * Lets the app have pushes, or not: Apple gives a token only to an app that
 * is signed with this entitlement, and signs none with it that its account
 * may not push to. Exporting for the App Store turns it into "production".
 */
export function pushEntitlement(plist, bundle) {
  const without = plist.replace(PUSH_KEY, '');
  if (!PUSHED_TO.includes(bundle)) return without;
  const open = without.replace(/<dict\s*\/>/, '<dict>\n</dict>');
  return open.replace(
    '<dict>',
    '<dict>\n\t<key>aps-environment</key>\n\t<string>development</string>'
  );
}

function prepareEntitlements(genDir, settings) {
  const [, name] = settings.match(/CODE_SIGN_ENTITLEMENTS = "?([^";\n]+)/) ?? [];
  const [, bundle] = settings.match(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)/) ?? [];
  if (!name || !bundle) throw new Error('the Xcode project names no entitlements or bundle ID');
  const file = join(genDir, name);
  const before = readFileSync(file, 'utf8');
  const after = pushEntitlement(before, bundle);
  if (after !== before) writeFileSync(file, after);
}

/**
 * Refuses a project that is not an iPad app as well, or has no icon. XcodeGen
 * leaves both out, and says nothing, when it does not find its own presets (as
 * when it is started through a symbolic link); the app then runs on an iPad as
 * an enlarged iPhone app. Returns the project's settings.
 */
function checkProject(genDir) {
  const project = readdirSync(genDir).find((name) => name.endsWith('.xcodeproj'));
  const settings = project && readFileSync(join(genDir, project, 'project.pbxproj'), 'utf8');
  if (!settings) throw new Error(`no Xcode project in ${genDir}: run tauri ios init again`);
  for (const setting of [
    'TARGETED_DEVICE_FAMILY = "1,2"',
    'ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon',
  ]) {
    if (!settings.includes(setting)) {
      throw new Error(`the Xcode project lacks ${setting}: XcodeGen did not find its presets`);
    }
  }
  return settings;
}

/** Prepares the project in `genDir`. Running it again changes nothing. */
export function prepareIos(genDir = join(repoRoot, 'src-tauri/gen/apple')) {
  if (!existsSync(join(genDir, 'project.yml'))) {
    throw new Error(`no generated Xcode project in ${genDir}: run tauri ios init first`);
  }
  const settings = checkProject(genDir);
  prepareIcon(genDir);
  prepareEntitlements(genDir, settings);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareIos(process.argv[2]);
}
