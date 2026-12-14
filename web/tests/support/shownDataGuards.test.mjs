// node --test web/tests/support/shownDataGuards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { KNOWN, MESSAGES, guardText, guardTree } from './shownDataGuards.mjs';

test('a failed read that empties what it showed is refused', async () => {
  assert.deepEqual(await guardText('load().then(setRows).catch(() => setRows([]));'), [
    MESSAGES.emptiedOnError,
  ]);
  assert.deepEqual(await guardText('load().catch(() => { if (live) setRows([]); });'), [
    MESSAGES.emptiedOnError,
  ]);
  // Clearing a pending mark on failure takes nothing shown away.
  assert.deepEqual(await guardText('save().catch(() => setPending(undefined));'), []);
  // Nor does an empty list set after an answer.
  assert.deepEqual(await guardText('load().then(() => setRows([]));'), []);
});

test('state set inside useMemo is refused', async () => {
  assert.deepEqual(
    await guardText(
      'const run = useMemo(() => { setResult(undefined); return make(list); }, [list]);'
    ),
    [MESSAGES.stateInMemo]
  );
  assert.deepEqual(await guardText('const rows = useMemo(() => make(list), [list]);'), []);
});

test('a react-query read outside useKeptRead is refused', async () => {
  assert.deepEqual(await guardText("import { useQuery } from '@tanstack/react-query';"), [
    MESSAGES.directQuery,
  ]);
  assert.deepEqual(await guardText("import { useQueryClient } from '@tanstack/react-query';"), []);
});

test('a room opened around navigateRoom is refused', async () => {
  assert.deepEqual(await guardText('navigate(getHomeRoomPath(roomId), { replace: true });'), [
    MESSAGES.roomAddress,
  ]);
  assert.deepEqual(await guardText('navigate(withThread(getSpaceRoomPath(space, roomId)));'), [
    MESSAGES.roomAddress,
  ]);
  assert.deepEqual(await guardText('const go = <Navigate to={getHomeRoomPath(roomId)} />;'), [
    MESSAGES.roomAddress,
  ]);
  assert.deepEqual(await guardText('navigateRoom(roomId, eventId);'), []);
  // A link of a list, which the user clicks to go to a room.
  assert.deepEqual(await guardText('const to = getHomeRoomPath(roomId);'), []);
});

test('the web client breaks no guard beyond the known places', async () => {
  const found = await guardTree();
  const added = [];
  Object.entries(found).forEach(([file, counts]) => {
    Object.entries(counts).forEach(([message, count]) => {
      const known = KNOWN[file]?.[message] ?? 0;
      if (count > known) added.push(`${file}: ${message} (${count}, known ${known})`);
    });
  });
  assert.deepEqual(added, []);
});
