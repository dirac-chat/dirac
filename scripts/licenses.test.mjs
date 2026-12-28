import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  GATHERED,
  androidLibrary,
  bundledPackages,
  crateChanges,
  fileText,
  gradleLibraries,
  inputs,
  lockedCrates,
  newestLibraries,
  report,
  reportedLibraries,
  androidCrates,
  crateAddress,
  withText,
} from './licenses.mjs';
import {
  ANDROID_LICENSES,
  LIVEKIT_SWIFT,
  OWN_FILES,
  PARTS,
  STANDARD_TEXTS,
} from './license-parts.mjs';
import { LIVEKIT } from './prepare-ios.mjs';
import {
  evaluate,
  fits,
  hasLicenseText,
  listedLicense,
  npmLicense,
  pack,
  packageFolder,
  problems,
  readNpmPackage,
  textFiles,
  tidy,
  unpack,
  webAddress,
} from '../web/licenses/packages.mjs';
import { LIST_FILE, buildList, licenses } from '../web/licenses/plugin.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const committed = JSON.parse(read(GATHERED));

/** A folder with `files`, for the length of a test. */
const folderWith = (t, files) => {
  const folder = mkdtempSync(join(tmpdir(), 'licenses-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
};
const MIT = 'Copyright (c) Someone\n\nPermission is hereby granted, free of charge, to any person';

test('the committed list is made from what the apps are built from now', () => {
  assert.deepEqual(
    committed.inputs,
    inputs(),
    `${GATHERED} is out of date: run npm run licenses and commit it`
  );
});

test('the committed list is whole, and every license in it fits', () => {
  const packages = unpack(committed);
  assert.equal(fileText(committed), read(GATHERED), 'written by the script');
  assert.equal(new Set(committed.texts).size, committed.texts.length, 'each text once');
  const used = new Set([
    ...committed.packages.flatMap((entry) => entry.texts),
    ...Object.values(committed.npmTexts).flatMap((entry) => entry.texts),
  ]);
  assert.equal(used.size, committed.texts.length, 'no text without a package');
  for (const entry of packages) {
    assert.ok(entry.name && entry.license && entry.in.length > 0, `${entry.name} is described`);
    assert.match(entry.source, /^https?:\/\//, `${entry.name} has a source`);
    assert.ok(entry.texts.every(Boolean), `${entry.name} has no empty text`);
  }
  // Google Play services, which Firebase Cloud Messaging needs on Android, are
  // known not to; they are listed once Gradle's report has been given.
  const known = ({ name }) => name.startsWith('com.google.android.gms:');
  assert.deepEqual(
    problems(packages).notFitting.filter((entry) => !known(entry)),
    []
  );
  // One of each kind, and the C libraries only a build script names.
  for (const name of [
    'matrix-sdk',
    'openssl-src',
    'sqlcipher-src',
    'Rust standard library',
    '@element-hq/element-call-embedded',
    'livekit-client',
    'com.google.firebase:firebase-messaging',
    'LiveKit Swift SDK',
    'livekit-ffi',
    'libvpx (in WebRTC)',
    'Cinny',
  ]) {
    assert.ok(
      packages.some((entry) => entry.name === name),
      `${name} is listed`
    );
  }
  assert.ok(!packages.some(({ name }) => /^dirac(-|$)/.test(name)), "not Dirac's own crates");
});

test("LiveKit's Swift package is listed as it is built into the iOS app", () => {
  assert.equal(LIVEKIT_SWIFT.revision, LIVEKIT.revision);
  const { pins } = JSON.parse(
    read('src-tauri/plugins/tauri-plugin-own-calls/ios/Package.resolved')
  );
  const pinned = ({ version, revision }) => ({ version, revision });
  assert.deepEqual(
    Object.fromEntries(pins.map(({ identity, state }) => [identity, pinned(state)])),
    {
      'livekit-ffi-xcframework': LIVEKIT_SWIFT.ffi,
      'webrtc-xcframework': LIVEKIT_SWIFT.webrtc,
    }
  );
  const library = unpack(committed).find(({ name }) => name === 'livekit-ffi');
  assert.equal(library.version, LIVEKIT_SWIFT.ffi.version, 'the source of that library');
});

test('a crate is linked on GitHub, else by its crates.io page', () => {
  const page = 'https://crates.io/crates/a';
  assert.equal(crateAddress('a', 'git+https://github.com/b/a.git'), 'https://github.com/b/a');
  assert.equal(crateAddress('a', 'https://git.example.org/b/a'), page);
  assert.equal(crateAddress('a', undefined), page);
});

test("the Android app's crates say whether Gradle's answer still holds", () => {
  const crate = (name, version, apps) => ({ kind: 'crate', name, version, in: apps });
  const before = [crate('a', '1.0.0', ['android']), crate('b', '1.0.0', ['ios'])];
  const other = [crate('c', '2.0.0', ['ios']), crate('a', '1.0.0', ['ios', 'android'])];
  assert.equal(androidCrates(before), androidCrates(other));
  assert.notEqual(androidCrates(before), androidCrates([crate('a', '1.0.1', ['android'])]));
});

test("every font, sound and picture of the web client is named, or Dirac's own", () => {
  const media = ['web/public', 'web/src', 'web/element-call'].flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true })
      .map((path) => `${folder}/${path.replaceAll('\\', '/')}`)
      .filter((path) => /\.(woff2?|ttf|otf|ogg|mp3|wav|png|jpe?g|gif|webp|svg|wasm)$/.test(path))
  );
  const named = PARTS.flatMap((part) => part.files ?? []);
  assert.deepEqual(
    media.filter((path) => !named.includes(path) && !OWN_FILES.test(path)),
    [],
    'name it in scripts/license-parts.mjs'
  );
  assert.deepEqual(
    named.filter((path) => !media.includes(path)),
    [],
    'no longer in the web client'
  );
});

