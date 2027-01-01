import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMediaClient } from './mediaClient';
import { avatarClientScope } from './avatarSession';

// The module decodes through an image element, which Node does not have.
class FakeImage {
  onload?: () => void;

  set src(_url: string) {
    queueMicrotask(() => this.onload?.());
  }

  // eslint-disable-next-line class-methods-use-this
  removeAttribute = () => undefined;

  naturalWidth = 1;

  naturalHeight = 1;

  // eslint-disable-next-line class-methods-use-this
  decode(): Promise<void> {
    return Promise.resolve();
  }
}
(globalThis as unknown as Record<string, unknown>).Image = FakeImage;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
  'base64'
);
const picture = () => Promise.resolve(new Blob([PNG], { type: 'image/png' }));

const MXC = 'mxc://example.org/portrait';
const reader = makeMediaClient('https://one.example.org', '@reader:example.org', 'slot-a', 'in-a');
const other = makeMediaClient('https://two.example.org', '@other:example.org', 'slot-b', 'in-b');
const again = makeMediaClient('https://one.example.org', '@reader:example.org', 'slot-c', 'in-c');

// As `useAvatarMedia` names a picture: mxc, size, and last the sign-in.
const keyOf = (client: typeof reader, size: number) =>
  JSON.stringify([MXC, size, true, true, false, avatarClientScope(client)]);

test('a decoded picture is found only for the sign-in it was loaded for', async () => {
  const { findAvatarImage, prepareAvatarImage, getAvatarImage } = await import('./avatarImages');
  await prepareAvatarImage(keyOf(reader, 64), reader, picture);
  assert.ok(getAvatarImage(keyOf(reader, 64)), 'the picture is held');

  const own = findAvatarImage(MXC, reader);
  assert.ok(own && 'image' in own, 'its own sign-in finds it');
  assert.equal(findAvatarImage(MXC, other), undefined, 'another signed-in account does not');
  assert.equal(findAvatarImage(MXC, again), undefined, 'nor does a later sign-in of the same user');
});

test('the smallest of the sign-in own pictures is the one found', async () => {
  const { findAvatarImage, prepareAvatarImage, getAvatarImage } = await import('./avatarImages');
  await prepareAvatarImage(keyOf(other, 32), other, picture);
  await prepareAvatarImage(keyOf(reader, 128), reader, picture);
  const found = findAvatarImage(MXC, reader);
  assert.ok(found && 'image' in found);
  assert.equal(
    found.image,
    getAvatarImage(keyOf(reader, 64))?.image,
    "not the other account's smaller one"
  );
});

test('a load under way is waited for only by its own sign-in', async () => {
  const { findAvatarImage, prepareAvatarImage } = await import('./avatarImages');
  const pending = 'mxc://example.org/pending';
  const key = JSON.stringify([pending, 64, true, true, false, avatarClientScope(reader)]);
  let release: (blob: Blob) => void = () => undefined;
  const load = prepareAvatarImage(
    key,
    reader,
    () =>
      new Promise<Blob>((resolve) => {
        release = resolve;
      })
  );
  const own = findAvatarImage(pending, reader);
  assert.ok(own && 'loading' in own, 'its own sign-in waits for it');
  assert.equal(findAvatarImage(pending, other), undefined, 'another account starts its own');
  // The load starts a turn later.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  release(new Blob([PNG], { type: 'image/png' }));
  await load;
  const done = findAvatarImage(pending, reader);
  assert.ok(done && 'image' in done);
});

test('a picture that is never decoded fails, and is loaded again when asked for again', async (t) => {
  const { getAvatarImage, prepareAvatarImage } = await import('./avatarImages');
  const key = JSON.stringify(['mxc://example.org/slow', 64, true, true, false, 'slow']);
  const { decode } = FakeImage.prototype;
  let asked = 0;
  FakeImage.prototype.decode = () => {
    asked += 1;
    return asked === 1 ? new Promise(() => undefined) : Promise.resolve();
  };
  t.after(() => {
    FakeImage.prototype.decode = decode;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const load = prepareAvatarImage(key, reader, picture);
  const failed = assert.rejects(load, /timed out/);
  while (!asked) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  t.mock.timers.tick(10_000);
  await failed;
  assert.equal(getAvatarImage(key), undefined);
  await prepareAvatarImage(key, reader, picture);
  assert.ok(getAvatarImage(key));
});
