#!/usr/bin/env node
// Gathers the licenses of what the apps ship besides the web client's own npm
// packages, into web/licenses/gathered.json: the Rust crates of the backend
// for the web and of the desktop, Android and iOS apps, Element Call and the
// packages in it, the Android libraries Gradle adds, the crates in LiveKit's
// Swift package, fonts and sounds. The web
// client's build adds its npm packages (web/licenses/plugin.mjs) and writes
// the list that /licenses.html shows.
//
//   npm run licenses                            writes the file
//   npm run licenses -- check                   fails when it is out of date
//   npm run licenses -- --gradle-report <file>  with all Android libraries
//
// The file is committed: a machine that builds only the web client may have
// neither Rust nor a network. `npm test` says when what it was made from has
// changed, without either; `check` reads the crates again as well, which needs
// Rust but no other network than cargo's, and runs in CI beside the backend's
// tests. Writing needs a network, and the npm packages of the repository root
// and of web/. Behind a proxy, set NODE_USE_ENV_PROXY=1.
//
// The Android libraries are those the app's Gradle files name. What these
// bring along only Gradle knows: a report of it, made in a prepared
// src-tauri/gen/android, completes the list:
//   gradlew -q :app:dependencies --configuration universalReleaseRuntimeClasspath > <file>
//
// Texts come from the packages themselves. For one that brings none, the text
// is taken from its repository at the commit it was published from, else, for
// a license that names no copyright holder, the license's standard text. What
// is left without one is reported, as is a license that does not fit
// AGPL-3.0-only.
//
// cargo-about was tried and not used: for a crate without a text it writes a
// template ("Copyright (c) <year> <copyright holders>") or another crate's
// text, and it leaves out notices and the C libraries built from `-src` crates.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluate,
  hasLicenseText,
  identifiers,
  listedLicense,
  pack,
  problems,
  readNpmPackage,
  readTexts,
  tidy,
  unpack,
  webAddress,
} from '../web/licenses/packages.mjs';
import { ANDROID_LICENSES, LIVEKIT_SWIFT, PARTS, STANDARD_TEXTS } from './license-parts.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(repoRoot, path), 'utf8');
export const GATHERED = 'web/licenses/gathered.json';

/** What is compiled for each app: a Cargo workspace, its packages, and the targets. */
const BUILDS = [
  {
    app: 'web',
    directory: 'backend',
    packages: ['dirac-host-web', 'dirac-index-web'],
    targets: ['wasm32-unknown-unknown'],
  },
  {
    app: 'desktop',
    directory: 'src-tauri',
    packages: ['dirac'],
    targets: [
      'x86_64-unknown-linux-gnu',
      'x86_64-pc-windows-msvc',
      'aarch64-apple-darwin',
      'x86_64-apple-darwin',
    ],
  },
  {
    app: 'android',
    directory: 'src-tauri',
    packages: ['dirac'],
    targets: [
      'aarch64-linux-android',
      'armv7-linux-androideabi',
      'i686-linux-android',
      'x86_64-linux-android',
    ],
  },
  {
    app: 'ios',
    directory: 'src-tauri',
    packages: ['dirac'],
    targets: ['aarch64-apple-ios'],
  },
];

/** Folders of a crate whose code is not built into the app, with their licenses. */
const NOT_BUILT = {
  // libdbus, which is the system's: the `vendored` feature is off.
  'libdbus-sys': /^vendor\//,
};

// What the file was made from

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** The packages of a Cargo.lock that come from a registry, one line each. */
export const lockedCrates = (lock) =>
  [
    ...lock.matchAll(
      /^name = "([^"]+)"\r?\nversion = "([^"]+)"\r?\nsource = "([^"]+)"(?:\r?\nchecksum = "([^"]+)")?/gm
    ),
  ].map(([, ...fields]) => fields.filter(Boolean).join(' '));

