import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Tauri runs a plugin command that is not `async` while it holds the lock of
// all plugins, and Android's looper takes that lock for every page that
// starts or finishes loading. A command that waits on the looper there (as
// `app.path()` does on Android, through the path plugin's Kotlin side)
// deadlocks with a page load: the app shows a blank page and never answers
// again, the backend still running behind it. The page asks `take_carry` as
// it starts, which found its folder that way (alpha.9's full run, and every
// reload since alpha.8). These tests fail if a synchronous plugin command
// can reach a call that waits on the looper.

const root = new URL('..', import.meta.url).pathname;

/** The Rust files under `dir`, but those only the iOS app is built from: they never run on Android. */
const rustFiles = (dir) =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return rustFiles(path);
    return name.endsWith('.rs') && !/^ios(_\w+)?\.rs$/.test(name) ? [path] : [];
  });

/** Where the brace that closes the one at `open` is, past strings and comments. */
const closing = (source, open) => {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    const char = source[at];
    if (char === '/' && source[at + 1] === '/') at = source.indexOf('\n', at);
    else if (char === '/' && source[at + 1] === '*') at = source.indexOf('*/', at) + 1;
    else if (char === 'r' && /^r#*"/.test(source.slice(at, at + 8)) && !/\w/.test(source[at - 1])) {
      const hashes = /^r(#*)"/.exec(source.slice(at, at + 8))[1];
      at = source.indexOf(`"${hashes}`, at + hashes.length + 2) + hashes.length;
    } else if (char === '"') {
      for (at += 1; source[at] !== '"'; at += 1) if (source[at] === '\\') at += 1;
    } else if (char === "'" && source[at + 2] === "'") at += 2;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return at;
    }
    if (at < 0) break;
  }
  throw new Error('unbalanced braces');
};

/**
 * The functions of a crate's sources (methods too, by name alone), and its
 * commands that are not `async`.
 */
export const scan = (sources) => {
  const bodies = new Map();
  const commands = [];
  sources.forEach(({ path, source }) => {
    const fn = /((?:#\[tauri::command[^\]]*\]\s*)?)(?:pub(?:\([^)]*\))?\s+)?(async\s+)?(?:unsafe\s+)?fn\s+(\w+)/g;
    for (let match = fn.exec(source); match; match = fn.exec(source)) {
      const [, command, isAsync, name] = match;
      // A declaration without a body (a trait's) has a `;` first.
      const open = source.indexOf('{', match.index);
      const semi = source.indexOf(';', match.index);
      if (open < 0 || (semi >= 0 && semi < open)) continue;
      const body = source.slice(open, closing(source, open) + 1);
      bodies.set(name, [...(bodies.get(name) ?? []), body]);
      if (command && !isAsync) commands.push({ path, name, body });
    }
  });
  return { bodies, commands };
};

/** Calls that wait on Android's looper (or, in tao, on the event loop). */
const WAITS = [
  [/\.path\(\)\s*\.\s*(?:\w+_dir|resolve)\b/, 'app.path()'],
  [/\brun_mobile_plugin\s*(?:::<[^(]*>)?\(/, 'run_mobile_plugin'],
  [/\brun_on_main_thread\s*\(/, 'run_on_main_thread'],
  [/\brun_on_android_context\s*\(/, 'run_on_android_context'],
  [/\b(?:window|webview)\s*\.\s*url\s*\(\)/, 'url()'],
];

/** Method names std's types share with the crate's own functions. */
const COMMON = new Set(
  'get get_mut remove insert send read write open put start take push pop close new clone lock contains len map iter find join run spawn next poll flush call apply set entry extend drain notify recv try_recv load store wait'.split(
    ' '
  )
);

/** The first way from `body` to a call that waits, as the names it goes through. */
export const waitingPath = (body, bodies, seen = new Set()) => {
  const wait = WAITS.find(([pattern]) => pattern.test(body));
  if (wait) return [wait[1]];
  // Free functions are followed by name, methods and associated functions
  // unless the name is one std's types have too: a body of the crate's own then stands
  // for each call of a method of that name, which over-approximates.
  const calls = new Set(
    [...body.matchAll(/(\.\s*|::)?\b(\w+)\s*(?:::<[^(]*>)?\(/g)]
      .filter(([, method, name]) => !method || !COMMON.has(name))
      .map(([, , name]) => name)
  );
  for (const name of calls) {
    if (!bodies.has(name) || seen.has(name)) continue;
    seen.add(name);
    for (const callee of bodies.get(name)) {
      const found = waitingPath(callee, bodies, seen);
      if (found) return [name, ...found];
    }
  }
  return undefined;
};

/** The crates whose commands are plugin commands: the host's and the local plugins'. */
const crates = [
  'backend/host-tauri/src',
  ...readdirSync(join(root, 'src-tauri/plugins'))
    .map((dir) => join('src-tauri/plugins', dir, 'src'))
    .filter((dir) => statSync(join(root, dir), { throwIfNoEntry: false })?.isDirectory()),
];

test('a command that is not async reaching the looper through a helper is found', () => {
  const { bodies, commands } = scan([
    {
      path: 'sample.rs',
      source: `
        fn folder<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
            app.path().app_data_dir().ok().map(|dir| dir.join("x {"))
        }
        #[tauri::command]
        fn read_it<R: Runtime>(app: AppHandle<R>) -> Option<String> {
            let file = folder(&app)?; // a brace in a comment {
            std::fs::read_to_string(file).ok()
        }
        #[tauri::command]
        async fn read_later<R: Runtime>(app: AppHandle<R>) -> Option<String> {
            folder(&app).map(|_| String::new())
        }`,
    },
  ]);
  assert.deepEqual(
    commands.map(({ name }) => name),
    ['read_it']
  );
  assert.deepEqual(waitingPath(commands[0].body, bodies), ['folder', 'app.path()']);
});

for (const crate of crates) {
  test(`${crate}: no command that is not async waits on Android's looper`, () => {
    const { bodies, commands } = scan(
      rustFiles(crate).map((path) => ({ path, source: readFileSync(join(root, path), 'utf8') }))
    );
    const waiting = commands.flatMap(({ path, name, body }) => {
      const found = waitingPath(body, bodies, new Set([name]));
      return found ? [`${path}: ${[name, ...found].join(' -> ')}`] : [];
    });
    assert.deepEqual(waiting, []);
  });
}

test('the host has commands that are not async, which the scan sees', () => {
  const { commands } = scan(
    rustFiles('backend/host-tauri/src').map((path) => ({
      path,
      source: readFileSync(join(root, path), 'utf8'),
    }))
  );
  assert.ok(commands.some(({ name }) => name === 'probe'));
});
