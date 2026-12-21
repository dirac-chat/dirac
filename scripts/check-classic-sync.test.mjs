import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, classicSyncRequests, findingsIn, isChecked, withoutRustTests } from './check-classic-sync.mjs';

// A classic sync from the app's own device takes the room keys sent to it
// before its encryption sync reads them, and Continuwuity deletes them:
// the messages they open stay unreadable. See check-classic-sync.mjs.
test("the app's own code never requests a classic sync", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(check(root), []);
});

test('finds a classic sync request in Rust and TypeScript', () => {
  for (const line of [
    '        path: "/_matrix/client/v3/sync".to_owned(),',
    '  const url = `${base}/_matrix/client/r0/sync?timeout=0`;',
    "  fetch(base + '/_matrix/client/api/v1/sync');",
    '  const url = `${base}/_matrix/client/v3/sync/`;',
    '    let url = format!("{base}/_matrix/client/v3/sync");',
    '    client.sync_once(SyncSettings::default()).await?;',
    '    client.sync(SyncSettings::new()).await',
    '    client.sync_with_callback(settings, |_| async { LoopCtrl::Continue }).await',
    'use matrix_sdk::ruma::api::client::sync::sync_events::v3::Request;',
    '            sync::sync_events::{UnreadNotificationsCount, v3},',
    '  await mx.startClient({ lazyLoadMembers: true });',
  ]) {
    assert.equal(classicSyncRequests(`first line\n${line}\n`)[0]?.line, 2, line);
  }
});

test('leaves the sliding syncs and other requests alone', () => {
  for (const line of [
    'const SLIDING_SYNC_PATH: &str = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";',
    '//! windows included), as Dirac 1.9 was, whose classic `/sync` the homeserver',
    '    let sync = SyncService::builder(client.clone()).build().await?;',
    '    path: "/_matrix/client/v3/sync_tokens".to_owned(),',
    "    execute: (script, ...args) => call('POST', s('/execute/sync'), { script, args }),",
    "  get('/_matrix/client/v3/rooms/!room:hs.example.org/state/im.ponies.room_emotes/sync');",
    "  const path = '/_matrix/client/v3/user/@me:hs.example.org/account_data/sync';",
    '    path: "/_matrix/client/v3/sync-status".to_owned(),',
    '    path: "/_matrix/client/v3/sync.json".to_owned(),',
    '    path: "/_matrix/client/v3/sync/extra".to_owned(),',
  ]) {
    assert.deepEqual(classicSyncRequests(line), [], line);
  }
});

test("reads the app's sources, not its tests or the SDK fork", () => {
  for (const file of [
    'backend/core/src/account/emoji.rs',
    'backend/host-web/src/lib.rs',
    'web/src/index.tsx',
    'web/src/app/hooks/usePacks.ts',
    'src-tauri/src/lib.rs',
  ]) {
    assert.ok(isChecked(file), file);
  }
  for (const file of [
    'backend/sdk/crates/matrix-sdk/src/client/mod.rs',
    'backend/core/tests/live.rs',
    'backend/core/examples/push_test_sender.rs',
    'backend/core/src/account/ledger/tests.rs',
    'web/src/app/plugins/call/CallBridge.test.ts',
    'web/tests/encrypted-first-message.browser.mjs',
    'web/perf/seed.mjs',
    'backend/core/src/account/raw.rs',
    'backend/README.md',
  ]) {
    assert.ok(!isChecked(file), file);
  }
});

test("leaves a Rust source's test module alone, and only it", () => {
  const source = [
    'fn sync() {',
    '    let url = format!("{base}/_matrix/client/v3/sync");',
    '}',
    '',
    '#[cfg(test)]',
    'mod tests {',
    '    fn answer(path: &str) -> bool {',
    '        path == "/_matrix/client/v3/sync"',
    '    }',
    '}',
    '',
    'fn after() {',
    '    client.sync_once(SyncSettings::default());',
    '}',
  ].join('\n');
  assert.deepEqual(
    classicSyncRequests(withoutRustTests(source)).map(({ line }) => line),
    [2, 13]
  );
});

test('no file may request one', () => {
  const line = '    let request = sync_events::v3::Request::new();';
  assert.equal(findingsIn('backend/core/src/account/rooms.rs', line).length, 1);
  assert.equal(findingsIn('backend/core/src/account/ledger/samples.rs', line).length, 1);
});
