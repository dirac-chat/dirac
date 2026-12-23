import test from 'node:test';
import assert from 'node:assert/strict';
import type { PackContent } from '../../../plugins/custom-emoji/types';
import { mergePackChanges } from '../../../utils/media/mergePackChanges';
import {
  contentOf,
  draftOf,
  freeName,
  isChanged,
  kindOf,
  leftOf,
  nameOfPicture,
  nameProblem,
  usageOf,
  withAdded,
  withPicture,
  withRemoved,
} from './draft';

const cat = { url: 'mxc://example.org/cat', body: 'A cat', extra: 1 };
const dog = { url: 'mxc://example.org/dog' };
const pack = {
  pack: { display_name: 'Pets', license: 'CC0' },
  images: { cat, dog, broken: null, odd: 'text' },
  other: true,
} as unknown as PackContent;

test('an untouched pack is unchanged, and what is not known stays in it', () => {
  const draft = draftOf(pack);
  assert.deepEqual(
    draft.pictures.map(({ name }) => name),
    ['cat', 'dog']
  );
  assert.equal(isChanged(draft), false);
  assert.deepEqual(contentOf(draft), pack);
});

test('a pack of a wrong shape is an empty one', () => {
  const odd = { pack: 'text', images: [dog] } as unknown as PackContent;
  assert.deepEqual(draftOf(odd).pictures, []);
  assert.deepEqual(draftOf(odd).meta, {});
  assert.equal(isChanged(draftOf(odd)), false);
  assert.equal(isChanged(draftOf({})), false);
});

test('a picture renamed twice has the last name and no other', () => {
  const named = (name: string) => (draft: ReturnType<typeof draftOf>) =>
    withPicture(draft, 'cat', (one) => ({ ...one, name }));
  const draft = named('kitty')(named('kit')(draftOf(pack)));
  assert.equal(nameProblem(draft, draft.pictures[0]), undefined);
  assert.deepEqual(Object.keys(contentOf(draft).images ?? {}).sort(), [
    'broken',
    'dog',
    'kitty',
    'odd',
  ]);
  // And back again it is no change.
  assert.equal(isChanged(named('cat')(draft)), false);
});

test('spaces around what is typed go, those that were there stay', () => {
  const spaced = { ...pack, pack: { display_name: ' Pets ', attribution: ' Me ' } } as PackContent;
  const draft = draftOf(spaced);
  assert.equal(isChanged(draft), false);
  const typed = withPicture(
    { ...draft, meta: { ...draft.meta, attribution: '  You ' } },
    'cat',
    (one) => ({ ...one, image: { ...one.image, body: ' ' } })
  );
  const { pack: meta, images } = contentOf(typed);
  assert.deepEqual(meta, { display_name: ' Pets ', attribution: 'You' });
  assert.deepEqual(images?.cat, { url: cat.url, extra: 1 });
});

test('names that do not do are said, and only among those that stay', () => {
  const draft = withPicture(draftOf(pack), 'cat', (one) => ({ ...one, name: 'dog' }));
  assert.match(nameProblem(draft, draft.pictures[0]) ?? '', /Two pictures/);
  const without = withRemoved(draft, 'dog', true);
  assert.equal(nameProblem(without, without.pictures[0]), undefined);
  assert.match(nameProblem(draft, { ...draft.pictures[0], name: '' }) ?? '', /needs a name/);
  assert.match(nameProblem(draft, { ...draft.pictures[0], name: '__proto__' }) ?? '', /not work/);
  assert.equal(nameOfPicture(' a b:c:'), 'a-bc');
});

test('new pictures get free names and are gone when taken out again', () => {
  const draft = withAdded(draftOf(pack), { id: 'new', name: 'cat', image: dog });
  assert.equal(draft.pictures[0].name, 'cat-2');
  assert.equal(freeName(draft, 'cat'), 'cat-3');
  assert.equal(freeName(draft, ' '), 'image');
  assert.equal(isChanged(draft), true);
  assert.equal(isChanged(withRemoved(draft, 'new', true)), false);
  const removed = withRemoved(draft, 'dog', true);
  assert.equal(removed.pictures.find((one) => one.id === 'dog')?.removed, true);
  assert.equal(contentOf(removed).images?.dog, undefined);
});

test('fields made empty are not stored', () => {
  const draft = {
    ...draftOf(pack),
    meta: { display_name: 'Animals', attribution: '' },
  };
  assert.deepEqual(contentOf(draft).pack, { display_name: 'Animals' });
  const plain = withPicture(draftOf(pack), 'cat', (one) => ({
    ...one,
    image: { ...one.image, body: '', usage: undefined },
  }));
  assert.deepEqual(contentOf(plain).images?.cat, { url: cat.url, extra: 1 });
});

test('what others changed meanwhile stays', () => {
  const draft = withPicture(draftOf(pack), 'cat', (one) => ({ ...one, name: 'kitty' }));
  const now = {
    ...pack,
    images: { ...pack.images, bird: { url: 'mxc://example.org/bird' } },
  } as PackContent;
  assert.deepEqual(
    Object.keys(mergePackChanges(draft.base, contentOf(draft), now).images ?? {}).sort(),
    ['bird', 'broken', 'dog', 'kitty', 'odd']
  );
});

test('what is changed while a pack is saved is left for the next save, and no more', () => {
  const renamed = withPicture(draftOf(pack), 'cat', (one) => ({ ...one, name: 'kitty' }));
  const sent = withRemoved(renamed, 'dog', true);
  assert.equal(leftOf(sent, sent), undefined);
  // Discarded meanwhile, or changed and changed back.
  assert.equal(leftOf(undefined, sent), undefined);
  assert.equal(leftOf({ ...sent, meta: { ...sent.meta } }, sent), undefined);
  const left = leftOf({ ...sent, meta: { ...sent.meta, display_name: 'Beasts' } }, sent);
  assert.ok(left);
  assert.deepEqual(
    left.pictures.map(({ name }) => name),
    ['kitty']
  );
  // Somebody else added one before that save too.
  const bird = { url: 'mxc://example.org/bird' };
  const saved = mergePackChanges(sent.base, contentOf(sent), {
    ...pack,
    images: { ...pack.images, bird },
  } as PackContent);
  const next = mergePackChanges(left.base, contentOf(left), saved);
  assert.equal(next.pack?.display_name, 'Beasts');
  assert.deepEqual(next.images?.bird, bird);
  assert.deepEqual(Object.keys(next.images ?? {}).sort(), ['bird', 'broken', 'kitty', 'odd']);
});

test('what a pack is used as', () => {
  assert.equal(kindOf(undefined), undefined);
  assert.equal(kindOf([]), 'both');
  assert.equal(kindOf(['unknown']), 'both');
  assert.equal(kindOf(usageOf('emoji')), 'emoji');
  assert.equal(kindOf(usageOf('sticker')), 'sticker');
  assert.equal(kindOf(usageOf('both')), 'both');
});
