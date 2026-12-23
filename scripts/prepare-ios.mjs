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

/**
 * Refuses a project that is not an iPad app as well, or has no icon. XcodeGen
 * leaves both out, and says nothing, when it does not find its own presets (as
 * when it is started through a symbolic link); the app then runs on an iPad as
 * an enlarged iPhone app.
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
}

/** Prepares the project in `genDir`. Running it again changes nothing. */
export function prepareIos(genDir = join(repoRoot, 'src-tauri/gen/apple')) {
  if (!existsSync(join(genDir, 'project.yml'))) {
    throw new Error(`no generated Xcode project in ${genDir}: run tauri ios init first`);
  }
  checkProject(genDir);
  prepareIcon(genDir);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareIos(process.argv[2]);
}
