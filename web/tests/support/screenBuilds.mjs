// Builds the app-screens page (`tests/app-screens.html`) of the two versions
// that the screen comparison sets side by side, and serves both.
//
// A version is a commit, the folder of a checkout, or the folder of a page
// built before. Each is built from its own app and its own dependencies, with
// the test page of this checkout: what differs then is the app. Everything
// is written below `web/tmp/screens/`, which git ignores.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { headersOf, listen } from './harnessBuild.mjs';

const run = promisify(execFile);

export const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = path.dirname(WEB);
export const WORK = path.join(WEB, 'tmp/screens');
const PAGE = 'tests/app-screens.html';
/** How many builds of commits are kept for the next comparison. */
const KEPT_BUILDS = 6;

const isFile = (file) => fs.existsSync(file) && fs.statSync(file).isFile();
const windows = process.platform === 'win32';

/** A folder's files as one value, by their names and contents. */
const hashOf = (folder, matches = (/** @type {string} */ _name) => true) => {
  const hash = createHash('sha256');
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir, { withFileTypes: true })
      .sort((one, other) => (one.name < other.name ? -1 : 1))
      .forEach((entry) => {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile() && matches(entry.name)) {
          hash.update(path.relative(folder, file)).update('\0').update(fs.readFileSync(file));
        }
      });
  };
  walk(folder);
  return hash.digest('hex').slice(0, 16);
};

/** What decides which packages are installed; a release changes only its own number. */
const dependenciesOf = (web) => {
  const lock = JSON.parse(fs.readFileSync(path.join(web, 'package-lock.json'), 'utf8'));
  delete lock.version;
  delete lock.packages[''].version;
  return JSON.stringify(lock) + hashOf(path.join(web, 'patches'));
};

/**
 * Gives a copy of the app the packages it is built with: those of
 * `installed`, one of the checkouts, when they are the ones it asks for, with
 * its own `folds`, which is part of the repository.
 */
const linkPackages = async (stage, installed, log) => {
  if (dependenciesOf(stage) !== dependenciesOf(installed)) {
    log('  its dependencies differ: installing them');
    await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: stage, shell: windows });
    return;
  }
  const from = path.join(installed, 'node_modules');
  const to = path.join(stage, 'node_modules');
  fs.mkdirSync(to);
  fs.readdirSync(from)
    .filter((name) => name !== 'folds')
    .forEach((name) => {
      const target = path.join(from, name);
      const directory = fs.statSync(target).isDirectory();
      // A junction needs no rights of an administrator on Windows.
      if (directory) fs.symlinkSync(target, path.join(to, name), 'junction');
      else fs.copyFileSync(target, path.join(to, name));
    });
  fs.symlinkSync(path.join(stage, 'folds'), path.join(to, 'folds'), 'junction');
  const own = path.join(installed, 'folds/node_modules');
  if (fs.existsSync(own)) fs.symlinkSync(own, path.join(stage, 'folds/node_modules'), 'junction');
};

