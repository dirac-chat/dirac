// Build-time guards of the rule in AGENTS.md, "Shown data": patterns that
// take what is on screen away because its data was read again. `npm test
// --prefix web` (CI's Checks) lints the web client with these rules alone;
// the full ESLint setup is not part of CI.
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { ESLint } = require('eslint');

export const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const MESSAGES = {
  emptiedOnError:
    'A failed read empties the list it showed. Keep the last answer and show the error beside it (AGENTS.md, "Shown data").',
  stateInMemo:
    'State set inside useMemo: a render that clears or replaces what is shown. Derive the value, or keep it until the next answer (AGENTS.md, "Shown data").',
  directQuery:
    'A read on react-query outside useKeptRead: use useKeptRead({ view, revision, read }), which keeps the last answer of the view while it reads again (AGENTS.md, "Shown data").',
  roomAddress:
    'A room opened without navigateRoom (useRoomNavigate): within the open room it takes the search beside it away. Use navigateRoom, which keeps it (AGENTS.md, "Shown data").',
};

/** Where an address is gone to. */
const ROOM_OPENED = [
  'CallExpression[callee.name="navigate"]',
  'JSXOpeningElement[name.name="Navigate"]',
];

/** The rules, alone, for the parser the web client uses. */
export const guardConfig = {
  parser: '@typescript-eslint/parser',
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  rules: {
    'no-restricted-syntax': [
      'error',
      {
        // `.catch(() => setRows([]))`: an error replaces the shown list with
        // an empty one.
        selector:
          'CallExpression[callee.property.name="catch"] > :function CallExpression[callee.name=/^set[A-Z]/][arguments.0.type="ArrayExpression"][arguments.0.elements.length=0]',
        message: MESSAGES.emptiedOnError,
      },
      {
        // `useMemo(() => { setResult(undefined); ... }, [list])`: the shown
        // result goes whenever the data changes.
        // Only a statement of the memo's own body: a handler the memo builds
        // may set state when it runs.
        selector:
          'CallExpression[callee.name="useMemo"] > :function > BlockStatement > ExpressionStatement > CallExpression[callee.name=/^set[A-Z]/]',
        message: MESSAGES.stateInMemo,
      },
      ...ROOM_OPENED.map((selector) => ({
        // `navigate(getHomeRoomPath(roomId))`: an address built anew, without
        // what is open beside the room.
        selector: `${selector} CallExpression[callee.name=/^get(Home|Space|Direct)RoomPath$/]`,
        message: MESSAGES.roomAddress,
      })),
    ],
    'no-restricted-imports': [
      'error',
      {
        paths: [
          {
            name: '@tanstack/react-query',
            importNames: ['useQuery', 'useInfiniteQuery'],
            message: MESSAGES.directQuery,
          },
        ],
      },
    ],
  },
};

/**
 * Where a guard is broken today, by file, with how many times: each is
 * known, owned and to be fixed, and none may be added. Direct react-query
 * reads that predate `useKeptRead` stay until they move onto it; those that
 * page or search keep their own keys (`keepPreviousData` and the like).
 */
export const KNOWN = {
  'src/app/components/RoomSummaryLoader.tsx': { [MESSAGES.directQuery]: 1 },
  'src/app/components/message/EventPreview.tsx': { [MESSAGES.directQuery]: 1 },
  'src/app/components/user-profile/UserRoomProfile.tsx': { [MESSAGES.directQuery]: 1 },
  'src/app/features/room/side-search/MergedSearch.tsx': { [MESSAGES.directQuery]: 1 },
  'src/app/hooks/useSpaceHierarchy.ts': { [MESSAGES.directQuery]: 1 },
  'src/app/pages/client/ClientCapabilities.tsx': { [MESSAGES.directQuery]: 1 },
  'src/app/pages/client/explore/Server.tsx': { [MESSAGES.directQuery]: 1 },
  // The homeserver's list, page by page.
  'src/app/pages/client/inbox/Notifications.tsx': { [MESSAGES.directQuery]: 1 },
  // `navigateRoom` itself, which keeps the search beside the open room.
  'src/app/hooks/useRoomNavigate.ts': { [MESSAGES.roomAddress]: 2 },
  // From a page that is no room, into one: nothing is open beside it yet.
  'src/app/features/create-chat/CreateChat.tsx': { [MESSAGES.roomAddress]: 1 },
  'src/app/features/lobby/Lobby.tsx': { [MESSAGES.roomAddress]: 1 },
  'src/app/pages/client/direct/DirectCreate.tsx': { [MESSAGES.roomAddress]: 1 },
  // The kept read itself.
  'src/app/hooks/useKeptRead.ts': { [MESSAGES.directQuery]: 1 },
};

let cachedLinter;
const linter = () => {
  cachedLinter ??= new ESLint({
    cwd: webRoot,
    useEslintrc: false,
    allowInlineConfig: false,
    overrideConfig: guardConfig,
  });
  return cachedLinter;
};

/**
 * Cheap literal pre-filter: a file can only trigger one of the four guards if
 * it contains the literal tokens for at least one rule.
 */
const mayViolateGuard = (text) =>
  (/\.catch\b/.test(text) && /\bset[A-Z]\w*\s*\(\s*\[\s*\]/.test(text)) ||
  (/\buseMemo\b/.test(text) && /\bset[A-Z]\w*\s*\(/.test(text)) ||
  text.includes('@tanstack/react-query') ||
  /\bget(?:Home|Space|Direct)RoomPath\b/.test(text);

const walkTsFiles = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
};

/** Which guard a lint message is from: its own text, without ESLint's prefix. */
const guardOf = (message) =>
  Object.values(MESSAGES).find((text) => message.message.endsWith(text)) ?? message.message;

/** What the guards say of some code. */
export const guardText = async (code, filePath = 'src/guarded.tsx') => {
  const [result] = await linter().lintText(code, { filePath: path.join(webRoot, filePath) });
  return result.messages.map(guardOf);
};

/** Each file of the web client the guards speak of, with what they say. */
export const guardTree = async () => {
  const candidates = walkTsFiles(path.join(webRoot, 'src')).filter((file) =>
    mayViolateGuard(readFileSync(file, 'utf8'))
  );
  const results = candidates.length > 0 ? await linter().lintFiles(candidates) : [];
  const found = {};
  results.forEach((result) => {
    if (result.messages.length === 0) return;
    const counts = {};
    result.messages.forEach((message) => {
      const guard = guardOf(message);
      counts[guard] = (counts[guard] ?? 0) + 1;
    });
    found[path.relative(webRoot, result.filePath).split(path.sep).join('/')] = counts;
  });
  return found;
};
