#!/usr/bin/env node
// The operating systems' signatures of a release (release.yml): which of them it can
// make, and the Windows side of SignPath, which signs uploaded files, not a path on disk.
//
//   node scripts/os-signing.mjs plan
//   node scripts/os-signing.mjs windows-config <collect|apply> <files dir> <config file>
//   node scripts/os-signing.mjs windows-hook <collect|apply> <files dir> <file>
//   node scripts/os-signing.mjs windows-done <collect|apply> <files dir>
//   node scripts/os-signing.mjs windows-same <unsigned file> <signed file>
//
// SignPath cannot look inside an NSIS installer, so the programs in it are signed before
// they are packed. The installer is therefore made twice: the first time Tauri's
// sign command only copies them out ("collect"), SignPath signs them, and the second
// time the same command puts the signed files in their places ("apply").
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// What the installer puts on the computer: the app, its thumbnail worker, the uninstaller.
export const WINDOWS_FILES = ['Dirac.exe', 'dirac-thumbnails.exe', 'dirac-update.exe', 'uninstall.exe'];

// What each system's signature needs: all of it, or none of it.
export const CREDENTIALS = {
  windows: ['SIGNPATH_API_TOKEN', 'SIGNPATH_ORGANIZATION_ID'],
  macos: [
    'APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_TEAM_ID',
    'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_API_PRIVATE_KEY',
  ],
};

export function plan(env) {
  const signing = {};
  for (const [system, names] of Object.entries(CREDENTIALS)) {
    const missing = names.filter((name) => !env[name]?.trim());
    if (missing.length && missing.length < names.length) {
      throw new Error(`${system} signing is only partly set up: ${missing.join(', ')} not set`);
    }
    signing[system] = !missing.length;
  }
  return signing;
}

// The parts of a Windows program that a signature changes.
function signatureFields(file) {
  const header = file.length >= 64 && file.readUInt16LE(0) === 0x5a4d ? file.readUInt32LE(0x3c) : 0;
  if (!header || header + 24 + 152 > file.length || file.readUInt32LE(header) !== 0x4550) {
    throw new Error('not a Windows program');
  }
  const optional = header + 24;
  const magic = file.readUInt16LE(optional);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error('not a Windows program');
  const checksum = optional + 64;
  const directory = optional + (magic === 0x20b ? 112 : 96) + 4 * 8;
  return { checksum, directory, offset: file.readUInt32LE(directory), size: file.readUInt32LE(directory + 4) };
}

export function isSigned(file) {
  return signatureFields(file).size > 0;
}

// The hash a Windows signature covers: everything but the signature itself.
export function contentHash(file) {
  const { checksum, directory, offset, size } = signatureFields(file);
  if (size && (offset < directory + 8 || offset + size !== file.length)) {
    throw new Error('the signature is not at the end of the file');
  }
  const end = size ? offset : file.length;
  const hash = createHash('sha256')
    .update(file.subarray(0, checksum))
    .update(file.subarray(checksum + 4, directory))
    .update(file.subarray(directory + 8, end));
  // Signing pads the file to eight bytes first.
  return hash.update(Buffer.alloc((8 - (end % 8)) % 8)).digest('hex');
}

// `signed` is `unsigned` with a signature added and nothing else changed.
export function assertSameProgram(unsigned, signed, name) {
  if (isSigned(unsigned)) throw new Error(`${name} was signed already`);
  if (!isSigned(signed)) throw new Error(`${name} came back without a signature`);
  if (contentHash(unsigned) !== contentHash(signed)) {
    throw new Error(`the signed ${name} is not the file that was built`);
  }
}

// Tauri has the command sign everything that goes into the installer, and the installer.
// Only the project's own programs are signed, never the plugins NSIS brings along.
export function windowsFile(path) {
  const name = basename(path.replaceAll('\\', '/'));
  if (name !== 'uninstall.exe' && WINDOWS_FILES.includes(name)) return name;
  if (/\.dll$/i.test(name) || /-setup\.exe$/i.test(name)) return undefined;
  // makensis hands over the uninstaller under a temporary name, never as an .exe.
  if (/\.exe$/i.test(name)) {
    throw new Error(`${name} would go into the installer unsigned: list it in scripts/os-signing.mjs and .signpath/app.xml`);
  }
  return 'uninstall.exe';
}

export function windowsHook(mode, dir, path) {
  const name = windowsFile(path);
  if (!name) return `${basename(path)}: left as it is`;
  const kept = join(dir, name);
  if (mode === 'collect') {
    mkdirSync(dir, { recursive: true });
    if (isSigned(readFileSync(path))) throw new Error(`${name} was signed already`);
    copyFileSync(path, kept);
    return `${name}: copied for signing`;
  }
  assertSameProgram(readFileSync(path), readFileSync(kept), name);
  copyFileSync(kept, path);
  writeFileSync(`${kept}.applied`, '');
  return `${name}: replaced by its signed copy`;
}

// makensis carries on when the command fails for the uninstaller, so this is asked after.
export function windowsDone(mode, dir) {
  const left = WINDOWS_FILES.filter((name) => !existsSync(join(dir, mode === 'apply' ? `${name}.applied` : name)));
  if (left.length) throw new Error(`${left.join(' and ')} ${mode === 'apply' ? 'went into the installer unsigned' : 'not handed over for signing'}`);
}

// Merged over tauri.conf.json. Forward slashes: the command also goes through makensis.
export function windowsConfig(mode, dir) {
  const path = (value) => resolve(value).replaceAll('\\', '/');
  return {
    bundle: {
      windows: {
        signCommand: {
          cmd: 'node',
          args: [path(fileURLToPath(import.meta.url)), 'windows-hook', mode, path(dir), '%1'],
        },
      },
    },
  };
}

function main([command, ...args], env) {
  const [mode, dir, path] = args;
  if (command === 'plan') {
    for (const [system, signed] of Object.entries(plan(env))) {
      console.log(signed ? `${system}: signed for the operating system` : `${system}: no signature for the operating system, its credentials are not set`);
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${system}-signing=${signed}\n`);
    }
    return;
  }
  if (command === 'windows-same' && args.length === 2) {
    assertSameProgram(readFileSync(mode), readFileSync(dir), basename(mode));
    return;
  }
  const count = { 'windows-config': 3, 'windows-hook': 3, 'windows-done': 2 }[command];
  if (args.length !== count || !['collect', 'apply'].includes(mode)) {
    throw new Error('Expected plan, windows-config, windows-hook, windows-done or windows-same');
  }
  if (command === 'windows-config') writeFileSync(path, `${JSON.stringify(windowsConfig(mode, dir), null, 2)}\n`);
  if (command === 'windows-hook') console.log(windowsHook(mode, dir, path));
  if (command === 'windows-done') windowsDone(mode, dir);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
