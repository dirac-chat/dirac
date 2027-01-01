import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMediaClient } from './mediaClient';
import { loadAvatarMedia } from './loadAvatarMedia';

// A picture is checked by loading it into an image element, which Node does not have.
class FakeImage {
  onload?: () => void;

  naturalWidth = 1;

  naturalHeight = 1;

  set src(_url: string) {
    queueMicrotask(() => this.onload?.());
  }

  removeAttribute = () => undefined;

  decode = () => Promise.resolve();
}
(globalThis as unknown as Record<string, unknown>).Image = FakeImage;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
  'base64'
);
const client = makeMediaClient('https://one.example.org', '@reader:example.org', 'slot', 'in');
const options = { size: 64, animated: false, authentication: true };

let asked = 0;
let answer: () => Response;
globalThis.fetch = async () => {
  asked += 1;
  return answer();
};
const gives = () => new Response(PNG, { headers: { 'content-type': 'image/png' } });
const fails = () => new Response(null, { status: 502 });

// First, while the database is not there yet.
test('a browser store that does not answer keeps no picture away', async (t) => {
  const { open } = IDBFactory.prototype;
  let opened = 0;
  IDBFactory.prototype.open = () => {
    opened += 1;
    return {} as IDBOpenDBRequest;
  };
  t.after(() => {
    IDBFactory.prototype.open = open;
  });
  answer = gives;
  const began = Date.now();
  assert.ok((await loadAvatarMedia(client, 'mxc://example.org/unsaved', options)).size > 0);
  const first = Date.now() - began;
  assert.ok((await loadAvatarMedia(client, 'mxc://example.org/unsaved-2', options)).size > 0);
  assert.ok(opened > 0);
  assert.ok(first > 2_000 && first < 6_000, `${first} ms`);
  assert.ok(Date.now() - began - first < 1_000, 'the next does not wait again');
});

test('a failure is kept for its time, however often the picture is asked for meanwhile', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const mxc = 'mxc://example.org/late';
  asked = 0;
  answer = fails;
  await assert.rejects(loadAvatarMedia(client, mxc, options));
  answer = gives;
  // Views of it come and go.
  for (let turn = 0; turn < 2; turn += 1) {
    t.mock.timers.tick(14_000);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(loadAvatarMedia(client, mxc, options));
  }
  assert.equal(asked, 1);
  t.mock.timers.tick(2_001);
  assert.ok((await loadAvatarMedia(client, mxc, options)).size > 0);
  assert.equal(asked, 2);
});
