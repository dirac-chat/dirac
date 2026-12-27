import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TUploadCompression, TUploadItem } from '../../state/room/roomInputDrafts';
import { fileLines, holdsBack, uploadLimitOf } from './fileLines';

const say = (size: number) => `${size} B`;
const itemOf = (size: number, compression?: Partial<TUploadCompression>): TUploadItem => {
  const file = new File(['x'.repeat(size)], 'one.png', { type: 'image/png' });
  return {
    id: 'one',
    file,
    originalFile: file,
    metadata: { markedAsSpoiler: false },
    animatedThumbnail: { status: 'idle' },
    compression:
      compression &&
      ({
        classification: { format: 'png' },
        zone: 'auto',
        status: 'ready',
        held: false,
        variant: 'original',
        originalSize: 100,
        ...compression,
      } as TUploadCompression),
  };
};
const compressed = { compressedBlob: new File(['x'], 'one.jpg'), compressedSize: 40, gainOk: true };
const heic = { classification: { format: 'heic' } as TUploadCompression['classification'] };

test('a file says how large it is, and when it is too large', () => {
  assert.equal(fileLines(itemOf(10), 10, say).size, '10 B');
  assert.equal(fileLines(itemOf(10), undefined, say).tooLarge, undefined);
  const { size, tooLarge, canCompressToSend } = fileLines(itemOf(11), 10, say);
  assert.equal(size, undefined);
  assert.deepEqual(tooLarge, { size: '11 B', limit: '10 B', cannotCompress: false });
  assert.equal(canCompressToSend, false);
  assert.equal(fileLines(itemOf(11, {}), 10, say).canCompressToSend, true);
  const failed = fileLines(itemOf(11, { status: 'failed' }), 10, say);
  assert.equal(failed.canCompressToSend, false);
  assert.equal(failed.tooLarge?.cannotCompress, true);
});

test('it says what it waits for', () => {
  const waits = (of: Partial<TUploadCompression>) =>
    fileLines(itemOf(10, { held: true, ...of }), undefined, say).waiting;
  assert.equal(waits({ status: 'compressing' }), 'Compressing…');
  assert.equal(waits({ status: 'compressing', ...heic }), 'Converting HEIC…');
  assert.equal(waits({ status: 'pending', zone: 'ask' }), 'Waiting for your choice…');
  assert.equal(waits({ status: 'pending' }), 'Preparing image…');
  assert.equal(waits({ status: 'pending', held: false }), undefined);
});

test('it says which version goes, and what the other one is', () => {
  const says = (of: Partial<TUploadCompression>) => {
    const { action, words } = fileLines(itemOf(10, of), undefined, say).compression ?? {};
    return [action, words];
  };
  assert.deepEqual(says({ ...compressed, variant: 'compressed' }), [
    'Undo compression',
    'Compressed · 100 B → 40 B',
  ]);
  assert.deepEqual(says(compressed), ['Compress', 'Original · 100 B (→ 40 B if compressed)']);
  assert.deepEqual(says({ ...compressed, gainOk: false }), [undefined, undefined]);
  assert.deepEqual(says({ ...compressed, ...heic, variant: 'compressed' }), [
    'Send as file',
    'Converted HEIC → JPEG · 100 B → 40 B',
  ]);
  assert.deepEqual(says({ ...compressed, ...heic, undoable: true }), [
    'Convert to JPEG',
    'Original HEIC · 100 B · sends as file',
  ]);
});

test('a homeserver that names no limit, or 0, has none', () => {
  assert.deepEqual([10, 0, null, undefined, '10', Number.NaN].map(uploadLimitOf), [
    10,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test('a file that is held or too large keeps the message back', () => {
  assert.equal(holdsBack(itemOf(10), 10), false);
  assert.equal(holdsBack(itemOf(11), 10), true);
  assert.equal(holdsBack(itemOf(10, { held: true }), undefined), true);
});