test('a license expression is read, also as Cargo once wrote it', () => {
  for (const good of [
    'MIT',
    'MIT/Apache-2.0',
    'Apache-2.0 WITH LLVM-exception',
    '(MIT OR Apache-2.0) AND Unicode-3.0',
    'AGPL-3.0-or-later OR LicenseRef-Element-Commercial',
    'MPL-2.0+',
  ]) {
    assert.equal(fits(good), true, good);
  }
  for (const bad of [
    undefined,
    '',
    'GPL-2.0-only',
    'MIT AND LicenseRef-Android-SDK',
    'SEE LICENSE IN README.md',
    '(MIT',
    'MIT OR',
    'MIT Apache-2.0',
  ]) {
    assert.equal(fits(bad), false, String(bad));
  }
  assert.equal(evaluate('A OR B AND C', (id) => id !== 'C'), true, 'AND before OR');
  assert.equal(listedLicense('Apache-2.0 / MIT'), 'Apache-2.0 OR MIT');
  assert.equal(listedLicense('(MIT AND Zlib)'), 'MIT AND Zlib');
  assert.equal(listedLicense(null), undefined);
});

test('license files are found, and code or data with such a name is not', (t) => {
  const folder = folderWith(t, {
    'LICENSE-MIT': MIT,
    'NOTICE.txt': 'a notice',
    COPYING: 'x',
    'license.rs': 'code',
    'LICENSE.spdx': 'data',
    'licenses.json': '{}',
    'README.md': 'x',
    'third_party/fiat/LICENSE': 'x',
    'tests/LICENSE': 'x',
    'node_modules/other/LICENSE': 'x',
    'vendor/lib/COPYING': 'x',
  });
  assert.deepEqual(textFiles(folder, /^vendor\//), [
    'COPYING',
    'LICENSE-MIT',
    'NOTICE.txt',
    'third_party/fiat/LICENSE',
  ]);
  assert.equal(tidy('\uFEFFa  \r\n\r\nb\n\n'), 'a\n\nb');
  assert.equal(hasLicenseText([MIT]), true);
  assert.equal(hasLicenseText(['MIT OR Apache-2.0']), false, 'a name is no text');
});

