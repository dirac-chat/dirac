import assert from 'node:assert/strict';
import test from 'node:test';
import {
  demandPackResource,
  packResourceKey,
  packResourceStats,
  subscribePackResource,
} from './packMediaResource';
import type { MediaClient } from './mediaClient';

const mx: MediaClient = {
  getHomeserverUrl: () => 'https://matrix.example.org',
  getUserId: () => '@robin:example.org',
  getAccessToken: () => null,
  mxcUrlToHttp: () => null,
};

/** Shows this many pictures far from the view, and how often each is looked at. */
const show = (count: number) => {
  let looks = 0;
  const releases = Array.from({ length: count }, (_, index) => {
    const mxc = `mxc://example.org/${index}`;
    const key = packResourceKey(mx, mxc, 64, false);
    const stop = subscribePackResource(key, () => undefined);
    const release = demandPackResource(key, Symbol('picture'), {
      mx,
      mxc,
      near: false,
      get visible() {
        looks += 1;
        return false;
      },
      options: {
        size: 64,
        animate: false,
        authentication: false,
        allowNetwork: false,
        persist: false,
        manual: false,
      },
    });
    return () => {
      stop();
      release();
    };
  });
  return { releases, looks: () => looks };
};

test('letting go of many pictures at once looks at each only a few times', async () => {
  const { releases, looks } = show(500);
  assert.equal(packResourceStats().entries, 500);
  const before = looks();
  releases.forEach((release) => release());
  await Promise.resolve();
  assert.equal(packResourceStats().entries, 0, 'nothing is kept of them');
  assert.ok(looks() - before <= 500 * 10, `${looks() - before} looks at 500 pictures`);
});

test('a picture still shown elsewhere is kept when others are let go', async () => {
  const { releases } = show(3);
  releases[0]();
  releases[2]();
  await Promise.resolve();
  assert.equal(packResourceStats().entries, 1);
  releases[1]();
  await Promise.resolve();
  assert.equal(packResourceStats().entries, 0);
});