/** The libraries a Gradle file, or a script that writes one, puts into the app. */
export const gradleLibraries = (text) =>
  [
    ...text.matchAll(
      /^\s*(?:const dependency = ')?\s*(?:implementation|api|\$\{configuration\})\("([\w.-]+:[\w.-]+:[\w.-]+)"\)/gm
    ),
  ]
    .map(([, library]) => library)
    // The Android plugin of Gradle itself, in the project's build scripts.
    .filter((library) => !library.startsWith('com.android.tools.build:'));

const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;

/** The libraries in `lists`, each once in its newest version, which is the one Gradle takes. */
export function newestLibraries(lists) {
  const versions = new Map();
  for (const library of lists.flat()) {
    const at = library.lastIndexOf(':');
    const [name, version] = [library.slice(0, at), library.slice(at + 1)];
    if (!versions.has(name) || newer(version, versions.get(name))) versions.set(name, version);
  }
  return [...versions].map(([name, version]) => `${name}:${version}`).sort();
}

const androidSources = () => [
  ...readdirSync(join(repoRoot, 'src-tauri/plugins')).map(
    (name) => `src-tauri/plugins/${name}/android/build.gradle.kts`
  ),
  'backend/host-tauri/android/build.gradle.kts',
  ...readdirSync(join(repoRoot, 'scripts'))
    .filter((name) => /^prepare-android.*(?<!\.test)\.mjs$/.test(name))
    .map((name) => `scripts/${name}`),
];

/** What the list depends on, read without Rust, a network or an installed package. */
export function inputs() {
  const locks = ['backend/Cargo.lock', 'src-tauri/Cargo.lock'].flatMap((path) =>
    lockedCrates(read(path))
  );
  const version = (lock, name) =>
    JSON.parse(read(lock)).packages[`node_modules/${name}`].version;
  return {
    crates: sha256([...new Set(locks)].sort().join('\n')),
    rust: read('rust-toolchain.toml').match(/^channel = "([^"]+)"/m)[1],
    elementCall: version('web/package-lock.json', '@element-hq/element-call-embedded'),
    // Its template of the Android project names libraries.
    tauriCli: version('package-lock.json', '@tauri-apps/cli'),
    android: newestLibraries(
      androidSources()
        .filter((path) => existsSync(join(repoRoot, path)))
        .map((path) => gradleLibraries(read(path)))
    ),
    swift: LIVEKIT_SWIFT.rust.revision,
  };
}

// Downloads

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** The answer for `url`, or undefined where there is nothing at that address. */
async function download(url, attempt = 1) {
  let problem;
  try {
    const response = await fetch(url);
    if (response.ok) return response;
    if (response.status === 404) return undefined;
    problem = `answered ${response.status}`;
  } catch (error) {
    problem = error.cause?.message ?? error.message;
  }
  if (attempt === 4) throw new Error(`${url} ${problem}`);
  await wait(1000 * 2 ** attempt);
  return download(url, attempt + 1);
}

const texts = new Map();
/** The text at `url`, asked for once. */
function textAt(url) {
  const ask = async () => {
    const answer = await download(url);
    const sent = answer && (await answer.text());
    // Google's repositories answer in Base64.
    const plain = url.endsWith('?format=TEXT') ? Buffer.from(sent ?? '', 'base64').toString() : sent;
    const text = plain && tidy(plain);
    // GitHub answers for a symbolic link with the path it points to.
    return /^\.{1,2}\/[\w./-]+$/.test(text ?? '') ? textAt(new URL(text, url).href) : text;
  };
  if (!texts.has(url)) texts.set(url, ask());
  return texts.get(url);
}

/** `work` on each of `items`, a few at a time, the results in order. */
async function each(items, work) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next;
      next += 1;
      results[at] = await work(items[at]);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return results;
}

const TEXT_NAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'License.md',
  'License.txt',
  'LICENSE-MIT',
  'LICENSE-MIT.md',
  'LICENSE-MIT.txt',
  'LICENSE-APACHE',
  'LICENSE-APACHE.md',
  'LICENSE-APACHE.txt',
  'LICENSE-ZLIB',
  'LICENSE-ZLIB.txt',
  'LICENSE_MIT',
  'LICENSE_APACHE-2.0',
  'license.txt',
  'license',
  'COPYING',
  'NOTICE',
];