test('an npm package is read, also one that points to its README', (t) => {
  const folder = folderWith(t, {
    'plain/package.json': JSON.stringify({
      name: 'plain',
      version: '1.0.0',
      licenses: [{ type: 'MIT' }, { type: 'ISC' }],
      repository: 'someone/plain',
    }),
    'plain/LICENSE': MIT,
    'pointing/package.json': JSON.stringify({
      name: '@vector-im/compound-web',
      version: '2.0.0',
      license: 'SEE LICENSE IN README.md',
    }),
    'pointing/README.md': 'Copyright (c) New Vector Ltd',
  });
  assert.deepEqual(readNpmPackage(join(folder, 'plain')), {
    name: 'plain',
    version: '1.0.0',
    license: 'MIT OR ISC',
    source: 'https://github.com/someone/plain',
    texts: [MIT],
  });
  const pointing = readNpmPackage(join(folder, 'pointing'));
  assert.equal(fits(pointing.license), true);
  assert.deepEqual(pointing.texts, ['Copyright (c) New Vector Ltd']);
  assert.equal(npmLicense({}), undefined);
});

test('a repository in any form gives a web address, and nothing else does', () => {
  for (const [given, address] of [
    ['git+https://github.com/a/b.git', 'https://github.com/a/b'],
    ['git@github.com:a/b.git', 'https://github.com/a/b'],
    ['git://github.com/a/b.git#main', 'https://github.com/a/b'],
    [{ url: 'github:a/b' }, 'https://github.com/a/b'],
    ['javascript:alert(1)', undefined],
    [undefined, undefined],
  ]) {
    assert.equal(webAddress(given), address);
  }
});

test("a bundled module's package is found, and the client's own files are none", (t) => {
  const folder = folderWith(t, {
    'package.json': '{"name":"repository","version":"1.0.0"}',
    'web/package.json': '{"name":"client","version":"1.0.0"}',
    'web/folds/package.json': '{"name":"folds","version":"1.0.0"}',
    'web/node_modules/a/package.json': '{"name":"a","version":"1.0.0"}',
    'web/node_modules/a/esm/package.json': '{"type":"module"}',
  });
  const web = join(folder, 'web');
  const of = (path) => packageFolder(join(folder, path), web);
  assert.equal(of('web/node_modules/a/esm/x.js?commonjs'), join(web, 'node_modules/a'));
  assert.equal(of('web/folds/dist/index.js'), join(web, 'folds'));
  assert.equal(of('web/src/index.tsx'), undefined);
  assert.equal(of('backend/x.js'), undefined);
  assert.equal(packageFolder('\0vite/preload-helper.js', web), undefined);
});

test('equal texts are stored once', () => {
  const packages = [
    { name: 'b', version: '1.10.0', texts: ['one', 'two'] },
    { name: 'b', version: '1.9.0', texts: ['two'] },
    { name: 'A', texts: ['two'] },
  ];
  const packed = pack(packages);
  assert.deepEqual(packed.texts, ['two', 'one']);
  assert.deepEqual(
    packed.packages.map((entry) => `${entry.name} ${entry.version} ${entry.texts}`),
    ['A undefined 0', 'b 1.9.0 0', 'b 1.10.0 1,0']
  );
  assert.deepEqual(unpack(packed)[2], packages[0]);
});

