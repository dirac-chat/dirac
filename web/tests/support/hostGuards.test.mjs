// node --test web/tests/support/hostGuards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_MODULES, KNOWN, MESSAGE, hostGuardText, hostGuardTree } from './hostGuards.mjs';

test('feature code that asks which host it runs on is refused', async () => {
  for (const code of [
    'if (serverHostAvailable()) show();',
    'const tab = desktopTabHost();',
    'return isTauriApp() ? a : b;',
    'if (!nativeHostAvailable()) return;',
    "const mode = isTauriApp() === false;",
    'const native = !!(window as any).__TAURI_INTERNALS__;',
    'const m = document.querySelector(\'meta[name="dirac-host"]\');',
    "const host = document.querySelector(`meta[name=${'dirac-host'}]`);",
    'host.isDesktopApp();',
  ]) {
    assert.ok((await hostGuardText(code)).includes(MESSAGE), code);
  }
  assert.deepEqual(await hostGuardText('const ways = hostWays(); ways.saveFile(blob);'), []);
});

test('only the host modules tell hosts apart, and no known use is added', async () => {
  const found = await hostGuardTree();
  Object.keys(found).forEach((file) => assert.ok(!(file in HOST_MODULES), file));
  const added = Object.entries(found).filter(([file, count]) => count > (KNOWN[file] ?? 0));
  assert.deepEqual(added, [], 'a host test outside app/host/ways.ts');
  // A use that went away leaves the list, so that it cannot come back.
  const gone = Object.entries(KNOWN).filter(([file, count]) => (found[file] ?? 0) < count);
  assert.deepEqual(gone, [], 'KNOWN in hostGuards.mjs lists more than there is: lower it');
});

test("the apps' own commands are called from the host modules alone", async () => {
  assert.ok(
    (await hostGuardText("import { invoke } from '@tauri-apps/api/core';")).includes(MESSAGE)
  );
  assert.ok(
    (await hostGuardText("const opener = await import('@tauri-apps/plugin-opener');")).includes(
      MESSAGE
    )
  );
  assert.deepEqual(await hostGuardText("invoke('plugin:dirac-host-tauri|page_storage_load');"), []);
});
