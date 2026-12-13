#!/usr/bin/env node
// The Microsoft Store's package of the Windows app: an MSIX that holds the same programs as
// the installer. The Store signs it, so the package made here is unsigned, and it is for the
// Store only: it is not among a release's files, and the installer does not know of it.
//
//   node scripts/msix.mjs version <version or tag>
//     prints the package's version for that version of the app
//   node scripts/msix.mjs layout <folder with the programs> <dirac-thumbnails-relay.exe> <layout folder> <version or tag>
//     gathers the package's files and writes its manifest
//   node scripts/msix.mjs pack <layout folder> <file.msix>
//     packs them, on Windows, with the tools of the Windows SDK (or those in WINDOWS_SDK_TOOLS)
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersion, versionOf } from './version.mjs';

const root = resolve(fileURLToPath(import.meta.url), '../..');

/** The programs in the package: those of the installer that neither update nor uninstall the app. */
export const PROGRAMS = ['Dirac.exe', 'dirac-thumbnails.exe'];
/** One only the package needs: it starts the thumbnail worker from outside the package. */
export const RELAY = 'dirac-thumbnails-relay.exe';

/**
 * What Partner Center gives an app once its name is reserved (Product management > Product
 * identity). The Store refuses a package in which any of them differs by a character.
 */
export const IDENTITY = {
  name: 'STORE_IDENTITY_NAME', // Package/Identity/Name
  publisher: 'STORE_PUBLISHER', // Package/Identity/Publisher, "CN=..."
  publisherName: 'STORE_PUBLISHER_DISPLAY_NAME', // Package/Properties/PublisherDisplayName
  appName: 'STORE_APP_NAME', // the reserved name
};

/** The Store identity in `env`: all of it, or an error. */
export function identity(env) {
  const entries = Object.entries(IDENTITY).map(([key, name]) => [key, env[name]?.trim(), name]);
  const missing = entries.filter(([, value]) => !value).map(([, , name]) => name);
  if (missing.length) throw new Error(`the Store identity is not complete: ${missing.join(', ')} not set`);
  const found = Object.fromEntries(entries);
  if (!/^[A-Za-z0-9.-]{3,50}$/.test(found.name)) throw new Error(`${IDENTITY.name} is not a package name: ${found.name}`);
  if (!found.publisher.startsWith('CN=')) throw new Error(`${IDENTITY.publisher} does not start with CN=`);
  return found;
}

/**
 * The package's version. The Store wants four numbers up to 65535 of which the last is 0, and
 * a higher one for every package it is given; it knows no pre-releases. The third carries the
 * patch and the stage, ordered as the Android versionCode orders them: 2.0.0-alpha.6 is
 * 2.0.6.0, 2.0.0 is 2.0.999.0 and 2.0.1 is 2.0.1999.0.
 */
export function packageVersion(text) {
  const version = parseVersion(versionOf(text));
  if (!version) throw new Error(`not a release version: ${text}`);
  const { major, minor, patch, stage, n } = version;
  const [offset, most] = { alpha: [0, 299], beta: [300, 299], rc: [600, 398], release: [999, 0] }[stage];
  if (n > most) throw new Error(`${text}: a ${stage} number above ${most} has no Store version`);
  const third = patch * 1000 + offset + n;
  if (major < 1 || major > 65535 || minor > 65535 || third > 65535) throw new Error(`${text} has no Store version`);
  return `${major}.${minor}.${third}.0`;
}

/**
 * The COM class that takes clicks on the app's notifications: the one the app from the Store
 * registers as it runs (`activator_class` of `chat.dirac.store` in
 * src-tauri/src/windows_notifications.rs, whose test holds the same value). Windows finds it
 * for a packaged app in the manifest only, and starts the app by it for a click when it does
 * not run.
 */
export const STORE_ACTIVATOR = '30C817B7-2FA9-8EDD-868C-9B3638597694';