test("a missing text comes from the repository, else is the license's own, else is reported", async () => {
  const standard = async (id) => `text of ${id}`;
  const none = async () => [];
  const entry = { name: 'x', version: '1', license: 'MPL-2.0', texts: [] };
  assert.equal(
    await withText({ ...entry, texts: [MIT] }, none, standard).then((it) => it.from),
    undefined,
    'its own text stays'
  );
  assert.deepEqual(await withText(entry, async () => [MIT], standard), {
    ...entry,
    texts: [MIT],
    from: 'repository',
  });
  assert.deepEqual(await withText(entry, none, standard), {
    ...entry,
    texts: ['text of MPL-2.0'],
    from: 'standard',
  });
  // MIT's text names who holds the copyright: a template would be made up.
  const mit = { ...entry, license: 'MIT', texts: ['MIT'], in: [] };
  assert.deepEqual(await withText(mit, none, standard), mit);
  const said = report([mit, { ...mit, name: 'y', license: 'GPL-2.0-only', texts: [MIT] }]);
  assert.match(said, /1 without a license text:\n {2}x 1 \(MIT\)/);
  assert.match(said, /1 with a license that may not fit AGPL-3\.0-only:\n {2}y 1 \(GPL-2\.0-only\)/);
});

test('the crates of a lock file are those of a registry', () => {
  const lock = `[[package]]
name = "ours"
version = "1.0.0"
dependencies = [
 "serde",
]

[[package]]
name = "serde"
version = "1.0.2"
source = "registry+https://example.org/index"
checksum = "abc"
`;
  const crates = ['serde 1.0.2 registry+https://example.org/index abc'];
  assert.deepEqual(lockedCrates(lock), crates);
  assert.deepEqual(lockedCrates(lock.replaceAll('\n', '\r\n')), crates);
});

test('a crate that is new, gone or different is named', () => {
  const entry = { name: 'a', version: '1', license: 'MIT', in: ['web', 'desktop'], texts: ['t'] };
  const b = { ...entry, name: 'b' };
  assert.deepEqual(crateChanges([entry], [{ ...entry, in: ['desktop', 'web'] }]), []);
  assert.deepEqual(crateChanges([entry], [{ ...entry, texts: ['u'] }, b]), [
    'b 1 is missing',
    'a 1 is listed differently',
  ]);
  assert.deepEqual(crateChanges([entry, b], [entry]), ['b 1 is no longer shipped']);
});

test("Element Call's packages are read from the paths in its source maps", () => {
  const at = (path) => `../../node_modules/.pnpm/${path}`;
  assert.deepEqual(
    bundledPackages(
      [
        '../../src/main.tsx',
        at('loglevel@1.9.2/node_modules/loglevel/lib/loglevel.js'),
        at('@radix-ui+react-slot@1.3.3_@types+react@19.2.18_react@19.2.8/node_modules/@radix-ui/react-slot/dist/index.mjs'),
        at('sdk@https+++codeload.github.com+o+sdk+tar.gz+0123/node_modules/sdk/src/a.ts'),
        at('@vector-im+compound-web@10.5.0_@fontsource+inconsolata@5.3.0_@fontsource+inter@5.3.0_@t_84/node_modules/@vector-im/compound-web/a.js'),
      ],
      ['inter-latin-400-normal-x.woff2']
    ),
    [
      { name: 'loglevel', version: '1.9.2' },
      { name: '@radix-ui/react-slot', version: '1.3.3' },
      { name: 'sdk', url: 'https://codeload.github.com/o/sdk/tar.gz/0123' },
      { name: '@vector-im/compound-web', version: '10.5.0' },
      { name: '@fontsource/inter', version: '5.3.0' },
    ]
  );
});

test('the libraries of Gradle files are read, each in its newest version', () => {
  const app = gradleLibraries(`dependencies {
    implementation("androidx.core:core-ktx:1.9.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    implementation(project(":tauri-android"))
    implementation("com.android.tools.build:gradle:9.3.1")
    // implementation("not.this:one:1.0")
}`);
  assert.deepEqual(app, ['androidx.core:core-ktx:1.9.0']);
  const scripts = gradleLibraries(`const dependency = '    implementation("a.b:c:2.0.0")';
    \${configuration}("a.b:work:1.0")`);
  assert.deepEqual(scripts, ['a.b:c:2.0.0', 'a.b:work:1.0']);
  assert.deepEqual(newestLibraries([app, ['androidx.core:core-ktx:1.13.1'], scripts]), [
    'a.b:c:2.0.0',
    'a.b:work:1.0',
    'androidx.core:core-ktx:1.13.1',
  ]);
});

