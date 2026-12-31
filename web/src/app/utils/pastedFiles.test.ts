import assert from 'node:assert/strict';
import test from 'node:test';
import { pasteLimitNotice, readPastedFiles } from './pastedFiles';

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

const withApp = async (invoke: Invoke, run: () => Promise<void>) => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke } },
  });
  try {
    await run();
  } finally {
    if (before) Object.defineProperty(globalThis, 'window', before);
    else Reflect.deleteProperty(globalThis, 'window');
  }
};

const log = 'the tide comes in';

test('a pasted file is read in parts, and one that cannot be read is named', async () => {
  const asked: unknown[] = [];
  await withApp(
    async (command, args) => {
      if (command === 'pasted_files') {
        return {
          files: [
            { id: 1, name: 'log.txt', type: 'text/plain', size: log.length, modified: 5 },
            { id: 2, name: 'gone.png', type: 'image/png', size: 9 },
            { id: 3, name: 'shorter.png', type: 'image/png', size: 9 },
            { id: 4, name: 'empty.txt', type: 'text/plain', size: 0 },
          ],
          refused: ['a folder'],
          overLimit: ['film.mkv'],
        };
      }
      asked.push([args.id, args.start]);
      if (args.id === 2) throw new Error('the pasted file is gone');
      if (args.id === 3) return new ArrayBuffer(0);
      const start = args.start as number;
      return new TextEncoder().encode(log.slice(start, start + 7)).buffer;
    },
    async () => {
      const { files, refused, overLimit } = await readPastedFiles();
      assert.deepEqual(
        files.map(({ name, type, size }) => [name, type, size]),
        [
          ['log.txt', 'text/plain', log.length],
          ['empty.txt', 'text/plain', 0],
        ]
      );
      assert.equal(await files[0].text(), log);
      assert.equal(files[0].lastModified, 5);
      assert.deepEqual(refused, ['a folder', 'gone.png', 'shorter.png']);
      assert.deepEqual(overLimit, ['film.mkv']);
      assert.deepEqual(asked, [
        [1, 0],
        [1, 7],
        [1, 14],
        [2, 0],
        [3, 0],
      ]);
    }
  );
});

test('the files past the limit of a paste are named', () => {
  assert.equal(
    pasteLimitNotice(['demo.mp4']),
    'You can paste up to 512 MB at once. Use Attach for the skipped file “demo.mp4”.'
  );
  assert.equal(
    pasteLimitNotice(['demo.mp4', 'notes.pdf']),
    'You can paste up to 512 MB at once. Use Attach for the skipped files “demo.mp4” and “notes.pdf”.'
  );
  assert.equal(
    pasteLimitNotice(['a.mp4', 'b.mp4', 'c.mp4']),
    'You can paste up to 512 MB at once. Use Attach for the skipped files “a.mp4”, “b.mp4”, and “c.mp4”.'
  );
});