/** The license texts of a GitHub repository at the first of `revisions` that has any. */
async function repositoryTexts(source, revisions, folder = '') {
  const [, repository, linked] =
    source?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/tree\/[^/]+\/(.+))?/) ?? [];
  if (!repository) return [];
  const inside = folder || linked;
  for (const revision of revisions.filter(Boolean)) {
    for (const place of new Set([inside ? `${inside}/` : '', ''])) {
      const found = await Promise.all(
        TEXT_NAMES.map((name) =>
          textAt(`https://raw.githubusercontent.com/${repository}/${revision}/${place}${name}`)
        )
      );
      const here = [...new Set(found.filter(Boolean))];
      if (here.length > 0) return here;
    }
  }
  return [];
}

/**
 * `entry` with a text for its license where it brings none: from its
 * repository, else the standard text; `from` says which. What it does bring,
 * such as a file that names the license, stays.
 */
export async function withText(entry, fromRepository, standardText) {
  if (hasLicenseText(entry.texts)) return entry;
  const found = await fromRepository();
  const together = [...new Set([...entry.texts, ...found])];
  const listed = found.length > 0 ? { ...entry, texts: together, from: 'repository' } : entry;
  if (hasLicenseText(together)) return listed;
  // The licenses whose standard text is all their text, if they are enough.
  const exact = (id) => Object.hasOwn(STANDARD_TEXTS, id);
  if (!evaluate(entry.license, exact)) return listed;
  const standard = await Promise.all(identifiers(entry.license).filter(exact).map(standardText));
  return { ...entry, texts: [...together, ...standard], from: 'standard' };
}

const standardText = (id) => textAt(STANDARD_TEXTS[id]);

// Crates