/** Builds the page of the app in `web` into `folder`. */
const buildPage = async (web, folder) => {
  fs.rmSync(folder, { recursive: true, force: true });
  try {
    await run(process.execPath, ['tests/support/harnessBuild.mjs', folder, PAGE], {
      cwd: web,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw new Error(`The test page could not be built in ${web}:\n${error.stderr || error}`);
  }
};

/** Puts the test page of this checkout in place of a copy's own. */
const bringTests = (stage) => {
  fs.rmSync(path.join(stage, 'tests'), { recursive: true, force: true });
  fs.cpSync(path.join(WEB, 'tests'), path.join(stage, 'tests'), { recursive: true });
};

const makeStage = (name) => {
  const folder = path.join(WORK, 'stages', name);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  return folder;
};

/** A copy of the app in `web`, to build with this checkout's test page or to change. */
export const copyApp = async (web, name, log = () => undefined) => {
  const stage = makeStage(name);
  const left = new Set(['node_modules', 'tmp', 'dist', 'perf', 'backend-pkg', 'tests']);
  fs.readdirSync(web)
    .filter((name) => !left.has(name))
    .forEach((name) =>
      fs.cpSync(path.join(web, name), path.join(stage, name), {
        recursive: true,
        filter: (file) => path.basename(file) !== 'node_modules',
      })
    );
  bringTests(stage);
  const installed = fs.existsSync(path.join(web, 'node_modules')) ? web : WEB;
  await linkPackages(stage, installed, log);
  return stage;
};

const commitOf = async (ref) => {
  try {
    const { stdout } = await run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: ROOT,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
};

const buildCommit = async (commit, log) => {
  const builds = path.join(WORK, 'builds');
  const page = hashOf(path.join(WEB, 'tests/support'), (name) => !name.includes('.test.'));
  const folder = path.join(builds, `${commit.slice(0, 12)}-${page}`);
  if (isFile(path.join(folder, PAGE))) {
    fs.utimesSync(folder, new Date(), new Date());
    return folder;
  }
  const stage = makeStage(commit.slice(0, 12));
  const tar = `${stage}.tar`;
  await run('git', ['archive', '--format=tar', '-o', tar, `${commit}:web`], { cwd: ROOT });
  await run('tar', ['-xf', path.basename(tar), '-C', path.basename(stage)], {
    cwd: path.dirname(stage),
  });
  fs.rmSync(tar);
  bringTests(stage);
  await linkPackages(stage, WEB, log);
  await buildPage(stage, folder);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.readdirSync(builds)
    .map((name) => path.join(builds, name))
    .sort((one, other) => fs.statSync(other).mtimeMs - fs.statSync(one).mtimeMs)
    .slice(KEPT_BUILDS)
    .forEach((old) => fs.rmSync(old, { recursive: true, force: true }));
  return folder;
};

/**
 * The folder with the built page of a version, and what to call it. `side`
 * keeps the two builds of a comparison apart.
 */
export const buildVersion = async (version, side, log = () => undefined) => {
  const folder = path.resolve(version);
  if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) {
    if (isFile(path.join(folder, PAGE)) && !fs.existsSync(path.join(folder, 'src'))) {
      return { folder, name: `the build in ${version}` };
    }
    const web = isFile(path.join(folder, 'web/package.json')) ? path.join(folder, 'web') : folder;
    if (!isFile(path.join(web, 'package.json'))) throw new Error(`No app and no build: ${version}`);
    const built = path.join(WORK, side);
    if (fs.realpathSync(web) === fs.realpathSync(WEB)) {
      await buildPage(WEB, built);
      return { folder: built, name: 'the files of this checkout' };
    }
    const stage = await copyApp(web, side, log);
    await buildPage(stage, built);
    fs.rmSync(stage, { recursive: true, force: true });
    return { folder: built, name: `the files in ${version}` };
  }
  const commit = await commitOf(version);
  if (!commit) throw new Error(`Neither a commit nor a folder: ${version}`);
  const { stdout } = await run('git', ['log', '-1', '--format=%h %s', commit], { cwd: ROOT });
  return { folder: await buildCommit(commit, log), name: `${version} (${stdout.trim()})` };
};

/** Builds a copy that `copyApp` made. */
export const buildCopy = async (stage, name) => {
  const folder = path.join(WORK, 'copies', name);
  await buildPage(stage, folder);
  return folder;
};

/**
 * Serves several builds at one address; which one a page gets is said by its
 * cookie `screens-build`, so that nothing in the page tells them apart.
 */
export const serveBuilds = async (folders) => {
  const files = new Map();
  const { port, close } = await listen(0, (name, request) => {
    const [, build] = request.headers.cookie?.match(/screens-build=(\w+)/) ?? [];
    const folder = folders[build];
    const file = folder && path.join(folder, name);
    if (!file?.startsWith(folder + path.sep)) return undefined;
    if (!files.has(file)) files.set(file, isFile(file) ? fs.readFileSync(file) : undefined);
    const body = files.get(file);
    return body && { headers: headersOf(name), body };
  });
  return { origin: `http://localhost:${port}`, close };
};
