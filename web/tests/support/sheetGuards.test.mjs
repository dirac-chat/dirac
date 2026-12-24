// node --test web/tests/support/sheetGuards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE, SHEET_MODULES, sheetGuardText, sheetGuardTree } from './sheetGuards.mjs';

test('a view that opens a sheet whatever the window is refused', async () => {
  for (const code of [
    'const view = <Drawer open requestClose={close}>{children}</Drawer>;',
    'const menu = <MobileActionMenu open>{children}</MobileActionMenu>;',
    "import { Drawer } from 'vaul';",
  ]) {
    assert.ok((await sheetGuardText(code)).includes(MESSAGE), code);
  }
  assert.deepEqual(
    await sheetGuardText('const view = <DrawerOrModal open>{children}</DrawerOrModal>;'),
    []
  );
});

test('only what decides between a sheet and a window opens a sheet', async () => {
  assert.deepEqual((await sheetGuardTree()).sort(), Object.keys(SHEET_MODULES).sort());
});
