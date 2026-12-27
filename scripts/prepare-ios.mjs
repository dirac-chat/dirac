#!/usr/bin/env node
// Prepares the generated Xcode project (src-tauri/gen/apple), which is not
// committed: `tauri ios init` writes it anew, and everything Dirac changes in
// it is changed here. `before-build.mjs` runs this before every iOS build.
//
// An app with Dirac's own calls (DIRAC_CALLS=own, `calls-build.mjs`) also gets
// LiveKit's Swift package, with Dirac's change to it (`livekit.patch` there),
// and the Swift part of tauri-plugin-own-calls. Those go into the project's description, which XcodeGen has to make a project of:
// run this script once, with that variable, right after `tauri ios init`.
//
// What Tauri itself puts in from committed files needs nothing here: the
// deployment target (tauri.ios.conf.json) and the Info.plist
// (src-tauri/Info.plist and Info.ios.plist).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callsOf } from './calls-build.mjs';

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

/**
 * LiveKit's Swift package, by its commit: a tag can be moved. What it needs in
 * turn is held by `ownCallsResolved`, and the two frameworks that come as
 * binaries by the checksums in their packages.
 */
export const LIVEKIT = {
  url: 'https://github.com/livekit/client-sdk-swift.git',
  // 2.21.0
  revision: 'd7fa66c27009e15b04ccec7807fbd928a2e473ff',
};
/** How a project that has it says so. */
export const HAS_LIVEKIT = 'productName = LiveKit;';
const ownCalls = 'src-tauri/plugins/tauri-plugin-own-calls/ios';
const ownCallsResolved = join(repoRoot, ownCalls, 'Package.resolved');
const livekitPatch = join(repoRoot, ownCalls, 'livekit.patch');
/** The place in the generated description after which the app's parts go. */
const APP_PARTS = /^( +)- framework: libapp\.a\n +embed: false\n/m;
/** The app's sources, and the settings of the app alone. */
const APP_SOURCES = /^( {4})sources:\n( +)- path: Sources\n( +- path: Assets\.xcassets\n)/m;
const APP_SETTINGS = /^( +)ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES: true\n/m;

/** `project`, the generated description of the Xcode project (project.yml), with Dirac's own calls. */
export function withOwnCalls(project) {
  if (/^packages:$/m.test(project)) return project;
  for (const place of [APP_PARTS, APP_SOURCES, APP_SETTINGS]) {
    if (!place.test(project)) {
      throw new Error("project.yml is not as Tauri wrote it so far: Dirac's calls have no place in it");
    }
  }
  const app = project
    .replace(APP_PARTS, (parts, indent) => `${parts}${indent}- package: LiveKit\n`)
    .replace(
      APP_SOURCES,
      (_, key, item, assets) =>
        `${key}sources:\n${item}- path: Sources\n${item}- path: ../../plugins/tauri-plugin-own-calls/ios/Sources\n${item}  name: OwnCalls\n${assets}`
    )
    .replace(
      APP_SETTINGS,
      (settings, indent) =>
        `${settings}${indent}SWIFT_VERSION: "5.0"\n${indent}SWIFT_OBJC_BRIDGING_HEADER: ../../plugins/tauri-plugin-own-calls/ios/Sources/OwnCalls.h\n${indent}LD_RUNPATH_SEARCH_PATHS: $(inherited) @executable_path/Frameworks\n`
    );
  return `${app.trimEnd()}
packages:
  LiveKit:
    path: LiveKit
`;
}

/**
 * Puts LiveKit's package beside the project, with Dirac's change: nothing this
 * device sends goes out before it is encrypted, whatever a media server says.
 * What is there already stays while it is the same.
 */
export function prepareLiveKit(genDir, { url, revision } = LIVEKIT, patch = livekitPatch) {
  const to = join(genDir, 'LiveKit');
  const stamp = join(to, '.dirac');
  const is = `${revision} ${createHash('sha256').update(readFileSync(patch)).digest('hex')}\n`;
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === is) return;
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  const git = (...args) => {
    const done = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {
      cwd: to,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (done.status !== 0) throw new Error(`LiveKit's package could not be prepared: git ${args[0]} failed`);
  };
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', url, revision);
  git('checkout', '--quiet', '--detach', revision);
  git('apply', patch);
  rmSync(join(to, '.git'), { recursive: true });
  writeFileSync(stamp, is);
}

/** Has XcodeGen, with which Tauri made the project, make it anew. */
function generate(genDir) {
  const made = spawnSync('xcodegen', ['generate', '--spec', 'project.yml'], {
    cwd: genDir,
    stdio: 'inherit',
  });
  if (made.status !== 0) throw new Error("XcodeGen did not make the project with Dirac's own calls");
}

/** Adds Dirac's own calls to the project, which `makeAnew` then makes of its description. */
function addOwnCalls(genDir, makeAnew) {
  const file = join(genDir, 'project.yml');
  const before = readFileSync(file, 'utf8');
  const after = withOwnCalls(before);
  if (after === before) return;
  writeFileSync(file, after);
  try {
    makeAnew(genDir);
  } catch (error) {
    writeFileSync(file, before);
    throw error;
  }
}

/** Refuses a project whose calls are not those the build is to have, and holds LiveKit's own packages. */
function checkCalls(genDir, calls) {
  const project = readdirSync(genDir).find((name) => name.endsWith('.xcodeproj'));
  const description = readFileSync(join(genDir, project, 'project.pbxproj'), 'utf8');
  if (description.includes(LIVEKIT.url)) {
    throw new Error("the Xcode project has LiveKit without Dirac's change: delete src-tauri/gen/apple and run tauri ios init again");
  }
  const has = description.includes(HAS_LIVEKIT);
  if (has !== (calls === 'own')) {
    throw new Error(
      has
        ? "the Xcode project has Dirac's own calls: delete src-tauri/gen/apple and run tauri ios init again"
        : "the Xcode project lacks Dirac's own calls: run DIRAC_CALLS=own node scripts/prepare-ios.mjs once"
    );
  }
  if (!has || !existsSync(ownCallsResolved)) return;
  const held = join(genDir, project, 'project.xcworkspace/xcshareddata/swiftpm');
  mkdirSync(held, { recursive: true });
  copyFileSync(ownCallsResolved, join(held, 'Package.resolved'));
}

/**
 * Prepares the project in `genDir`. Running it again changes nothing.
 * `makeAnew` makes the project of its description where Dirac's own calls have
 * to be added first; without it a project that lacks them is refused.
 */
export function prepareIos(
  genDir = join(repoRoot, 'src-tauri/gen/apple'),
  { calls = callsOf(), makeAnew = undefined, addLiveKit = prepareLiveKit } = {}
) {
  if (!existsSync(join(genDir, 'project.yml'))) {
    throw new Error(`no generated Xcode project in ${genDir}: run tauri ios init first`);
  }
  checkProject(genDir);
  if (calls === 'own' && makeAnew) {
    // XcodeGen looks for it in its place.
    addLiveKit(genDir);
    addOwnCalls(genDir, makeAnew);
  }
  const settings = checkProject(genDir);
  checkCalls(genDir, calls);
  // Dirac's change to it can be another one by now.
  if (calls === 'own') addLiveKit(genDir);
  prepareIcon(genDir);
  prepareEntitlements(genDir, settings);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareIos(process.argv[2], { makeAnew: generate });
}
