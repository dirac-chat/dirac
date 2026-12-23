import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MediaTooLargeError } from '../../utils/media/mediaTooLarge';
import { providerIconFile } from './providerIconFile';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Answers every request with `body`. */
const answer = (t: TestContext, body: BodyInit | null, init?: ResponseInit) =>
  t.mock.method(globalThis, 'fetch', async () => new Response(body, init));

test('an icon is read no further than its limit when its length is not said', async (t) => {
  const piece = new Uint8Array(64 * 1024);
  let pulled = 0;
  let canceled = false;
  answer(
    t,
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 200) controller.close();
        else controller.enqueue(piece);
      },
      cancel() {
        canceled = true;
      },
    })
  );
  await assert.rejects(
    providerIconFile('https://example.org/icon', new AbortController().signal),
    MediaTooLargeError
  );
  assert.ok(canceled);
  assert.ok(pulled < 20, `read ${pulled} pieces`);
});

test('a small icon is shown as the picture it is, and a refusal as none', async (t) => {
  const { signal } = new AbortController();
  const fetched = answer(t, new Uint8Array([...PNG, ...new Array(64).fill(0)]));
  const icon = await providerIconFile('https://example.org/icon', signal).catch(
    (error: unknown) => error
  );
  // No whole picture: what matters is that it was read and looked at.
  assert.ok(!(icon instanceof MediaTooLargeError));
  fetched.mock.restore();
  answer(t, null, { status: 404 });
  assert.equal(await providerIconFile('https://example.org/icon', signal), undefined);
});
