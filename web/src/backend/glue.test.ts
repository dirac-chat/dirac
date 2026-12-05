// The web host's one-step change of a stored value (`kvUpdate` in the
// backend's glue): tabs that each run a backend share the call membership
// record, and a change must never lose another's.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Glue = {
  kvGet: (key: string) => Promise<string | null>;
  kvSet: (key: string, value: string) => Promise<void>;
  kvUpdate: (
    key: string,
    change: (stored: string | null) => string | null | undefined
  ) => Promise<void>;
};

const glueUrl = new URL('../../../backend/host-web/src/glue.js', import.meta.url).href;
let loaded: Promise<Glue> | undefined;
const glueModule = (): Promise<Glue> => {
  loaded ??= import(glueUrl) as Promise<Glue>;
  return loaded;
};

const appended = (n: number) => (stored: string | null) =>
  JSON.stringify([...(stored ? (JSON.parse(stored) as number[]) : []), n]);

test('changes started together, as from several tabs, all stay', async () => {
  const glue = await glueModule();
  const key = 'call-memberships/together';
  await Promise.all(Array.from({ length: 20 }, (_, n) => glue.kvUpdate(key, appended(n))));
  const kept = JSON.parse((await glue.kvGet(key)) ?? '[]') as number[];
  assert.deepEqual(
    [...kept].sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, n) => n)
  );
});

test('a change is given what is stored, and may keep or remove it', async () => {
  const glue = await glueModule();
  const key = 'call-memberships/kept';
  await glue.kvSet(key, 'first');
  let seen: string | null = 'not called';
  await glue.kvUpdate(key, (stored) => {
    seen = stored;
    return undefined;
  });
  assert.equal(seen, 'first');
  assert.equal(await glue.kvGet(key), 'first');
  await glue.kvUpdate(key, () => null);
  assert.equal(await glue.kvGet(key), null);
  await glue.kvUpdate(key, (stored) => {
    seen = stored;
    return 'second';
  });
  assert.equal(seen, null);
  assert.equal(await glue.kvGet(key), 'second');
});

test('a change that fails leaves the value as it was', async () => {
  const glue = await glueModule();
  const key = 'call-memberships/failing';
  await glue.kvSet(key, 'kept');
  await assert.rejects(
    glue.kvUpdate(key, () => {
      throw new Error('cannot be read');
    })
  );
  assert.equal(await glue.kvGet(key), 'kept');
});
