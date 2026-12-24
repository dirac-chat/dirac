import test from 'node:test';
import assert from 'node:assert/strict';
import type { PackContent } from '../../plugins/custom-emoji/types';
import { COPIED_FROM, ownOf, withImage } from './ownPictures';

const THEIRS = 'mxc://elsewhere.example/wave';
const copy = { url: 'mxc://example.org/copy', [COPIED_FROM]: THEIRS };

test('a picture is the own one at its address, or where it was copied from', () => {
  const pack: PackContent = { images: { cat: { url: 'mxc://example.org/cat' }, hello: copy } };
  assert.equal(ownOf(pack, 'mxc://example.org/cat')?.name, 'cat');
  assert.equal(ownOf(pack, THEIRS)?.name, 'hello');
  assert.equal(ownOf(pack, 'mxc://elsewhere.example/other'), undefined);
  assert.equal(ownOf({}, THEIRS), undefined);
});

test('one more picture leaves the pack as it was otherwise', () => {
  const pack = {
    pack: { display_name: 'Mine' },
    images: { cat: { url: 'mxc://example.org/cat', extra: 1 }, odd: 'text' },
    other: true,
  } as unknown as PackContent;
  assert.deepEqual(withImage(pack, 'hello', copy), {
    ...pack,
    images: { ...pack.images, hello: copy },
  });
  assert.deepEqual(withImage({}, 'hello', copy), { images: { hello: copy } });
  const odd = { images: 'text' } as unknown as PackContent;
  assert.deepEqual(withImage(odd, 'hello', copy), { images: { hello: copy } });
});

test('a full pack takes no more, and says so', () => {
  let pack: PackContent = {};
  assert.throws(() => {
    for (let number = 0; number < 1000; number += 1) {
      pack = withImage(pack, `picture-${number}`, copy);
    }
  }, /Your pack is full/);
  assert.ok(Object.keys(pack.images ?? {}).length > 100, 'as many as fit are in it');
});
