import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ImagePack } from './ImagePack';
import { PackAddress } from './PackAddress';
import { updateFavoritePacks, PackClient } from './managePack';
import { favoriteRooms, isFavorite, packImageInfo } from './packContent';
import { EmoteRoomsContent, ImageUsage, PackContent } from './types';
import { mergePackChanges, packContentEqual } from '../../utils/media/mergePackChanges';
import {
  clearPackMediaRegistry,
  getRegisteredPackMedia,
} from '../../utils/media/packMediaRegistry';

// As it arrives: read from JSON, where every name is a plain field.
const received = <T>(json: string) => JSON.parse(json) as T;
const pack = (json: string) => new ImagePack('pack', received<PackContent>(json), undefined);
const names = (read: ImagePack, usage = ImageUsage.Emoticon) =>
  read.getImages(usage).map((image) => image.shortcode);

const ODD = ['null', '7', '"text"', 'true', '[]', '[null]'];

test('entries that are no image are left out, and the others stay', () => {
  ODD.concat('{}', '{"url":null}', '{"url":7}').forEach((entry) => {
    const read = pack(`{"images":{"odd":${entry},"cat":{"url":"mxc://example.org/cat"}}}`);
    assert.deepEqual(names(read), ['cat'], entry);
    assert.equal(read.getAvatarUrl(ImageUsage.Emoticon), 'mxc://example.org/cat');
    assert.equal(read.images.collection.size, 1);
    assert.equal(read.deleted, false);
  });
});

test('a pack whose parts are of another kind reads as one without them', () => {
  ODD.forEach((part) => {
    const noImages = pack(`{"images":${part},"pack":{"display_name":"Cats"}}`);
    assert.deepEqual(names(noImages), [], part);
    assert.equal(noImages.meta.name, 'Cats');

    const noMeta = pack(`{"images":{"cat":{"url":"mxc://example.org/cat"}},"pack":${part}}`);
    assert.deepEqual(names(noMeta), ['cat'], part);
    assert.equal(noMeta.meta.name, undefined);

    const noUsage = pack(
      `{"images":{"cat":{"url":"mxc://example.org/cat","usage":${part}}},"pack":{"usage":${part}}}`
    );
    assert.deepEqual(names(noUsage), ['cat'], part);
    assert.deepEqual(names(noUsage, ImageUsage.Sticker), ['cat'], part);
  });
  assert.equal(pack('{}').deleted, true);
});

test("an image's info keeps the fields that are of the kind expected", () => {
  clearPackMediaRegistry();
  ODD.forEach((info) => {
    const read = pack(`{"images":{"cat":{"url":"mxc://example.org/cat","info":${info}}}}`);
    assert.equal(read.getImages(ImageUsage.Emoticon)[0].info, undefined, info);
  });
  const read = pack(
    `{"images":{"cat":{"url":"mxc://example.org/cat","info":{"w":"wide","h":32,"mimetype":7,
      "thumbnail_url":null,"thumbnail_info":{"w":[],"h":16},"license":"CC0"}}}}`
  );
  const expected = { h: 32, thumbnail_info: { h: 16 }, license: 'CC0' };
  assert.deepEqual(read.getImages(ImageUsage.Emoticon)[0].info, expected);
  assert.deepEqual(getRegisteredPackMedia('mxc://example.org/cat'), expected);
  const good = { w: 32, h: 32, thumbnail_info: { w: 16, h: 16 } };
  assert.equal(packImageInfo(good), good, 'nothing to leave out: the same object');
});

test('an image is what it says, else what its pack says, else both', () => {
  const read = pack(
    `{"images":{
      "own":{"url":"mxc://example.org/1","usage":["sticker"]},
      "pack":{"url":"mxc://example.org/2"},
      "both":{"url":"mxc://example.org/3","usage":["sticker","emoticon","avatar"]},
      "unknown":{"url":"mxc://example.org/4","usage":["avatar"]},
      "none":{"url":"mxc://example.org/5","usage":[]}
    },"pack":{"usage":["emoticon"]}}`
  );
  assert.deepEqual(names(read), ['pack', 'both', 'unknown', 'none']);
  assert.deepEqual(names(read, ImageUsage.Sticker), ['own', 'both']);
  // Lists that are drawn from it are not made anew.
  [ImageUsage.Emoticon, ImageUsage.Sticker].forEach((usage) =>
    assert.equal(read.getImages(usage), read.getImages(usage))
  );
  ['[]', '["avatar"]'].forEach((usage) => {
    const open = pack(
      `{"images":{"cat":{"url":"mxc://example.org/cat"}},"pack":{"usage":${usage}}}`
    );
    assert.deepEqual(names(open), ['cat'], usage);
    assert.deepEqual(names(open, ImageUsage.Sticker), ['cat'], usage);
  });
});

