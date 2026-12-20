// node --test web/tests/support/nameColorGuards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KNOWN,
  MESSAGE,
  NAME_COLOR_MODULES,
  nameColorGuardText,
  nameColorGuardTree,
} from './nameColorGuards.mjs';

test('a name colored without useNameColor is refused', async () => {
  for (const code of [
    'const color = usePictureNameColor(mxc);',
    '<Username style={{ color: look.color }} />;',
    'const c = senderLook?.color;',
    'const c = senderLook(userId).color;',
    'const c = ctx.senderLook(userId).color;',
    'const c = renderer.senderLook?.color;',
    'const { color } = senderLook(userId);',
  ]) {
    assert.ok((await nameColorGuardText(code)).includes(MESSAGE), code);
  }
  for (const code of [
    'const c = useNameColor(senderLook(userId), mxc);',
    'const c = useMemberNameColor(roomId, userId, look);',
    'const icon = look.tagIcon;',
    'const c = color.Primary.Main;',
  ]) {
    assert.deepEqual(await nameColorGuardText(code), [], code);
  }
});

test('only the name color modules make a name color, and no known use is added', async () => {
  const found = await nameColorGuardTree();
  Object.keys(found).forEach((file) => assert.ok(!(file in NAME_COLOR_MODULES), file));
  const added = Object.entries(found).filter(([file, count]) => count > (KNOWN[file] ?? 0));
  assert.deepEqual(added, [], 'a name colored without useNameColor');
  const gone = Object.entries(KNOWN).filter(([file, count]) => (found[file] ?? 0) < count);
  assert.deepEqual(gone, [], 'KNOWN in nameColorGuards.mjs lists more than there is: lower it');
});
