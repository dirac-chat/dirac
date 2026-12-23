import assert from 'node:assert/strict';
import { test } from 'node:test';

const kept = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: new Proxy({} as Storage, {
    get: (_, name) =>
      ({
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value),
        removeItem: (key: string) => kept.delete(key),
      }[name as string]),
    ownKeys: () => [...kept.keys()],
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true }),
  }),
});

test('what was found out about a banner stays, for its sign-in alone', async () => {
  const { bannerNote, noteBanner } = await import('./bannerNotes');
  const mxc = 'mxc://a.example/b';
  assert.equal(bannerNote('one', mxc), undefined);
  noteBanner('one', mxc, 'still');
  assert.equal(bannerNote('one', mxc), 'still');
  assert.equal(bannerNote('two', mxc), undefined);
  noteBanner('one', mxc, 'large');
  assert.equal(bannerNote('one', mxc), 'large');
  // Without a sign-in nothing is written down.
  noteBanner(undefined, mxc, 'still');
  assert.equal(kept.size, 1);
  for (let index = 0; index < 1005; index += 1) noteBanner('one', `${mxc}${index}`, 'still');
  assert.equal(bannerNote('one', mxc), undefined, 'the oldest go');
  assert.equal(bannerNote('one', `${mxc}1004`), 'still');
  kept.set('dirac.banners.v1:one', '{broken');
  assert.equal(bannerNote('one', mxc), undefined);
});
