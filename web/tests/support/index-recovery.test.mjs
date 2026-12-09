import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
const gluePath = '../../../backend/host-web/src/glue.js';
const { kvGet, kvSet } = await import(gluePath);

test('saving a replacement web session keeps the existing index key and directory', async () => {
  const slot = '0000000000000001';
  const original = 'old-stores';
  const replacement = 'new-stores';
  const dir = (stores) =>
    `.dirac-search/~${Buffer.from(slot).toString('hex')}.${Buffer.from(stores).toString('hex')}`;
  const keyFor = (stores) => `search-key/${dir(stores)}`;
  const sessionKey = `session/${slot}`;
  await kvSet(sessionKey, JSON.stringify({ stores: original, sign_in: 'old' }));
  const key = await kvGet(keyFor(original));
  assert.equal(key?.length, 32);

  await kvSet(
    sessionKey,
    JSON.stringify({
      stores: replacement,
      sign_in: 'new',
      recovered_search: { stores: original, previousOwner: '@user:example.org OLD' },
    })
  );

  assert.deepEqual(await kvGet(keyFor(original)), key);
  assert.equal(await kvGet(`search-deleting/${dir(original)}`), null);
  assert.equal(await kvGet(keyFor(replacement)), null);
});