test("Gradle's report completes the Android libraries, in the versions it settled on", () => {
  const libraries = reportedLibraries(`universalReleaseRuntimeClasspath - Resolved configuration
+--- project :tauri-android
|    +--- androidx.core:core-ktx:1.9.0 -> 1.13.1
|    |    \\--- androidx.core:core:1.13.1
|    \\--- a.b:strict:{strictly 1.0} -> 1.0 (c)
+--- com.google.android.gms:play-services-basement:18.4.0 (*)
+--- a.b:managed -> 3.0
\\--- project :tauri-plugin-opener (*)

(*) - Indicates repeated occurrences
`);
  assert.deepEqual(libraries, [
    'a.b:managed:3.0',
    'a.b:strict:1.0',
    'androidx.core:core-ktx:1.13.1',
    'androidx.core:core:1.13.1',
    'com.google.android.gms:play-services-basement:18.4.0',
  ]);
  assert.throws(() => reportedLibraries('nothing'), /names no libraries/);
});

test('an Android library is under the license of its project, or under none that fits', async () => {
  const text = async (id) => id;
  const core = await androidLibrary('androidx.core:core:1.13.1', text);
  assert.deepEqual([core.name, core.version, core.license, core.texts], [
    'androidx.core:core',
    '1.13.1',
    'Apache-2.0',
    ['Apache-2.0'],
  ]);
  const play = await androidLibrary('com.google.android.gms:play-services-basement:18.4.0', text);
  const unknown = await androidLibrary('org.example:thing:1.0', text);
  assert.equal(problems([core, play, unknown]).notFitting.length, 2);
  const webrtc = await androidLibrary('io.github.webrtc-sdk:android-prefixed:150.1', text, text);
  assert.match(webrtc.texts[0], /^https:.*LICENSE$/);
  assert.equal(problems([webrtc]).notFitting.length, 0);
  for (const [, license, , address] of ANDROID_LICENSES) {
    assert.ok(license.startsWith('LicenseRef-') || license in STANDARD_TEXTS || address, license);
  }
});

test("a build lists the npm packages of its bundles, a worker's too, beside the committed ones", async (t) => {
  const require = createRequire(join(root, 'web/package.json'));
  const { build } = await import(pathToFileURL(require.resolve('vite')).href);
  const list = licenses();
  const page = '\0page';
  const worker = join(root, 'web/tests/licenses.worker.js');
  const warnings = t.mock.method(console, 'warn', () => undefined);
  const { output } = await build({
    configFile: false,
    root: join(root, 'web'),
    logLevel: 'silent',
    publicDir: false,
    plugins: [
      {
        name: 'test-modules',
        enforce: 'pre',
        resolveId: (id) => (id === 'page' ? page : undefined),
        load(id) {
          if (id === page) {
            return `import classNames from 'classnames'; import W from '${worker.replaceAll('\\', '/')}?worker';
              console.log(classNames, W);`;
          }
          return undefined;
        },
      },
      list.page(),
    ],
    worker: { format: 'es', plugins: () => [list.worker()] },
    build: { write: false, rolldownOptions: { input: 'page' } },
  });
  warnings.mock.restore();
  const file = output.find(({ fileName }) => fileName === LIST_FILE);
  const built = JSON.parse(file.source);
  const npm = built.packages
    .filter(({ kind, in: apps }) => kind === 'npm' && apps.includes('client'))
    .map(({ name }) => name);
  assert.deepEqual(npm, ['blurhash', 'classnames', 'emojibase-data']);
  assert.equal(built.packages.length, committed.packages.length + npm.length);
  assert.deepEqual(built.partial, committed.partial);
  // Blurhash brings no text: the committed file has one for it.
  assert.ok(hasLicenseText(unpack(built).find(({ name }) => name === 'blurhash').texts));
  assert.equal(buildList([]).packages.length, committed.packages.length);
});