const escapeXml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The package's manifest. */
export function manifest({ name, publisher, publisherName, appName }, version, description) {
  const [id, by, byName, app, about] = [name, publisher, publisherName, appName, description].map(escapeXml);
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
  xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
  xmlns:com="http://schemas.microsoft.com/appx/manifest/com/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap uap10 desktop com rescap">
  <Identity Name="${id}" Publisher="${by}" Version="${packageVersion(version)}" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>${app}</DisplayName>
    <PublisherDisplayName>${byName}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="Dirac" Executable="Dirac.exe" uap10:RuntimeBehavior="packagedClassicApp" uap10:TrustLevel="mediumIL">
      <uap:VisualElements DisplayName="${app}" Description="${about}" BackgroundColor="transparent"
        Square150x150Logo="Assets\\Square150x150Logo.png" Square44x44Logo="Assets\\Square44x44Logo.png" />
      <Extensions>
        <desktop:Extension Category="windows.toastNotificationActivation">
          <desktop:ToastNotificationActivation ToastActivatorCLSID="${STORE_ACTIVATOR}" />
        </desktop:Extension>
        <com:Extension Category="windows.comServer">
          <com:ComServer>
            <com:ExeServer Executable="Dirac.exe" DisplayName="${app}">
              <com:Class Id="${STORE_ACTIVATOR}" />
            </com:ExeServer>
          </com:ComServer>
        </com:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
    <DeviceCapability Name="webcam" />
    <DeviceCapability Name="microphone" />
  </Capabilities>
</Package>
`;
}

/** Gathers the package's files in `layout`, which is made anew. */
export function writeLayout(programs, relay, layout, store, version, description) {
  const missing = PROGRAMS.filter((file) => !existsSync(join(programs, file)));
  if (missing.length) throw new Error(`${programs} has no ${missing.join(', ')}`);
  if (!existsSync(relay)) throw new Error(`no ${relay}`);
  rmSync(layout, { recursive: true, force: true });
  mkdirSync(layout, { recursive: true });
  for (const file of PROGRAMS) cpSync(join(programs, file), join(layout, file));
  cpSync(relay, join(layout, RELAY));
  cpSync(join(root, 'src-tauri/windows/store'), join(layout, 'Assets'), { recursive: true });
  writeFileSync(join(layout, 'AppxManifest.xml'), manifest(store, version, description));
}

/** The folder of the newest Windows SDK's tools. */
function sdkTools(env) {
  if (env.WINDOWS_SDK_TOOLS) return env.WINDOWS_SDK_TOOLS;
  const bin = join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const found = (existsSync(bin) ? readdirSync(bin) : [])
    .filter((name) => /^10\.[\d.]+$/.test(name) && existsSync(join(bin, name, 'x64', 'makeappx.exe')))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!found.length) throw new Error(`no Windows SDK with makeappx.exe in ${bin}`);
  return join(bin, found.at(-1), 'x64');
}

/** Packs `layout` into `file`. */
export function pack(layout, file, env = process.env, run = execFileSync) {
  const tools = sdkTools(env);
  const settings = `${resolve(file)}.priconfig.xml`;
  const tool = (name, args) => run(join(tools, name), args, { stdio: 'inherit' });
  // The index by which Windows finds the icon for a size and a background.
  tool('makepri.exe', ['createconfig', '/cf', settings, '/dq', 'en-US', '/pv', '10.0.0', '/o']);
  tool('makepri.exe', ['new', '/pr', resolve(layout), '/cf', settings, '/mn', join(resolve(layout), 'AppxManifest.xml'),
    '/of', join(resolve(layout), 'resources.pri'), '/o']);
  rmSync(settings, { force: true });
  tool('makeappx.exe', ['pack', '/o', '/h', 'SHA256', '/d', resolve(layout), '/p', resolve(file)]);
}

function main([command, ...args], env) {
  if (command === 'version' && args.length === 1) {
    console.log(packageVersion(args[0]));
  } else if (command === 'layout' && args.length === 4) {
    const [programs, relay, layout, version] = args;
    const { bundle } = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
    writeLayout(programs, relay, layout, identity(env), version, bundle.shortDescription);
  } else if (command === 'pack' && args.length === 2) {
    pack(args[0], args[1], env);
  } else {
    throw new Error('usage: msix.mjs version <version> | layout <programs> <relay> <layout> <version> | pack <layout> <file.msix>');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`msix: ${error.message}`);
    process.exitCode = 1;
  }
}
