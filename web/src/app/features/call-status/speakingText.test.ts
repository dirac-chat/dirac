import test from 'node:test';
import assert from 'node:assert/strict';
import { speakingText } from './speakingText';

const FIVE = ['Ada', 'Bram', 'Cleo', 'Dov', 'Eve'];
const firstOf = (count: number) => speakingText(FIVE.slice(0, count));

test('who speaks is said with up to three names', () => {
  const said = FIVE.map((_, index) =>
    firstOf(index + 1)
      .map(({ text }) => text)
      .join('')
  );
  assert.deepEqual(said, [
    'Ada is speaking...',
    'Ada and Bram are speaking...',
    'Ada, Bram and Cleo are speaking...',
    'Ada, Bram, Cleo and one other person are speaking...',
    'Ada, Bram, Cleo and 2 others are speaking...',
  ]);
  assert.deepEqual(speakingText([]), []);
});

test('the names stand out from the words between them', () => {
  const standing = firstOf(5).filter(({ who }) => who);
  assert.deepEqual(
    standing.map(({ text }) => text),
    ['Ada', 'Bram', 'Cleo', '2 others']
  );
});
