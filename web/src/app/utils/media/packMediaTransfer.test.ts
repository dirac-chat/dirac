import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readPackMediaBody, PackMediaTooLargeError } from './packMediaTransfer';
import { inspectAnimatedImageBytes } from './animatedImage';

test('unknown-size originals are bounded by headers and streamed bytes', async () => {
  let cancelled = false;
  const stream = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    });
  await assert.rejects(
    readPackMediaBody(
      new Response(stream(), {
        headers: { 'Content-Length': '20' },
      }),
      8
    ),
    PackMediaTooLargeError
  );
  assert.equal(cancelled, true);
  cancelled = false;
  await assert.rejects(readPackMediaBody(new Response(stream()), 8), PackMediaTooLargeError);
  assert.equal(cancelled, true);
  const blob = await readPackMediaBody(
    new Response(new Uint8Array(8), {
      headers: { 'Content-Type': 'image/webp' },
    }),
    8
  );
  assert.equal(blob.size, 8);
  assert.equal(blob.type, 'image/webp');
});

test('AVIF sequence brands identify animation without treating still AVIF as animated', async () => {
  const bytes = new Uint8Array(
    await readFile(new URL('../../../../tests/fixtures/pack-media/animation.avif', import.meta.url))
  );
  assert.equal(inspectAnimatedImageBytes(bytes).animated, true);
  assert.equal(inspectAnimatedImageBytes(bytes).mimeType, 'image/avif');
  // Retain only the still brand in a bounded ftyp box.
  const still = Uint8Array.from([
    0, 0, 0, 20, 102, 116, 121, 112, 97, 118, 105, 102, 0, 0, 0, 0, 97, 118, 105, 102,
  ]);
  assert.equal(inspectAnimatedImageBytes(still).animated, false);
  still.set([97, 118, 105, 115], 16);
  assert.equal(
    inspectAnimatedImageBytes(still).animated,
    true,
    'compatible sequence brand was missed'
  );
  still.set([255, 255, 255, 255], 0);
  assert.equal(
    inspectAnimatedImageBytes(still).animated,
    false,
    'out-of-bounds brand list was trusted'
  );
});
