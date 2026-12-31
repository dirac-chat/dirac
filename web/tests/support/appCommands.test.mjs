// Every command of the apps that a page calls is either answered for the
// desktop app's browser tabs too, the same way (`appCommand` in
// app/host/ways.ts, `tab_command` in src-tauri and backend/host-tauri), or
// named below as the window's or Android's alone, with what a tab does to
// the same end. A command the window gains is then never one a tab silently
// lacks: this fails until it is answered for tabs or listed here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = path.resolve(webRoot, '..');
const PLUGIN = 'plugin:dirac-host-tauri';

/** Commands only some windows have, each with how every other view gets there. */
const NOT_FOR_TABS = {
  // What the window keeps of itself.
  set_unread_badge:
    "the taskbar's badge is the app's, set by its window for the same accounts; a tab marks its browser tab as any page does",
  update_install_blocked:
    'the window answers that it holds submissions; a tab says all along whether it has any (set_sends_in_hand)',
  question_window_fits:
    "the tray's small window takes the height of its question; a tab has its browser's",
  set_appearance: "the window's frame follows the theme; a tab's frame is its browser's",
  [`${PLUGIN}|restart`]: 'the window restarts the app with what it carries; a tab reloads with it',
  [`${PLUGIN}|take_carry`]: 'as restart',
  [`${PLUGIN}|set_aside_unreadable_data`]:
    'the window starts the backend and hears that it cannot open its data; a tab connects once it runs',
  // Notifications: the window has the app show them for all its windows.
  set_notification_settings:
    'a tab changes the settings it shares with the window, which tells the app (notifiesHere)',
  show_notification: 'the window shows each notification once for every window (notifiesHere)',
  set_notification_picture: 'as show_notification',
  show_invite_notification: 'as show_notification',
  show_sign_in_notification: 'as show_notification',
  show_call_notification: 'as show_notification; a tab in front of the user rings itself',
  hide_call_notification: 'as show_call_notification',
  // The window's webview asks its shell; a browser asks the user itself.
  capture_begin: 'a browser grants camera, microphone and screen itself',
  capture_end: 'as capture_begin',
  capture_loaded: 'as capture_begin',
  // The iPhone's own list of places for the sound.
  'plugin:call|pick_output': "a tab's sound follows its browser",
  // What WebKitGTK leaves out of the window's paste event (pastedFilesFrom).
  pasted_files: "a tab's browser gives the page what is pasted",
  pasted_part: 'as pasted_files',
  // Files the app saves for the window; a tab's browser downloads them from its server.
  [`${PLUGIN}|begin_download`]: 'a tab downloads through its server (useMediaDownload)',
  [`${PLUGIN}|download`]: 'as begin_download',
  [`${PLUGIN}|save`]: 'as begin_download; a tab downloads what it exports',
  [`${PLUGIN}|cancel_save`]: 'as begin_download',
  [`${PLUGIN}|reserve_file`]: 'as save',
  // What the window is sending; a tab keeps its own in its browser.
  [`${PLUGIN}|page_journal_load`]: "a tab's journal is its browser's database (journalStore)",
  [`${PLUGIN}|page_journal_apply`]: 'as page_journal_load',
  [`${PLUGIN}|page_journal_put_part`]: 'as page_journal_load',
  [`${PLUGIN}|page_journal_part`]: 'as page_journal_load',
  [`${PLUGIN}|page_journal_moved`]: 'as page_journal_load',
  // Android's own (LIMITS and notifier in app/host/ways.ts).
  'plugin:notifier|set_settings': 'Android',
  'plugin:notifier|set_focus': 'Android',
  'plugin:notifier|state': 'Android',
  'plugin:notifier|request_permission': 'Android',
  'plugin:notifier|open_settings': 'Android',
  'plugin:notifier|take_tap': 'Android',
  'plugin:notifier|test': 'Android',
  // A call the shell keeps going off screen (keepsCalls in app/host/ways.ts).
  'plugin:call|set_call': "Android's service keeps the call; a tab's browser does so itself",
  'plugin:call|end_call': 'as set_call',
  'plugin:call|resume_call': 'no phone call holds a call on a computer',
  'plugin:call|outputs': "a tab's sound goes where its browser and system send it",
  'plugin:call|choose_output': 'as outputs',
  'plugin:own-calls|start': "Dirac's own calls, in test builds for Android and iOS only",
  'plugin:own-calls|ask': 'as start',
  'plugin:notifier|downgraded_pushes': 'Android',
  'plugin:sharetarget|pop_share_queue': 'Android',
  'plugin:sharetarget|copy_share': 'Android',
  'plugin:connectivity|is_metered': 'Android',
};

const walk = (dir, keep) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, keep);
    return keep(entry.name) ? [full] : [];
  });

const sources = walk(
  path.join(webRoot, 'src'),
  (name) => /\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)
);

/** Each command a page calls, with whether a call goes through `appCommand`. */
const called = () => {
  const found = new Map();
  const call =
    /\b(invoke|appCommand|tauriInvoke|invoke\?\.)\s*(?:<(?:[^()]|\([^()]*\))*?>)?\s*\(\s*([`'])([^`']+)\2/g;
  sources.forEach((file) => {
    const text = readFileSync(file, 'utf8');
    for (const [, how, , raw] of text.matchAll(call)) {
      const name = raw.replace('${PLUGIN}', PLUGIN);
      const seen = found.get(name) ?? { viaApp: false, direct: [] };
      if (how === 'appCommand') seen.viaApp = true;
      else seen.direct.push(path.relative(webRoot, file));
      found.set(name, seen);
    }
  });
  return found;
};

/** What the desktop app answers its tabs. */
const answered = () => {
  const files = [
    path.join(repoRoot, 'src-tauri/src/desktop.rs'),
    path.join(repoRoot, 'backend/host-tauri/src/browser.rs'),
  ];
  const names = new Set();
  files.forEach((file) => {
    const text = readFileSync(file, 'utf8');
    for (const [, name] of text.matchAll(/tab_command(?:_of)?\(\s*app,\s*"([^"]+)"/g))
      names.add(name);
  });
  return names;
};

test("every app command a page calls is answered for tabs, or listed as the window's alone", () => {
  const tabs = answered();
  const missing = [];
  const direct = [];
  for (const [name, { direct: files }] of called()) {
    if (name in NOT_FOR_TABS) continue;
    if (!tabs.has(name)) missing.push(name);
    else if (files.length > 0) direct.push([name, files]);
  }
  assert.deepEqual(
    missing,
    [],
    'Answer these for the browser tabs too (tab_command), or list them in NOT_FOR_TABS with what a tab does instead'
  );
  assert.deepEqual(
    direct,
    [],
    'A command answered for tabs is called with appCommand (app/host/ways.ts), so that a tab asks it too'
  );
});

test('the list names only commands a page calls', () => {
  const calls = called();
  const stale = Object.keys(NOT_FOR_TABS).filter((name) => !calls.has(name));
  assert.deepEqual(stale, [], 'NOT_FOR_TABS names commands no page calls: remove them');
});

test('the check sees a call', () => {
  assert.ok(called().has('get_desktop_settings'));
  assert.ok(answered().has('get_desktop_settings'));
});
