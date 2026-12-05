#!/usr/bin/env node
// Fails when the app's own code makes a classic sync request
// (`GET /_matrix/client/v3/sync`, or an older version of it).
//
// Why: the app syncs with the SDK's sliding syncs, and its encryption sync
// reads what the homeserver holds for this device, the room keys and the
// verification requests sent to it. A classic sync from the same device
// hands those to whoever asked instead, and Continuwuity deletes them from
// the device's inbox once it has answered. The SDK then never sees the
// room key, and the messages it opens stay unreadable for good. Dirac 2.0
// once made such a request to look for emoji usage; it reads the account's
// data from the room list's sync now. The backend also refuses the request
// at run time (`is_classic_sync` in `backend/core/src/account/raw.rs`).
//
// Checked: the backend's sources (not the SDK fork in `backend/sdk`, whose
// classic sync API the patterns below keep the backend from calling), the
// web client's sources and the desktop and Android shell. Not checked: test
// code, which talks to mock homeservers or to test devices of its own that
// never run the app's sync.
//
//     node scripts/check-classic-sync.mjs

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** What a request to the classic sync endpoint looks like in the sources. */
export const CLASSIC_SYNC = [
  // The path itself, as a string a raw request is made with: the whole
  // endpoint, ending there (a slash, a query or the string's end may
  // follow), not a longer path such as a state event whose key is `sync`.
  {
    what: 'the classic sync path',
    pattern: /\/_matrix\/client\/(?:v\d+|r0|api\/v1)\/sync\/?(?![\w.~%/-])/,
  },
  // matrix-rust-sdk's classic sync loop and its one-shot request.
  { what: 'a classic sync of the Rust SDK', pattern: /\.(?:sync_once|sync_with_callback|sync_with_result_callback)\s*\(/ },
  { what: 'a classic sync of the Rust SDK', pattern: /\.sync\s*\(\s*SyncSettings/ },
  { what: "the Rust SDK's classic sync request", pattern: /\bsync_events::v3\b/ },
  // matrix-js-sdk's classic sync loop.
  { what: 'the classic sync loop of matrix-js-sdk', pattern: /\.startClient\s*\(|\bSyncApi\b/ },
];

/** Where the app's own code is. */
const ROOTS = ['backend/', 'web/src/', 'src-tauri/src/', 'src-tauri/plugins/'];
const SOURCE = /\.(?:rs|ts|tsx|js|jsx|mjs|cjs|kt|java|swift)$/;

/** Files that name the request to refuse it, with the reason. */
export const ALLOWED = new Map([
  ['backend/core/src/account/raw.rs', 'refuses the request at run time and tests that it does'],
]);

/** Whether a tracked file is the app's own code that this check reads. */
export function isChecked(file) {
  if (!ROOTS.some((root) => file.startsWith(root)) || !SOURCE.test(file)) return false;
  if (file.startsWith('backend/sdk/') || file.startsWith('backend/target/')) return false;
  // Test code: mock homeservers and test devices of its own.
  if (/(?:^|\/)tests?\//.test(file) || /(?:^|\/)tests\.rs$/.test(file)) return false;
  if (/\.(?:test|spec)\.[a-z]+$/.test(file)) return false;
  return !ALLOWED.has(file);
}

/** The lines of a source that request a classic sync. */
export function classicSyncRequests(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const { what, pattern } of CLASSIC_SYNC) {
      if (pattern.test(line)) {
        found.push({ line: index + 1, what, text: line.trim() });
        break;
      }
    }
  });
  return found;
}

/**
 * A Rust source with its test modules blanked, line numbers kept: from a
 * `#[cfg(test)]` at the start of a line followed by `mod <name> {` to the `}`
 * that closes it at the start of a line. Their mock homeservers answer the
 * requests the tests read; the app never sends them.
 */
export function withoutRustTests(text) {
  const lines = text.split('\n');
  let inTests = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (
      !inTests &&
      lines[index].trimEnd() === '#[cfg(test)]' &&
      /^(?:pub(?:\([^)]*\))? )?mod \w+ \{$/.test((lines[index + 1] ?? '').trimEnd())
    ) {
      inTests = true;
    }
    if (inTests) {
      const closes = lines[index].trimEnd() === '}';
      lines[index] = '';
      if (closes) inTests = false;
    }
  }
  return lines.join('\n');
}

/** Build output and installed packages, which a copy without git holds. */
const UNTRACKED = new Set(['.git', 'node_modules', 'target', 'dist', 'backend-pkg', 'gen']);

/** The files under `root`'s roots: git's list, or the directories' contents in a copy without git. */
function listFiles(root) {
  try {
    return execFileSync('git', ['ls-files', '-z', '--', ...ROOTS], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\0')
      .filter(Boolean);
  } catch {
    const files = [];
    const walk = (dir) => {
      let entries;
      try {
        entries = readdirSync(path.join(root, dir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const file = `${dir}${entry.name}`;
        if (entry.isDirectory()) {
          if (!UNTRACKED.has(entry.name)) walk(`${file}/`);
        } else if (entry.isFile()) {
          files.push(file);
        }
      }
    };
    ROOTS.forEach(walk);
    return files;
  }
}

/** Every classic sync request in the app's sources under `root`. */
export function check(root) {
  const files = listFiles(root).filter(isChecked);
  return files.flatMap((file) => {
    const text = readFileSync(path.join(root, file), 'utf8');
    return classicSyncRequests(file.endsWith('.rs') ? withoutRustTests(text) : text).map((found) => ({
      file,
      ...found,
    }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const found = check(root);
  for (const { file, line, what, text } of found) console.error(`${file}:${line}: ${what}: ${text}`);
  if (found.length > 0) {
    console.error('The app must never make a classic sync request: see scripts/check-classic-sync.mjs.');
    process.exit(1);
  }
}
