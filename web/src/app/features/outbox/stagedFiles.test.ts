import test from 'node:test';
import assert from 'node:assert/strict';
import { StagedFiles, stageAttachment } from './stagedFiles';
import type { FileRef } from '../../../backend/protocol.gen';

/** A stand-in for the backend: names each file it is handed, records what is dropped. */
const stager = (fail?: (blob: Blob) => boolean) => {
  const discarded: string[] = [];
  let next = 0;
  return {
    discarded,
    files: new StagedFiles({
      stage: async (blob: Blob): Promise<FileRef> => {
        if (fail?.(blob)) throw new Error('staging failed');
        next += 1;
        return { id: `native-${next}` };
      },
      discard: (file: FileRef) => {
        discarded.push(file.id);
      },
    }),
  };
};

const file = new Blob(['the file']);
const thumbnail = new Blob(['thumb']);

test('a file and its thumbnail are staged for a call, and nothing is dropped meanwhile', async () => {
  const { files, discarded } = stager();
  const staged = await stageAttachment(files, file, thumbnail, () => true);
  assert.deepEqual(staged, { file: { id: 'native-1' }, thumbnail: { id: 'native-2' } });
  assert.deepEqual(discarded, []);
  // Once the attempt is over, what no command took goes; a release after
  // that drops nothing again.
  files.release();
  assert.deepEqual(discarded, ['native-1', 'native-2']);
  files.release();
  assert.deepEqual(discarded, ['native-1', 'native-2']);
});

test('withdrawn after the file was staged: the file is dropped and nothing more is staged', async () => {
  const { files, discarded } = stager();
  let checks = 0;
  const staged = await stageAttachment(files, file, thumbnail, () => {
    checks += 1;
    return false;
  });
  assert.equal(staged, undefined);
  assert.equal(checks, 1, 'the thumbnail was staged after the withdrawal');
  assert.deepEqual(discarded, ['native-1']);
});

test('withdrawn after the thumbnail was staged: both are dropped', async () => {
  const { files, discarded } = stager();
  let checks = 0;
  const staged = await stageAttachment(files, file, thumbnail, () => {
    checks += 1;
    return checks < 2;
  });
  assert.equal(staged, undefined);
  assert.deepEqual(discarded, ['native-1', 'native-2']);
});

test('a thumbnail that fails to stage drops the file staged before it', async () => {
  const { files, discarded } = stager((blob) => blob === thumbnail);
  await assert.rejects(
    stageAttachment(files, file, thumbnail, () => true),
    /staging failed/
  );
  assert.deepEqual(discarded, ['native-1']);
});

test('a file that fails to stage leaves nothing to drop', async () => {
  const { files, discarded } = stager((blob) => blob === file);
  await assert.rejects(
    stageAttachment(files, file, thumbnail, () => true),
    /staging failed/
  );
  assert.deepEqual(discarded, []);
});

test('staging again drops what the attempt before staged', async () => {
  const { files, discarded } = stager();
  await stageAttachment(files, file, undefined, () => true);
  // The command failed; the files are staged again for the next try, as the
  // outbox does: the earlier ones go first.
  files.release();
  const again = await stageAttachment(files, file, undefined, () => true);
  assert.deepEqual(again, { file: { id: 'native-2' }, thumbnail: undefined });
  assert.deepEqual(discarded, ['native-1']);
  files.release();
  assert.deepEqual(discarded, ['native-1', 'native-2']);
});
