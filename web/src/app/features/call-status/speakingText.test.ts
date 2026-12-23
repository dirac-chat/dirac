import test from 'node:test';
import assert from 'node:assert/strict';
import { speakingText } from './speakingText';

test('who speaks is said with up to three names', () => {
  const said = ['Ada', 'Bram', 'Cleo', 'Dov', 'Eve'].map((_, index, all) =>
    speakingText(all.slice(0, index + 1))
  );
  assert.deepEqual(said, [
    'Ada is speaking…',
    'Ada and Bram are speaking…',
    'Ada, Bram and Cleo are speaking…',
    'Ada, Bram, Cleo and 1 other are speaking…',
    'Ada, Bram, Cleo and 2 others are speaking…',
  ]);
  assert.equal(speakingText([]), undefined);
});
