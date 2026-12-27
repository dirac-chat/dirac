// Build-time guard of the rule that every view of the client works the same
// (the apps' window, the web client, a browser tab of a Dirac server or of
// the desktop app, Android): feature code never asks which host it runs on.
// Only the modules in HOST_MODULES may: the transports, the bridge to the
// apps (utils/desktop.ts) and the one capability module (app/host/ways.ts),
// which answers HOW a thing is done on this host, never WHETHER it is. A
// branch anywhere else is how a feature ends up working in one view and not
// in another. `npm test --prefix web` (CI's Checks) runs it.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { webRoot } from './shownDataGuards.mjs';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

export const MESSAGE =
  'Feature code asks which host it runs on. Ask app/host/ways.ts HOW to do it here instead, and make it work the same in every view (AGENTS.md, "Every view").';

/** Every way the client tells one host from another. */
export const HOST_TESTS = [
  'serverHostAvailable',
  'desktopTabHost',
  'nativeHostAvailable',
  'isTauri',
  'isTauriApp',
  'isDesktopApp',
  'shellNotifications',
  'androidNotifications',
  'isShareTargetAvailable',
  'isMeteredSignalAvailable',
];

/**
 * The modules that may tell hosts apart, each with what it does with it.
 * Nothing else may.
 */
export const HOST_MODULES = {
  'src/backend/serverHost.ts': 'reads the mark a Dirac server or the desktop app puts in the page',
  'src/backend/tauriTransport.ts': "the apps' transport",
  'src/backend/serverTransport.ts': "a Dirac server's and the desktop tabs' transport",
  'src/backend/webTransport.ts': "the web client's transport",
  'src/backend/pageStorage.ts': "puts the app's storage in the page's place where the app keeps it",
  'src/app/utils/desktop.ts': "the bridge to the apps' own commands",
  'src/app/host/ways.ts': 'how each thing is done on this host',
  // The bridges to what only an app's own process does, each beside the way
  // every other view has the same result:
  'src/app/utils/nativeSave.ts':
    'the apps save a file where the user picks without the page holding it; a browser downloads it (useMediaDownload)',
  'src/app/utils/captureGrant.ts':
    "the apps' shell grants camera, microphone and screen for each use; a browser asks the user itself",
  'src/app/utils/shellAppearance.ts':
    "the desktop window's frame follows the theme; a browser tab's frame is the browser's",
  'src/app/state/updateCarry.ts':
    'the app restarts itself with what the page carries over; a page reloads with it in its session',
  'src/boot.ts': 'takes what the app carried over its restart; a reload finds it in the session',
  'src/questionWindow.tsx':
    "the page of the desktop app's small window, which only that app opens; every other view asks in AppQuestions",
  'src/app/utils/media/mediaClient.ts':
    "media comes from the backend under the app's own scheme, or a Dirac server's or the desktop app's /_dirac/media/, or through the web client's service worker",
  'src/app/state/storageCopy.ts':
    "Android may wipe the webview's storage, so the Android app keeps a copy; a browser keeps its own",
  'src/app/state/outbox/journalStore.ts':
    "the window's outbox journal in the app's encrypted store; any other page's in its browser's database",
  'src/app/utils/connectivity.ts': "Android's network signal (LIMITS in app/host/ways.ts)",
  'src/backend/sharedCopy.ts':
    'the app changes its own copy of a file shared to it, which the page never holds; any other file the page changes itself (withoutPlace)',
  'src/app/utils/shareTarget.ts': "Android's share sheet (LIMITS in app/host/ways.ts)",
  'src/app/utils/shellCall.ts':
    'the Android app keeps a call going off the screen and says where its sound goes (keepsCalls in app/host/ways.ts); a browser does both itself',
  'src/app/utils/shellOwnCall.ts':
    "Dirac's own calls, whose media the Android app's native part has, in test builds that ask for them (DIRAC_CALLS)",
  'src/app/utils/nativeNotifications.ts':
    "Android's and iOS's notifications, which show without the page (notifiesNatively in app/host/ways.ts)",
};

const names = HOST_TESTS.join('|');

export const hostGuardConfig = {
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  rules: {
    'no-restricted-syntax': [
      'error',
      { selector: `CallExpression[callee.name=/^(${names})$/]`, message: MESSAGE },
      { selector: `CallExpression[callee.property.name=/^(${names})$/]`, message: MESSAGE },
      { selector: 'MemberExpression[property.name=/^__TAURI(_INTERNALS)?__$/]', message: MESSAGE },
      { selector: 'Property[key.name=/^__TAURI(_INTERNALS)?__$/]', message: MESSAGE },
      { selector: 'Literal[value=/^__TAURI(_INTERNALS)?__$/]', message: MESSAGE },
      { selector: 'Literal[value=/dirac-host(?!-)/]', message: MESSAGE },
      { selector: 'TemplateElement[value.raw=/dirac-host(?!-)/]', message: MESSAGE },
      // A command of the apps' own is a thing only their window does.
      { selector: 'ImportDeclaration[source.value=/^@tauri-apps/]', message: MESSAGE },
      { selector: 'ImportExpression[source.value=/^@tauri-apps/]', message: MESSAGE },
    ],
  },
};

/**
 * Where the guard is broken, by file, with how many times. Nothing is: every
 * host test is behind app/host/ways.ts, and none may be added here.
 */
export const KNOWN = {};

let cachedLinter;
const linter = () => {
  cachedLinter ??= new ESLint({
    cwd: webRoot,
    useEslintrc: false,
    allowInlineConfig: false,
    overrideConfig: hostGuardConfig,
  });
  return cachedLinter;
};

const mayViolate = (text) =>
  new RegExp(`\\b(${names})\\s*\\(|__TAURI|dirac-host|@tauri-apps/`).test(text);

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (
      entry.isFile() &&
      /\.(?:ts|tsx)$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name)
    )
      out.push(full);
  }
  return out;
};

/** What the guard says of some code. */
export const hostGuardText = async (code, filePath = 'src/guarded.tsx') => {
  const [result] = await linter().lintText(code, { filePath: path.join(webRoot, filePath) });
  return result.messages.map((message) => message.message);
};

/** Each file outside HOST_MODULES that tells hosts apart, with how often. */
export const hostGuardTree = async () => {
  const candidates = walk(path.join(webRoot, 'src'))
    .filter((file) => !(path.relative(webRoot, file).split(path.sep).join('/') in HOST_MODULES))
    .filter((file) => mayViolate(readFileSync(file, 'utf8')));
  const results = candidates.length > 0 ? await linter().lintFiles(candidates) : [];
  const found = {};
  results.forEach((result) => {
    if (result.messages.length === 0) return;
    found[path.relative(webRoot, result.filePath).split(path.sep).join('/')] =
      result.messages.length;
  });
  return found;
};
