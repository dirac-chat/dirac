// Build-time guard of the rule that a person's name has one color wherever
// a room draws it (message, reply line, composer, pinned messages, search,
// Inbox, profile): the color `useNameColor` (src/app/hooks/useNameColor.ts)
// gives it, from the picture when "Name Colors from Profile Pictures" is on,
// else from the role. A name colored from the role's color, or from the
// picture's, without it is how one view ends up showing another color than
// the rest. `npm test --prefix web` (CI's Checks) runs it.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { webRoot } from './shownDataGuards.mjs';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

export const MESSAGE =
  "A name colored without useNameColor: it would differ from the same person's name elsewhere in the room. Color it with useNameColor or useMemberNameColor (src/app/hooks/useNameColor.ts).";

/** The modules that make the color, each with what it does. Nothing else may. */
export const NAME_COLOR_MODULES = {
  'src/app/hooks/useNameColor.ts': 'the one way a name is colored',
  'src/app/utils/nameColorRule.ts': "the rule: the picture's color, else the role's",
  'src/app/hooks/usePictureNameColor.ts': "reads a picture's color, for useNameColor",
  'src/app/hooks/usePowerTags.ts': "makes the role's color (useSenderLook), for useNameColor",
};

export const nameColorGuardConfig = {
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  rules: {
    'no-restricted-syntax': [
      'error',
      // The picture's color alone.
      { selector: 'CallExpression[callee.name="usePictureNameColor"]', message: MESSAGE },
      // The role's color alone: `look.color`, `senderLook?.color`,
      // `senderLook(userId).color`, `ctx.senderLook(userId).color`.
      {
        selector: 'MemberExpression[property.name="color"][object.name=/[Ll]ook$/]',
        message: MESSAGE,
      },
      {
        selector:
          'MemberExpression[property.name="color"][object.type="CallExpression"][object.callee.name=/[Ll]ook$/]',
        message: MESSAGE,
      },
      {
        selector:
          'MemberExpression[property.name="color"][object.type="CallExpression"][object.callee.property.name=/[Ll]ook$/]',
        message: MESSAGE,
      },
      {
        selector: 'MemberExpression[property.name="color"][object.property.name=/[Ll]ook$/]',
        message: MESSAGE,
      },
      // `const { color } = senderLook(userId)`.
      {
        selector:
          'VariableDeclarator[init.type="CallExpression"][init.callee.name=/[Ll]ook$/] > ObjectPattern > Property[key.name="color"]',
        message: MESSAGE,
      },
    ],
  },
};

/** Where the guard is broken, by file, with how many times. Nowhere. */
export const KNOWN = {};

let cachedLinter;
const linter = () => {
  cachedLinter ??= new ESLint({
    cwd: webRoot,
    useEslintrc: false,
    allowInlineConfig: false,
    overrideConfig: nameColorGuardConfig,
  });
  return cachedLinter;
};

const mayViolate = (text) => /usePictureNameColor|[Ll]ook\b/.test(text);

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
export const nameColorGuardText = async (code, filePath = 'src/guarded.tsx') => {
  const [result] = await linter().lintText(code, { filePath: path.join(webRoot, filePath) });
  return result.messages.map((message) => message.message);
};

/** Each file outside NAME_COLOR_MODULES that colors a name without useNameColor, with how often. */
export const nameColorGuardTree = async () => {
  const candidates = walk(path.join(webRoot, 'src'))
    .filter(
      (file) => !(path.relative(webRoot, file).split(path.sep).join('/') in NAME_COLOR_MODULES)
    )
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
