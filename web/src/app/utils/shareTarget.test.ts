import test from 'node:test';
import assert from 'node:assert/strict';
import { readSharedFiles, refusalReason } from './shareTarget';

/** A call the share target refuses: Tauri rejects with its message alone. */
const refusedWith = (message: string): Promise<never> =>
  // eslint-disable-next-line prefer-promise-reject-errors
  Promise.reject(message);

test('every file of a share that is not taken is named, with the reason', async () => {
  const taken = new File([], 'beach.jpg', { type: 'image/jpeg' });
  const { files, refused } = await readSharedFiles(
    {
      items: [
        { id: 'a', name: 'beach.jpg', mime: 'image/jpeg' },
        { id: 'b', name: 'holiday.mp4', mime: 'video/mp4' },
        { id: 'c', name: null, mime: 'video/mp4' },
        { id: 'd', name: 'slow.pdf', mime: 'application/pdf' },
      ],
      refused: [{ name: 'notes.db', reason: 'it is not a file of the app that shared it' }],
    },
    async (item) => {
      if (item.id === 'a') return taken;
      if (item.id === 'b') return refusedWith('it is larger than 1 GB');
      if (item.id === 'c') return refusedWith('the device has too little free space for it');
      throw new Error('copy share timed out after 35000ms');
    }
  );
  assert.deepEqual(files, [taken]);
  assert.deepEqual(refused, [
    { name: 'notes.db', reason: 'it is not a file of the app that shared it' },
    { name: 'holiday.mp4', reason: 'it is larger than 1 GB' },
    { name: 'video.mp4', reason: 'the device has too little free space for it' },
    { name: 'slow.pdf', reason: 'the app that shared it took too long to give it' },
  ]);
});

test('a share whose only file is refused is named too', async () => {
  const { files, refused } = await readSharedFiles({ items: [{ id: 'a', name: 'film.mkv' }] }, () =>
    refusedWith('the app that shared it did not give it')
  );
  assert.deepEqual(files, []);
  assert.deepEqual(refused, [
    { name: 'film.mkv', reason: 'the app that shared it did not give it' },
  ]);
  assert.equal(refusalReason(undefined), 'it could not be read');
});
