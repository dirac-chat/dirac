#!/usr/bin/env node
// Release bookkeeping: one command to prepare a release, one to check that a tag is releasable.
//
//   npm run release:prepare <x.y.z>   sets the version in every file and turns the changelog's
//                                     [Unreleased] section into that version's section; a
//                                     pre-release is x.y.z-alpha.N, -beta.N or -rc.N (scripts/version.mjs)
//   npm run release:check <tag>       fails unless every version field and the changelog match the tag
//                                     (CI runs this first for every release tag)
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { ChangelogError, extract, parse, release } from './changelog.mjs';
import { isTag, isVersion } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const read = (rel, base = root) => readFileSync(join(base, rel), 'utf8');
const json = (rel, base) => JSON.parse(read(rel, base));

// Every place the version is written, as { file: version }.
export function versions(base = root) {
  const cargo = /\[package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/.exec(read('src-tauri/Cargo.toml', base));
  const cargoLock = /name = "dirac"\r?\nversion = "([^"]+)"/.exec(read('src-tauri/Cargo.lock', base));
  return {
    'package.json': json('package.json', base).version,
    'package-lock.json': json('package-lock.json', base).version,
    'src-tauri/tauri.conf.json': json('src-tauri/tauri.conf.json', base).version,
    'src-tauri/Cargo.toml': cargo?.[1],
    'src-tauri/Cargo.lock': cargoLock?.[1],
    'web/package.json': json('web/package.json', base).version,
    'web/package-lock.json': json('web/package-lock.json', base).version,
  };
}

// Returns the release notes for the tag, or throws listing everything that does not match it.
export function check(tag, base = root) {
  if (!isTag(tag)) throw new ChangelogError(`not a release tag (expected vX.Y.Z or vX.Y.Z-alpha.N, -beta.N, -rc.N): ${tag}`);
  const wanted = tag.slice(1);
  const wrong = Object.entries(versions(base))
    .filter(([, version]) => version !== wanted)
    .map(([file, version]) => `${file} says ${version ?? 'nothing'}`);
  for (const lock of ['package-lock.json', 'web/package-lock.json']) {
    const version = json(lock, base).packages?.['']?.version;
    if (version !== wanted) wrong.push(`${lock} root package says ${version ?? 'nothing'}`);
  }
  if (wrong.length) throw new ChangelogError(`version fields do not match ${tag}: ${wrong.join('; ')}`);
  const changelog = read('CHANGELOG.md', base);
  const notes = extract(changelog, tag);
  const { unreleased, releases } = parse(changelog);
  if (releases[0].tag !== tag) {
    throw new ChangelogError(`${tag} is not the newest section in CHANGELOG.md`);
  }
  if (unreleased) throw new ChangelogError('[Unreleased] must be empty after release:prepare');
  return notes;
}

function prepare(version) {
  if (!isVersion(version)) throw new ChangelogError('usage: npm run release:prepare <x.y.z | x.y.z-alpha.N | x.y.z-beta.N | x.y.z-rc.N>');
  const file = join(root, 'CHANGELOG.md');
  const changelog = release(readFileSync(file, 'utf8'), version); // throws before anything is written
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'set-version.mjs'), version], { stdio: 'inherit' });
  if (result.status !== 0) throw new ChangelogError('set-version failed; CHANGELOG.md was left unchanged');
  writeFileSync(file, changelog);
  check(`v${version}`);
  console.log(`\nPrepared v${version}. Review with: git diff`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, argument, ...rest] = process.argv.slice(2);
  try {
    if (command === 'prepare') {
      prepare(argument);
    } else if (command === 'check' && argument) {
      const notes = check(argument);
      const out = rest[0] === '--notes' ? rest[1] : undefined;
      if (out) writeFileSync(resolve(out), notes);
      console.log(`${argument} is releasable: every version field matches and the changelog has its notes.`);
    } else {
      throw new ChangelogError('usage: release.mjs prepare <x.y.z> | check <tag> [--notes <file>]');
    }
  } catch (error) {
    if (!(error instanceof ChangelogError)) throw error;
    console.error(`release: ${error.message}`);
    process.exit(1);
  }
}