// In a folder of its own a project can name another toolchain, which would be
// installed for this: what is not Dirac's is read with Dirac's.
const cargo = (directory, [command, ...args]) => {
  const manifest = ['--manifest-path', resolve(repoRoot, directory, 'Cargo.toml')];
  return execFileSync('cargo', [command, ...manifest, ...args], {
    cwd: isAbsolute(directory) ? repoRoot : join(repoRoot, directory),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
};

/** The `name version` of the crates that `cargo tree` prints. */
const crateNames = (tree) =>
  new Set(
    [...tree.matchAll(/^([\w-]+) v(\S+)/gm)].map(([, name, version]) => `${name} ${version}`)
  );

/** Where a crate is found: on GitHub, where its texts are looked for too, else its crates.io page. */
export function crateAddress(name, repository) {
  const address = webAddress(repository);
  return address?.startsWith('https://github.com/') ? address : `https://crates.io/crates/${name}`;
}

/** The crates built into each app, as `name version`, with the apps they are in. */
function shippedCrates(builds = BUILDS) {
  const found = new Map();
  for (const { app, directory, packages, targets, features } of builds) {
    for (const target of targets) {
      const tree = (edges) =>
        crateNames(
          cargo(directory, [
            'tree',
            '--locked',
            ...packages.flatMap((name) => ['--package', name]),
            ...(features ? ['--no-default-features', '--features', features.join(',')] : []),
            ...['--target', target, '--edges', edges, '--prefix', 'none', '--format', '{p}'],
          ])
        );
      // Macros and build scripts run while the app is built and are not in
      // it, but a build script's `-src` crate is the source of a C library
      // that is: OpenSSL, SQLCipher.
      const sources = [...tree('normal,build')].filter((name) => /^\S+-src /.test(name));
      for (const name of [...tree('normal,no-proc-macro'), ...sources]) {
        found.set(name, (found.get(name) ?? new Set()).add(app));
      }
    }
  }
  return found;
}

/** The texts beside a crate of this repository, or in a folder above it that is still its own. */
function localTexts(directory) {
  const tops = ['', 'backend', 'backend/vendor', 'src-tauri', 'src-tauri/plugins'].map((path) =>
    join(repoRoot, path)
  );
  for (let folder = directory; !tops.includes(folder); folder = dirname(folder)) {
    const found = readTexts(folder);
    if (found.length > 0) return found;
  }
  return [];
}

async function crates(known = () => undefined, builds = BUILDS, kind = 'crate') {
  const shipped = shippedCrates(builds);
  const manifests = new Map();
  for (const directory of new Set(builds.map((build) => build.directory))) {
    const metadata = JSON.parse(cargo(directory, ['metadata', '--locked', '--format-version', '1']));
    for (const manifest of metadata.packages) {
      manifests.set(`${manifest.name} ${manifest.version}`, manifest);
    }
  }
  const ours = 'https://github.com/dirac-chat/dirac';
  const listed = [...shipped].filter(([name]) => manifests.get(name).repository !== ours);
  return each(listed, async ([key, apps]) => {
    const { name, version, license, repository, source, manifest_path: path } = manifests.get(key);
    const directory = dirname(path);
    const inSdk = directory.startsWith(join(repoRoot, 'backend/sdk') + sep);
    const entry = {
      kind,
      name,
      version,
      license: listedLicense(license),
      source: inSdk
        ? 'https://github.com/dirac-chat/matrix-rust-sdk'
        : crateAddress(name, repository),
      in: [...apps],
      texts: source ? readTexts(directory, NOT_BUILT[name]) : localTexts(directory),
    };
    const old = known(entry);
    if (!hasLicenseText(entry.texts) && old) return { ...entry, ...old };
    const published = join(directory, '.cargo_vcs_info.json');
    const { git, path_in_vcs: folder } = existsSync(published)
      ? JSON.parse(readFileSync(published, 'utf8'))
      : {};
    return withText(
      entry,
      () => repositoryTexts(webAddress(repository), [git?.sha1], folder),
      standardText
    );
  });
}

/**
 * The crates in the Rust library of LiveKit's Swift package, which comes as a
 * binary: read from what it is built from.
 */
async function swiftCrates() {
  const { url, revision, package: name, features } = LIVEKIT_SWIFT.rust;
  const folder = mkdtempSync(join(tmpdir(), 'dirac-licenses-'));
  const git = (...args) => execFileSync('git', ['-C', folder, ...args], { stdio: 'inherit' });
  try {
    git('init', '--quiet');
    git('fetch', '--quiet', '--depth', '1', url, revision);
    git('checkout', '--quiet', 'FETCH_HEAD');
    return await crates(
      undefined,
      [
        {
          app: 'ios',
          directory: folder,
          packages: [name],
          features,
          targets: ['aarch64-apple-ios'],
        },
      ],
      'swift'
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Rust's standard library, which is in everything compiled with it. */
const rustLibrary = async (channel) => ({
  kind: 'crate',
  name: 'Rust standard library',
  version: channel,
  license: 'MIT OR Apache-2.0',
  source: 'https://github.com/rust-lang/rust',
  in: ['web', 'desktop', 'android', 'ios'],
  texts: await repositoryTexts('https://github.com/rust-lang/rust', [`${channel}.0`]),
});

// Element Call

/**
 * The npm packages in Element Call, from the module paths in its source maps:
 * pnpm keeps each package in a folder with its name and version, and names
 * there the packages it was installed beside. `files` are its files, which
 * tell the fonts it shows.
 */
export function bundledPackages(paths, files) {
  const found = new Map();
  for (const path of paths) {
    const [, folder, name] =
      path.match(/\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//) ?? [];
    if (!folder) continue;
    const from = folder.slice(name.replace('/', '+').length + 1);
    if (from.startsWith('https+++')) {
      const url = from.split('_')[0].replace('https+++', 'https://').replaceAll('+', '/');
      found.set(name, { name, url });
    } else {
      const version = from.split(/[_(]/)[0];
      found.set(`${name}@${version}`, { name, version });
    }
  }
  const fonts = [...paths.join('\n').matchAll(/@fontsource\+([a-z-]+)@([\d.]+)/g)];
  for (const [, font, version] of fonts) {
    if (files.some((file) => file.startsWith(`${font}-`) && /\.woff2?$/.test(file))) {
      const name = `@fontsource/${font}`;
      found.set(`${name}@${version}`, { name, version });
    }
  }
  return [...found.values()];
}

/** An npm package as it was published, read from its archive. */
async function publishedPackage({ name, version, url }) {
  const archive =
    url ?? `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;
  const answer = await download(archive);
  if (!answer) throw new Error(`${archive} is not there`);
  const folder = mkdtempSync(join(tmpdir(), 'dirac-licenses-'));
  try {
    writeFileSync(join(folder, 'package.tgz'), Buffer.from(await answer.arrayBuffer()));
    // Without its remarks on header fields npm once wrote.
    // Some were packed with folders their owner may not open: closed last, and opened again.
    const unpack = ['--delay-directory-restore', '-xzf', 'package.tgz'];
    execFileSync('tar', unpack, { cwd: folder, stdio: ['ignore', 'ignore', 'pipe'] });
    execFileSync('chmod', ['-R', 'u+rwX', folder]);
    const inside = readdirSync(folder, { withFileTypes: true }).find((it) => it.isDirectory());
    const directory = join(folder, inside.name);
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return { ...readNpmPackage(directory), manifest };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Where a package's repository may hold its text: as published, else as it is now. */
const npmRevisions = ({ gitHead, name, version }) => [
  gitHead,
  `v${version}`,
  `${name}@${version}`,
  version,
  'HEAD',
];

async function elementCall() {
  const directory = join(repoRoot, 'web/node_modules/@element-hq/element-call-embedded');
  if (!existsSync(directory)) throw new Error('web/ has no npm packages: run npm ci --prefix web');
  const files = readdirSync(join(directory, 'dist/assets'));
  const paths = files
    .filter((file) => file.endsWith('.map'))
    .flatMap((file) => JSON.parse(readFileSync(join(directory, 'dist/assets', file), 'utf8')).sources);
  const packages = await each(bundledPackages(paths, files), async (it) => {
    const { manifest, ...entry } = await publishedPackage(it);
    return withText(
      { kind: 'npm', ...entry, in: ['calls'] },
      () =>
        repositoryTexts(entry.source, npmRevisions(manifest), manifest.repository?.directory),
      standardText
    );
  });
  return [
    { kind: 'npm', ...readNpmPackage(directory), in: ['calls'] },
    ...packages,
  ];
}

// npm packages of the web client that bring no text

/** The folders of the npm packages the web client depends on, and of those these depend on. */
function clientPackages() {
  const web = join(repoRoot, 'web');
  const found = new Set();
  const visit = (directory) => {
    const { dependencies = {} } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    for (const name of Object.keys(dependencies)) {
      for (let folder = directory; folder.startsWith(web); folder = dirname(folder)) {
        const candidate = join(folder, 'node_modules', name);
        if (!existsSync(join(candidate, 'package.json'))) continue;
        if (!found.has(candidate)) {
          found.add(candidate);
          visit(candidate);
        }
        break;
      }
    }
  };
  visit(web);
  return [...found];
}

/**
 * Texts for the packages among them that come without one, by name: the web
 * client's build adds a text where it finds none (web/licenses/plugin.mjs).
 */
async function npmTexts() {
  const without = clientPackages()
    .map((directory) => ({ directory, ...readNpmPackage(directory) }))
    .filter((entry) => !hasLicenseText(entry.texts));
  const found = await each(without, ({ directory, ...entry }) => {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return withText(
      entry,
      () =>
        repositoryTexts(entry.source, npmRevisions(manifest), manifest.repository?.directory),
      standardText
    );
  });
  return found.filter((entry) => entry.from);
}

// Android libraries

/** The libraries in the report of Gradle's `dependencies` task, in the versions it settled on. */
export function reportedLibraries(report) {
  const found = new Set();
  for (const line of report.split(/\r?\n/)) {
    const [, name, asked, taken] =
      line.match(
        /^[|+\\ ]*[+\\]--- ([\w.-]+:[\w.-]+)(?::(?:\{[^}]*\}|([^\s{}]+)))?(?: -> ([\w.-]+))?(?: \(\S+\))*$/
      ) ?? [];
    if (name && (taken ?? asked)) found.add(`${name}:${taken ?? asked}`);
  }
  if (found.size === 0) throw new Error('the Gradle report names no libraries');
  return [...found].sort();
}

/** The libraries the crates' own Android projects and Tauri's template name. */
function crateLibraries() {
  const metadata = JSON.parse(
    cargo('src-tauri', ['metadata', '--locked', '--format-version', '1'])
  );
  const android = [...shippedCrates()].filter(([, apps]) => apps.has('android'));
  const names = new Set(android.map(([name]) => name));
  const projects = metadata.packages
    .filter(({ name, version }) => names.has(`${name} ${version}`))
    .flatMap(({ manifest_path: path }) =>
      ['android', 'mobile/android'].map((it) => join(dirname(path), it, 'build.gradle.kts'))
    )
    .filter(existsSync);
  const scope = join(repoRoot, 'node_modules/@tauri-apps');
  const cli = readdirSync(scope)
    .filter((name) => name.startsWith('cli-'))
    .flatMap((name) =>
      readdirSync(join(scope, name))
        .filter((file) => file.endsWith('.node'))
        .map((file) => join(scope, name, file))
    );
  if (cli.length === 0) throw new Error("Tauri's command line is not installed: run npm ci");
  return [...projects, cli[0]].map((path) => gradleLibraries(readFileSync(path, 'latin1')));
}

/** What the list says of an Android library `group:name:version`. */
export async function androidLibrary(library, text, own = textAt) {
  const at = library.lastIndexOf(':');
  const name = library.slice(0, at);
  const [, license, source, address] =
    ANDROID_LICENSES.find(([start]) => name.startsWith(start)) ?? [];
  const exact = license && Object.hasOwn(STANDARD_TEXTS, license);
  return {
    kind: 'android',
    name,
    version: library.slice(at + 1),
    license,
    source,
    in: ['android'],
    texts: address ? [await own(address)] : exact ? [await text(license)] : [],
    ...(exact && !address ? { from: 'standard' } : {}),
  };
}

// Parts that no package manager knows

const parts = () =>
  each(PARTS, async ({ files: _, texts: from, ...entry }) => ({
    ...entry,
    texts: await each(from, (text) => {
      if (text.file) return tidy(read(text.file));
      return text.startsWith('https://') && !/\s/.test(text) ? textAt(text) : tidy(text);
    }),
  }));

// The file

/** The file's text: a package and a license text a line, so that a change can be read. */
export function fileText({ inputs: from, partial, packages, texts: all, npmTexts: npm }) {
  const lines = (values) => values.map((value) => `    ${JSON.stringify(value)}`).join(',\n');
  return `{
  "about": "Written by npm run licenses (scripts/licenses.mjs); not to be edited by hand.",
  "inputs": ${JSON.stringify(from)},
  "partial": ${JSON.stringify(partial)},
  "npmTexts": ${JSON.stringify(npm)},
  "packages": [
${lines(packages)}
  ],
  "texts": [
${lines(all)}
  ]
}
`;
}

const committed = () => (existsSync(join(repoRoot, GATHERED)) ? JSON.parse(read(GATHERED)) : undefined);

/**
 * What the crates `entries` of the committed list say of a crate's text, for
 * one that brings none: `check` asks no repository for it again.
 */
export const knownText = (entries) => {
  const before = new Map(entries.map((entry) => [`${entry.name} ${entry.version}`, entry]));
  return ({ name, version }) => {
    const entry = before.get(`${name} ${version}`);
    return entry && { texts: entry.texts, ...(entry.from ? { from: entry.from } : {}) };
  };
};

/** Puts the parts of the list together; `npm` are the client's packages that bring no text. */
function assemble({ from, partial, packages, npm }) {
  const { packages: all, texts: every } = pack([
    ...packages,
    ...npm.map((entry) => ({ ...entry, ofClient: true })),
  ]);
  return {
    inputs: from,
    partial,
    npmTexts: Object.fromEntries(
      all
        .filter((entry) => entry.ofClient)
        .map(({ name, license, from: where, texts: own }) => [
          name,
          { license, from: where, texts: own },
        ])
    ),
    packages: all.filter((entry) => !entry.ofClient),
    texts: every,
  };
}

/** The crates of the Android app, some of which bring libraries for Gradle. */
export const androidCrates = (entries) =>
  entries
    .filter(
      ({ kind, name, in: apps }) =>
        kind === 'crate' && name !== 'Rust standard library' && apps.includes('android')
    )
    .map(({ name, version }) => `${name} ${version}`)
    .sort()
    .join('\n');

async function gather(report) {
  const old = committed();
  const from = inputs();
  const same = (...names) =>
    old && names.every((name) => JSON.stringify(old.inputs[name]) === JSON.stringify(from[name]));
  const rust = await crates();
  const swift = same('swift')
    ? unpack(old).filter(({ kind }) => kind === 'swift')
    : await swiftCrates();
  const call = await elementCall();
  let partial = ['android'];
  let android;
  const sameCrates = old && androidCrates(unpack(old)) === androidCrates(rust);
  if (!report && same('android', 'tauriCli') && sameCrates && old.partial.length === 0) {
    // Gradle's own answer, which still holds.
    android = unpack(old).filter(({ kind }) => kind === 'android');
    partial = [];
  } else {
    const libraries = report
      ? // In the list as a crate: rustls-platform-verifier-android.
        reportedLibraries(report).filter((name) => !name.startsWith('org.rustls:'))
      : newestLibraries([from.android, ...crateLibraries()]);
    android = await each(libraries, (library) => androidLibrary(library, standardText));
    if (report) partial = [];
  }
  return assemble({
    from,
    partial,
    packages: [
      ...rust,
      await rustLibrary(from.rust),
      ...call,
      ...android,
      ...swift,
      ...(await parts()),
    ],
    npm: await npmTexts(),
  });
}

/** What differs between the crates of a committed list and those `now`. */
export function crateChanges(old, now) {
  const texts = ({ license, source, from, in: apps, texts: own }) =>
    JSON.stringify([license, source, from, [...apps].sort(), own]);
  const keyed = (entries) =>
    new Map(entries.map((entry) => [`${entry.name} ${entry.version}`, texts(entry)]));
  const [before, after] = [keyed(old), keyed(now)];
  return [
    ...[...after.keys()].filter((name) => !before.has(name)).map((name) => `${name} is missing`),
    ...[...before.keys()]
      .filter((name) => !after.has(name))
      .map((name) => `${name} is no longer shipped`),
    ...[...after]
      .filter(([name, text]) => before.has(name) && before.get(name) !== text)
      .map(([name]) => `${name} is listed differently`),
  ];
}

async function check() {
  const old = committed();
  if (!old) throw new Error(`${GATHERED} is missing: run npm run licenses`);
  const from = inputs();
  const changed = Object.keys(from).filter(
    (name) => JSON.stringify(from[name]) !== JSON.stringify(old.inputs[name])
  );
  const crateEntries = unpack(old).filter(
    ({ kind, name }) => kind === 'crate' && name !== 'Rust standard library'
  );
  const differences = changed.includes('crates')
    ? []
    : crateChanges(crateEntries, await crates(knownText(crateEntries)));
  if (changed.length + differences.length === 0) return;
  throw new Error(
    [
      `${GATHERED} is out of date: run npm run licenses and commit it.`,
      ...changed.map((name) => `  changed since: ${name}`),
      ...differences.slice(0, 20).map((line) => `  ${line}`),
    ].join('\n')
  );
}

/** How many of `packages` are under each license, most first. */
export const byLicense = (packages) => {
  const counts = new Map();
  for (const { license = 'none named' } of packages) {
    counts.set(license, (counts.get(license) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

/** What the script says of packages, given with their texts: numbers, and what someone has to look at. */
export function report(packages) {
  const { withoutText, notFitting } = problems(packages);
  const names = (entries) =>
    entries.map(({ name, version, license }) => `  ${name} ${version ?? ''} (${license})`);
  const of = (from) => packages.filter((entry) => entry.from === from).length;
  return [
    `${packages.length} packages`,
    ...byLicense(packages).map(([license, count]) => `  ${String(count).padStart(4)}  ${license}`),
    `${of('repository')} bring no text; theirs is from their repository`,
    `${of('standard')} bring no text; theirs is the license's standard text`,
    `${withoutText.length} without a license text${withoutText.length > 0 ? ':' : ''}`,
    ...names(withoutText),
    `${notFitting.length} with a license that may not fit AGPL-3.0-only${notFitting.length > 0 ? ':' : ''}`,
    ...names(notFitting),
  ].join('\n');
}

async function main([first, second]) {
  if (first === 'check') {
    await check();
    console.log(`${GATHERED} is up to date`);
    return;
  }
  if (first !== undefined && (first !== '--gradle-report' || !second)) {
    throw new Error('usage: npm run licenses [-- check | -- --gradle-report <file>]');
  }
  const list = await gather(second && readFileSync(second, 'utf8'));
  writeFileSync(join(repoRoot, GATHERED), fileText(list));
  console.log(report(unpack(list)));
  if (list.partial.includes('android')) {
    console.log('The Android libraries are those the Gradle files name; see --gradle-report.');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`licenses: ${error.message}`);
    process.exitCode = 1;
  });
}