test('what a pack and its images say of themselves', () => {
  const read = pack(
    `{"images":{"cat":{"url":"mxc://example.org/cat","body":"A cat"},
      "dog":{"url":"mxc://example.org/dog","body":7}},
      "pack":{"display_name":"Pets","avatar_url":"mxc://example.org/pets"}}`
  );
  assert.deepEqual([read.id, read.address, read.deleted], ['pack', undefined, false]);
  assert.deepEqual([read.meta.name, read.meta.avatar], ['Pets', 'mxc://example.org/pets']);
  assert.equal(read.getAvatarUrl(ImageUsage.Sticker), 'mxc://example.org/pets');
  assert.deepEqual(
    read.getImages(ImageUsage.Emoticon).map(({ shortcode, url, body }) => [shortcode, url, body]),
    [
      ['cat', 'mxc://example.org/cat', 'A cat'],
      ['dog', 'mxc://example.org/dog', undefined],
    ]
  );
  // Without a picture of its own it has the first of its images, if there is one.
  const plain = pack('{"images":{"cat":{"url":"mxc://example.org/cat"}}}');
  assert.equal(plain.getAvatarUrl(ImageUsage.Emoticon), 'mxc://example.org/cat');
  const empty = pack('{"pack":{"display_name":""}}');
  assert.equal(empty.getAvatarUrl(ImageUsage.Emoticon), undefined);
  assert.equal(empty.meta.name, '');
  assert.equal(empty.deleted, false, 'it has a name, if an empty one');
  const kept = { images: {}, pack: { license: 'CC0' } } as PackContent;
  const address = new PackAddress('!room:example.org', 'pets');
  const inRoom = new ImagePack('$event', kept, address);
  assert.equal(inRoom.content, kept, 'the content as it came, unknown fields too');
  assert.deepEqual(
    [inRoom.address?.roomId, inRoom.address?.stateKey],
    ['!room:example.org', 'pets']
  );
});

test('an image may have any name', () => {
  const content = received<PackContent>(
    `{"images":{"__proto__":{"url":"mxc://example.org/one"},"constructor":{"url":"mxc://example.org/two"}}}`
  );
  const read = new ImagePack('pack', content, undefined);
  assert.deepEqual(names(read), ['__proto__', 'constructor']);

  // Edited beside others, it stays; removed, it goes; added, it is there.
  const cat = received<PackContent>(
    `{"images":{"__proto__":{"url":"mxc://example.org/one"},"cat":{"url":"mxc://example.org/cat"}}}`
  );
  const merged = mergePackChanges(content, cat, content);
  assert.deepEqual(Object.keys(merged.images ?? {}), ['__proto__', 'cat']);
  assert.equal(Object.getPrototypeOf(merged.images), Object.prototype);
  const none = received<PackContent>('{"images":{}}');
  assert.deepEqual(Object.keys(mergePackChanges(content, none, content).images ?? {}), []);
  const added = mergePackChanges(none, content, none);
  assert.deepEqual(Object.keys(added.images ?? {}), ['__proto__', 'constructor']);
  assert.equal(Object.getPrototypeOf(added.images), Object.prototype);
  assert.equal(packContentEqual(none, received('{"images":{"__proto__":{}}}')), false);
});

test('packs whose parts are of another kind can be edited', () => {
  ODD.forEach((part) => {
    const odd = received<PackContent>(`{"images":${part},"pack":${part}}`);
    const draft = received<PackContent>(
      '{"images":{"cat":{"url":"mxc://example.org/cat"}},"pack":{"display_name":"Cats"}}'
    );
    assert.deepEqual(mergePackChanges(odd, draft, odd), draft, part);
  });
});

test('favorites of another kind read as none, and can be added to', async () => {
  const address = new PackAddress('!room:example.org', 'cats');
  await Promise.all(
    ODD.flatMap((part) => [`{"rooms":${part}}`, `{"rooms":{"!room:example.org":${part}}}`]).map(
      async (json) => {
        const content = received<EmoteRoomsContent>(json);
        assert.equal(isFavorite(content, address.roomId, address.stateKey), false, json);

        const written: object[] = [];
        const mx = {
          getSafeUserId: () => '@me:example.org',
          http: { authedRequest: async () => content },
          setAccountData: async (_type: string, next: object) => written.push(next),
        } as unknown as PackClient;
        await updateFavoritePacks(mx, [address], []);
        assert.deepEqual(
          JSON.parse(JSON.stringify(written[0])),
          { rooms: { '!room:example.org': { cats: {} } } },
          json
        );
        await updateFavoritePacks(mx, [], [address]);
        assert.equal(isFavorite(written[1], address.roomId, address.stateKey), false, json);
      }
    )
  );
  assert.deepEqual(favoriteRooms(undefined), {});
  assert.deepEqual(favoriteRooms(received('null')), {});
  // Only what the favorites name themselves is one.
  const content = received<EmoteRoomsContent>('{"rooms":{"!room:example.org":{"cats":{}}}}');
  assert.equal(isFavorite(content, '!room:example.org', 'cats'), true);
  assert.equal(isFavorite(content, '!room:example.org', 'constructor'), false);
  assert.equal(isFavorite(content, 'constructor', 'name'), false);
});
