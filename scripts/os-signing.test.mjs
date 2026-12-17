import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertSameProgram, contentHash, CREDENTIALS, isSigned, plan, windowsConfig, windowsDone, windowsFile,
  windowsHook, WINDOWS_FILES,
} from './os-signing.mjs';

const script = fileURLToPath(new URL('./os-signing.mjs', import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-signing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The headers of a Windows program, 64-bit like the app or 32-bit like NSIS' own.
function program(body, { wide = true } = {}) {
  const file = Buffer.alloc(0x200 + body.length);
  file.writeUInt16LE(0x5a4d, 0);
  file.writeUInt32LE(0x80, 0x3c);
  file.writeUInt32LE(0x4550, 0x80);
  file.writeUInt16LE(wide ? 0x20b : 0x10b, 0x98);
  file.write(body, 0x200);
  return file;
}

// What signing does to a program: pads it, sets the checksum, appends the certificates.
function signed(file, { wide = true } = {}) {
  const padded = Buffer.concat([file, Buffer.alloc((8 - (file.length % 8)) % 8)]);
  const certificates = Buffer.from('certificates----');
  const directory = 0x98 + (wide ? 112 : 96) + 32;
  padded.writeUInt32LE(0x1234, 0x98 + 64);
  padded.writeUInt32LE(padded.length, directory);
  padded.writeUInt32LE(certificates.length, directory + 4);
  return Buffer.concat([padded, certificates]);
}

const all = (names) => Object.fromEntries(names.map((name) => [name, 'set']));

test('each system is signed only with all of its credentials, and half a set is refused', () => {
  assert.deepEqual(plan({}), { windows: false, macos: false });
  // An unset secret reaches the workflow as an empty variable.
  assert.deepEqual(plan(Object.fromEntries(Object.values(CREDENTIALS).flat().map((name) => [name, '']))), { windows: false, macos: false });
  assert.deepEqual(plan(all(CREDENTIALS.windows)), { windows: true, macos: false });
  assert.deepEqual(plan(all(CREDENTIALS.macos)), { windows: false, macos: true });
  for (const [system, names] of Object.entries(CREDENTIALS)) {
    for (const name of names) {
      assert.throws(() => plan({ ...all(names), [name]: '' }), new RegExp(`${system} signing is only partly set up: ${name} not set`));
    }
  }
});

test('the plan names no value and gives the workflow its two answers', (t) => {
  const output = join(scratch(t), 'output');
  const run = (env) => spawnSync(process.execPath, [script, 'plan'], { encoding: 'utf8', env: { GITHUB_OUTPUT: output, ...env } });
  const off = run({});
  assert.equal(off.status, 0, off.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'windows-signing=false\nmacos-signing=false\n');
  const half = run({ SIGNPATH_API_TOKEN: 'sekrit' });
  assert.equal(half.status, 1);
  assert.match(half.stderr, /^::error::windows signing is only partly set up: SIGNPATH_ORGANIZATION_ID not set\n$/);
  assert.doesNotMatch(half.stdout + half.stderr, /sekrit/);
});

test('a signed program is recognized as the one that was built, and a changed one is not', () => {
  for (const wide of [true, false]) {
    for (const body of ['', 'a', 'seven by', 'a longer body']) {
      const built = program(body, { wide });
      assertSameProgram(built, signed(built, { wide }), 'Dirac.exe');
      assert.equal(isSigned(built), false);
    }
  }
  const built = program('what was built');
  assert.throws(() => assertSameProgram(built, signed(program('something else')), 'Dirac.exe'), /the signed Dirac\.exe is not the file that was built/);
  assert.throws(() => assertSameProgram(built, built, 'Dirac.exe'), /came back without a signature/);
  assert.throws(() => assertSameProgram(signed(built), signed(built), 'Dirac.exe'), /was signed already/);
  const trailing = Buffer.concat([signed(built), Buffer.from('more')]);
  assert.throws(() => assertSameProgram(built, trailing, 'Dirac.exe'), /the signature is not at the end/);
  for (const file of [Buffer.alloc(0), Buffer.from('MZ'), Buffer.alloc(1024), program('').subarray(0, 0x100)]) {
    assert.throws(() => contentHash(file), /not a Windows program/);
  }
});

test("only Dirac's own programs are signed", () => {
  for (const [path, name] of [
    ['D:\\a\\dirac\\src-tauri\\target\\release\\Dirac.exe', 'Dirac.exe'],
    ['/build/Dirac.exe', 'Dirac.exe'],
    ['D:\\a\\dirac\\src-tauri\\target\\release\\dirac-thumbnails.exe', 'dirac-thumbnails.exe'],
    ['C:\\Users\\runner\\AppData\\Local\\Temp\\nst1A2B.tmp', 'uninstall.exe'],
    ['/tmp/makensisAbCdEf', 'uninstall.exe'],
    ['D:\\out\\Plugins\\x86-unicode\\System.dll', undefined],
    ['D:\\out\\Plugins\\x86-unicode\\additional\\nsis_tauri_utils.dll', undefined],
    ['D:\\bundle\\nsis\\Dirac_2.0.0-rc.1_x64-setup.exe', undefined],
  ]) assert.equal(windowsFile(path), name, path);
  // A program nobody listed is not taken for the uninstaller.
  assert.throws(() => windowsFile('D:\\a\\dirac\\src-tauri\\target\\release\\dirac-new.exe'),
    /dirac-new\.exe would go into the installer unsigned/);
});

test('every program of the Windows app is listed for signing', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const programs = [...read('src-tauri/Cargo.toml').matchAll(/^\[\[bin\]\]\nname = "([^"]+)"/gm)].map(([, name]) => `${name}.exe`);
  assert.deepEqual([`${JSON.parse(read('src-tauri/tauri.conf.json')).mainBinaryName}.exe`, ...programs, 'uninstall.exe'], WINDOWS_FILES);
  const installed = read('scripts/check-windows-install.ps1').match(/^foreach \(\$name in (.+)\) \{$/m)[1];
  assert.deepEqual([...installed.matchAll(/'([^']+)'/g)].map(([, name]) => name), WINDOWS_FILES);
  const checked = read('.github/workflows/release.yml').matchAll(/"\$env:RUNNER_TEMP\/signed-app\/([^"]+)"/g);
  assert.deepEqual([...checked].map(([, name]) => name), WINDOWS_FILES);
});

test('both passes over the installer: copy the files out, then put the signed ones in', (t) => {
  const dir = scratch(t);
  const [unsigned, returned] = ['unsigned', 'returned'].map((name) => join(dir, name));
  const app = join(dir, 'Dirac.exe');
  const worker = join(dir, 'dirac-thumbnails.exe');
  const updater = join(dir, 'dirac-update.exe');
  const uninstaller = join(dir, 'nst1.tmp');
  const plugin = join(dir, 'System.dll');
  const reset = () => {
    writeFileSync(app, program('the app'));
    writeFileSync(worker, program('the worker'));
    writeFileSync(updater, program('the update window'));
    writeFileSync(uninstaller, program('the uninstaller', { wide: false }));
    writeFileSync(plugin, 'plugin');
  };
  reset();
  for (const path of [app, worker, updater, plugin]) windowsHook('collect', unsigned, path);
  assert.throws(() => windowsDone('collect', unsigned), /uninstall\.exe not handed over for signing/);
  windowsHook('collect', unsigned, uninstaller);
  windowsDone('collect', unsigned);
  assert.deepEqual(readdirSync(unsigned).sort(), ['Dirac.exe', 'dirac-thumbnails.exe', 'dirac-update.exe', 'uninstall.exe']);
  assert.deepEqual(readFileSync(app), program('the app'));

  mkdirSync(returned);
  writeFileSync(join(returned, 'Dirac.exe'), signed(program('the app')));
  writeFileSync(join(returned, 'dirac-thumbnails.exe'), signed(program('the worker')));
  writeFileSync(join(returned, 'dirac-update.exe'), signed(program('the update window')));
  writeFileSync(join(returned, 'uninstall.exe'), signed(program('another uninstaller', { wide: false }), { wide: false }));
  reset();
  for (const path of [app, worker, updater, plugin]) windowsHook('apply', returned, path);
  assert.deepEqual(readFileSync(app), signed(program('the app')));
  assert.deepEqual(readFileSync(worker), signed(program('the worker')));
  assert.deepEqual(readFileSync(updater), signed(program('the update window')));
  assert.equal(readFileSync(plugin, 'utf8'), 'plugin');
  assert.throws(() => windowsHook('apply', returned, uninstaller), /the signed uninstall\.exe is not the file that was built/);
  assert.throws(() => windowsDone('apply', returned), /uninstall\.exe went into the installer unsigned/);
  writeFileSync(join(returned, 'uninstall.exe'), signed(program('the uninstaller', { wide: false }), { wide: false }));
  windowsHook('apply', returned, uninstaller);
  windowsDone('apply', returned);
});

test("Tauri's sign command is the hook, with absolute paths makensis can use", (t) => {
  const dir = scratch(t);
  const { cmd, args } = windowsConfig('apply', dir).bundle.windows.signCommand;
  assert.equal(cmd, 'node');
  assert.deepEqual(args.slice(1, 3), ['windows-hook', 'apply']);
  assert.equal(args.at(-1), '%1');
  for (const path of [args[0], args[3]]) assert.match(path, /^(\/|[A-Z]:\/)[^\\"]*$/);

  const config = join(dir, 'signing.conf.json');
  const run = (...command) => spawnSync(process.execPath, [script, ...command], { encoding: 'utf8' });
  assert.equal(run('windows-config', 'collect', join(dir, 'files'), config).status, 0);
  const command = JSON.parse(readFileSync(config, 'utf8')).bundle.windows.signCommand.args;
  const app = join(dir, 'Dirac.exe');
  writeFileSync(app, program('the app'));
  execFileSync(process.execPath, command.map((arg) => (arg === '%1' ? app : arg)));
  assert.deepEqual(readFileSync(join(dir, 'files/Dirac.exe')), program('the app'));
  assert.equal(run('windows-done', 'collect', join(dir, 'files')).status, 1);
  assert.equal(run('windows-hook', 'sign', dir, app).status, 1);
  assert.equal(run().status, 1);
});

test("SignPath's rules cover the files the workflow sends and hold them to Dirac's name and version", () => {
  const rules = (name) => readFileSync(new URL(`../.signpath/${name}.xml`, import.meta.url), 'utf8');
  for (const [name, files] of [['app', WINDOWS_FILES], ['setup', ['Dirac_x64-setup.exe']]]) {
    const text = rules(name);
    assert.deepEqual([...text.matchAll(/ path="([^"]+)"/g)].map(([, path]) => path), files);
    assert.equal(text.match(/product-name="Dirac" product-version="\$\{version\}"/g).length, 1);
    assert.equal(text.match(/<authenticode-sign /g).length, 1);
  }
});

// scripts/notarize-macos.sh against stand-ins for Apple's tools.
function notarize(t, { status = 'Accepted', refuse = '', flags = '0x10000(runtime)', timestamp = true, entitlements = 'com.apple.security.device.camera com.apple.security.device.audio-input', archive } = {}) {
  const dir = scratch(t);
  const [bin, bundle, image] = ['bin', 'bundle', 'image'].map((name) => join(dir, name));
  const log = join(dir, 'log');
  for (const path of [bin, join(bundle, 'dmg'), join(bundle, 'macos'), join(image, 'Dirac.app')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(image, 'Dirac.app/app'), 'app');
  writeFileSync(join(bundle, 'dmg/Dirac_2.0.0_universal.dmg'), 'disk image');
  const tarPath = join(bundle, 'macos/Dirac.app.tar.gz');
  if (archive) copyFileSync(archive, tarPath);
  else execFileSync('tar', ['-czf', tarPath, '-C', image, 'Dirac.app']);
  const tool = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" | tr '\\n' ' ' >> "${log}"; echo >> "${log}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool('xcrun', `case "$*" in
  'notarytool submit '*) echo '{"id":"request-1","status":"${status}"}' ;;
  'notarytool log '*) echo "Apple's reasons" ;;
  *"${refuse || 'nothing is refused'}"*) exit 65 ;;
esac`);
  tool('codesign', `case "$*" in
  *--verify*) [[ "$*" != *"${refuse || 'nothing is refused'}"* ]] ;;
  *--entitlements*) echo '${entitlements}' ;;
  *) { echo 'CodeDirectory v=20500 size=1 flags=${flags} hashes=1'; ${timestamp ? "echo 'Timestamp=1 Jan 2026'" : ':'}; } >&2 ;;
esac`);
  tool('hdiutil', `if [ "$1" = attach ]; then while [ "$1" != -mountpoint ]; do shift; done; cp -R "${image}/." "$2"; fi`);
  const result = spawnSync('bash', [fileURLToPath(new URL('./notarize-macos.sh', import.meta.url)), bundle], {
    encoding: 'utf8',
    env: {
      PATH: [bin, process.env.PATH].join(delimiter), TMPDIR: dir,
      TEAM_ID: 'TEAM123456', NOTARY_KEY: 'private key', NOTARY_KEY_ID: 'KEY1', NOTARY_ISSUER: 'issuer',
    },
  });
  return { ...result, log: readFileSync(log, 'utf8'), left: readdirSync(dir).filter((name) => !['bin', 'bundle', 'image', 'log'].includes(name)) };
}

test('the disk image is notarized and the app checked in both Mac downloads', { skip: process.platform === 'win32' }, (t) => {
  const run = notarize(t);
  assert.equal(run.status, 0, run.stderr);
  const lines = run.log.split('\n');
  assert.match(lines[0], /^xcrun notarytool submit .*\.dmg --wait .*--key \S+ --key-id KEY1 --issuer issuer/);
  assert.match(lines[1], /^xcrun stapler staple .*\.dmg/);
  assert.equal(lines.filter((line) => /^codesign --verify --deep --strict .*identifier "chat\.dirac" and anchor apple generic.*subject\.OU\] = "TEAM123456"/.test(line)).length, 2);
  assert.equal(lines.filter((line) => /^xcrun stapler validate .*Dirac\.app/.test(line)).length, 2);
  assert.match(run.log, /^hdiutil detach /m);
  assert.doesNotMatch(run.log + run.stdout + run.stderr, /private key/);
  // The notary's key is gone with the rest of the work folder.
  assert.deepEqual(run.left, []);
});

test('a Mac release that Apple or macOS would refuse stops there', { skip: process.platform === 'win32' }, (t) => {
  const shared = scratch(t);
  mkdirSync(join(shared, 'Dirac.app'), { recursive: true });
  writeFileSync(join(shared, 'Dirac.app/app'), 'app');
  const archive = join(shared, 'Dirac.app.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', shared, 'Dirac.app']);
  for (const [options, message] of [
    [{ status: 'Invalid' }, /Apple did not notarize the disk image/],
    [{ refuse: '/disk/Dirac.app' }, /The app in the disk image is not signed with the Developer ID of TEAM123456/],
    [{ refuse: '/archive/Dirac.app' }, /The app in the updater's archive is not signed/],
    [{ refuse: 'stapler staple' }, /^$/],
    [{ refuse: 'stapler validate' }, /^$/],
    [{ flags: '0x2(adhoc)' }, /lacks the hardened runtime/],
    [{ timestamp: false }, /has no timestamp/],
    [{ entitlements: 'com.apple.security.device.camera' }, /lacks com\.apple\.security\.device\.audio-input/],
  ]) {
    const run = notarize(t, { ...options, archive });
    assert.notEqual(run.status, 0, JSON.stringify(options));
    assert.match(run.stderr.trim(), message);
    if (options.status === 'Invalid') assert.ok(run.stdout.includes("Apple's reasons"));
    assert.deepEqual(run.left, []);
  }
});
