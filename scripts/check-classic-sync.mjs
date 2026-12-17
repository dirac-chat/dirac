#!/usr/bin/env node
// Fails when the app's own code makes a classic sync request
// (`GET /_matrix/client/v3/sync`, or an older version of it) anywhere but
// the named call site in `GATED`, which is sent only where
// `backend/core/src/account/classic_sync.rs` allows one.
//
// Why: the app syncs with the SDK's sliding syncs, and its encryption sync
// reads what the homeserver holds for this device, the room keys and the
// verification requests sent to it. A classic sync without `since` from
// the same device hands those to whoever asked too. Synapse and Tuwunel
// keep them for the device's own sync; Continuwuity deletes them from the
// device's inbox once it has answered, and the SDK then never sees the room
// key, so the messages it opens stay unreadable for good. So the rule is:
// on Continuwuity (any homeserver `classic_sync::allowed` does not name) no
// classic sync at all; elsewhere only the unread counts' samples. Dirac 2.0
// once made such requests to look for emoji usage and to ask about the
// account's membership of a room; both go without one now. The backend
// refuses every classic sync made through `raw.request` at run time
// (`is_classic_sync` in `backend/core/src/account/raw.rs`), and the live
// test `a_room_key_sent_while_away_is_read_on_return` asserts at a proxy
// that none reaches Continuwuity and only the samples reach the others.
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
  // Also imported in a list: `sync_events::{UnreadNotificationsCount, v3}`.
  { what: "the Rust SDK's classic sync request", pattern: /\bsync_events::(?:v3\b|\{[^}]*\bv3\b)/ },
  // matrix-js-sdk's classic sync loop.
  { what: 'the classic sync loop of matrix-js-sdk', pattern: /\.startClient\s*\(|\bSyncApi\b/ },
];

/** Where the app's own code is. */
const ROOTS = ['backend/', 'web/src/', 'src-tauri/src/', 'src-tauri/plugins/'];
const SOURCE = /\.(?:rs|ts|tsx|js|jsx|mjs|cjs|kt|java|swift)$/;

/** Files that name the request to refuse it, with the reason: not read. */
export const REFUSING = new Map([
  ['backend/core/src/account/raw.rs', 'refuses the request at run time and tests that it does'],
]);

/**
 * The only classic syncs the app makes: in each file, exactly this many
 * lines name one, each sent only where `classic_sync::allowed` says. One
 * more, or one gone, fails the check until this list says it.
 */
export const GATED = new Map([
  [
    'backend/core/src/account/ledger/samples.rs',
    { lines: 1, why: "the unread counts' samples (the request's import)" },
  ],
]);

/** Whether a tracked file is the app's own code that this check reads. */
export function isChecked(file) {
  if (!ROOTS.some((root) => file.startsWith(root)) || !SOURCE.test(file)) return false;
  if (file.startsWith('backend/sdk/') || file.startsWith('backend/target/')) return false;
  // Test code: mock homeservers and test devices of its own, and Cargo's
  // examples, which no build of the app contains (the push suite's sender).
  if (/(?:^|\/)(?:tests?|examples)\//.test(file) || /(?:^|\/)tests\.rs$/.test(file)) return false;
  if (/\.(?:test|spec)\.[a-z]+$/.test(file)) return false;
  return !REFUSING.has(file);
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
const UNTRACKED = new Set(['.git', 'node_modules', 'target', 'dist', 'backend-pkg', 'gen', 'sdk']);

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

/**
 * What `check` finds in one file's `text`: every request, unless the file is
 * a named one with exactly its named lines.
 */
export function findingsIn(file, text) {
  const gated = GATED.get(file);
  if (!gated && !text.includes('sync') && !text.includes('startClient') && !text.includes('SyncApi')) {
    return [];
  }
  const found = classicSyncRequests(file.endsWith('.rs') ? withoutRustTests(text) : text).map(
    (finding) => ({ file, ...finding }),
  );
  if (!gated) return found;
  if (found.length === gated.lines) return [];
  return found.length > 0
    ? found
    : [{ file, line: 0, what: `none of its ${gated.lines} named classic sync lines (${gated.why})`, text: '' }];
}

/** Every classic sync request in the app's sources under `root` that is not a named one. */
export function check(root) {
  const files = listFiles(root).filter(isChecked);
  const findings = files.flatMap((file) => findingsIn(file, readFileSync(path.join(root, file), 'utf8')));
  for (const file of GATED.keys()) {
    if (!files.includes(file)) findings.push({ file, line: 0, what: 'a named file is gone', text: '' });
  }
  return findings;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const found = check(root);
  for (const { file, line, what, text } of found) console.error(`${file}:${line}: ${what}: ${text}`);
  if (found.length > 0) {
    console.error('The app makes a classic sync request only at the named, gated call site: see scripts/check-classic-sync.mjs.');
    process.exit(1);
  }
}
