// Build-time guard of who may open a sheet at the bottom of the window: on a
// computer nothing slides up from there. `DrawerOrModal` decides for every
// dialog and view, `PopOut` for every menu; what opens a sheet without them
// has to decide itself, and is named here with how. `npm test --prefix web`
// (CI's Checks) runs it.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { webRoot } from './shownDataGuards.mjs';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

export const MESSAGE =
  'This slides up from the bottom of a wide window too. Use DrawerOrModal for a view or a dialog, and PopOut for a menu.';

/** The files that open a sheet themselves, each with what tells it when. */
export const SHEET_MODULES = {
  'src/app/components/drawer/DrawerOrModal.tsx': 'decides for every dialog and view',
  'src/app/components/mobile-action-menu/MobileActionMenu.tsx': 'the sheet of a menu',
  'src/app/components/popout/PopOut.tsx': 'decides for every menu (useMenuInDrawer)',
  'src/app/features/person-card/PersonCardRenderer.tsx':
    'a card beside what opened it, or a sheet (useMenuInDrawer)',
  'src/app/features/room/RoomInputAddButton.tsx': "a menu there is only in a phone's width",
  'src/app/pages/client/sidebar/CreateTab.tsx': 'a menu of the rail (useMenuInDrawer)',
  'src/app/pages/client/sidebar/HomeTab.tsx': 'a menu of the rail (useMenuInDrawer)',
  'src/app/pages/client/sidebar/OtherAccountTiles.tsx': 'a menu of the rail (useMenuInDrawer)',
  'src/app/pages/client/sidebar/SpaceTabs.tsx': 'a menu of the rail (useMenuInDrawer)',
};

export const sheetGuardConfig = {
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  rules: {
    'no-restricted-syntax': [
      'error',
      { selector: 'JSXOpeningElement[name.name=/^(Drawer|MobileActionMenu)$/]', message: MESSAGE },
      { selector: "JSXOpeningElement[name.object.name='Vaul']", message: MESSAGE },
      { selector: "ImportDeclaration[source.value='vaul']", message: MESSAGE },
    ],
  },
};

let cachedLinter;
const linter = () => {
  cachedLinter ??= new ESLint({
    cwd: webRoot,
    useEslintrc: false,
    allowInlineConfig: false,
    overrideConfig: sheetGuardConfig,
  });
  return cachedLinter;
};

/** The sheet itself. */
const SHEET = 'src/app/components/drawer/Drawer.tsx';

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
};

const nameOf = (file) => path.relative(webRoot, file).split(path.sep).join('/');

/** What the guard says of some code. */
export const sheetGuardText = async (code) => {
  const [result] = await linter().lintText(code, {
    filePath: path.join(webRoot, 'src/guarded.tsx'),
  });
  return result.messages.map((message) => message.message);
};

/** Every file that opens a sheet itself. */
export const sheetGuardTree = async () => {
  const candidates = walk(path.join(webRoot, 'src'))
    .filter((file) => nameOf(file) !== SHEET)
    .filter((file) => /<(Drawer|MobileActionMenu)\b|vaul/.test(readFileSync(file, 'utf8')));
  const results = candidates.length > 0 ? await linter().lintFiles(candidates) : [];
  return results.filter(({ messages }) => messages.length > 0).map((one) => nameOf(one.filePath));
};
