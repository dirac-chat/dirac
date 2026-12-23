import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeHeif, type LibheifModule } from './decodeHeif';
import { MediaTooLargeError } from '../mediaTooLarge';

/** A decoder whose file holds one picture of the size given. */
const holding = (width: number, height: number) => {
  const calls = { decoded: 0, freed: 0 };
  const libheif = {
    HeifDecoder: class {
      // eslint-disable-next-line class-methods-use-this
      decode = () => [
        {
          get_width: () => width,
          get_height: () => height,
          display: (data: unknown, done: (result: unknown) => void) => {
            calls.decoded += 1;
            done(data);
          },
          free: () => {
            calls.freed += 1;
          },
        },
      ];
    },
  } as unknown as LibheifModule;
  return { libheif, calls };
};
const bytes = new Uint8Array(1);

test('a HEIC within the limit is decoded', async () => {
  const { libheif, calls } = holding(20, 10);
  const { width, height, rgba } = await decodeHeif(libheif, bytes, 200);
  assert.deepEqual([width, height, rgba.length], [20, 10, 800]);
  assert.deepEqual(calls, { decoded: 1, freed: 1 });
});

test('a larger one is refused before anything of it is decoded', async () => {
  const { libheif, calls } = holding(1_000_000, 1_000_000);
  await assert.rejects(decodeHeif(libheif, bytes, 200), MediaTooLargeError);
  assert.deepEqual(calls, { decoded: 0, freed: 1 });
  const barely = holding(201, 1);
  await assert.rejects(decodeHeif(barely.libheif, bytes, 200), MediaTooLargeError);
});
