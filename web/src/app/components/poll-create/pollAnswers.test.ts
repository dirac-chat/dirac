import assert from 'node:assert/strict';
import test from 'node:test';
import { pollAnswerIds } from './pollAnswers';

test('a new poll numbers its answers', () => {
  assert.deepEqual(pollAnswerIds([{ text: 'Soup' }, { text: 'Salad' }, { text: 'Bread' }]), [
    '1',
    '2',
    '3',
  ]);
});

test('a changed poll keeps the ids of the answers whose text is unchanged', () => {
  const previous = ['1', '2', '3'];
  // Reordered: each answer keeps its id where it moved.
  assert.deepEqual(
    pollAnswerIds(
      [
        { text: 'Bread', answerId: '3', originalText: 'Bread' },
        { text: 'Soup ', answerId: '1', originalText: 'Soup' },
        { text: 'Salad', answerId: '2', originalText: 'Salad' },
      ],
      previous
    ),
    ['3', '1', '2']
  );
  // Reworded and added answers get ids no answer of the poll had.
  assert.deepEqual(
    pollAnswerIds(
      [
        { text: 'Soup', answerId: '1', originalText: 'Soup' },
        { text: 'Green salad', answerId: '2', originalText: 'Salad' },
        { text: 'Cake' },
        { text: 'Bread', answerId: '3', originalText: 'Bread' },
      ],
      previous
    ),
    ['1', '4', '5', '3']
  );
  // Ids of other clients are kept as they are.
  assert.deepEqual(
    pollAnswerIds(
      [
        { text: 'Soup', answerId: 'a-soup', originalText: 'Soup' },
        { text: 'Salad', answerId: 'a-salad', originalText: 'Salad' },
        { text: 'Bread' },
      ],
      ['a-soup', 'a-salad']
    ),
    ['a-soup', 'a-salad', '1']
  );
});

test('a removed answer leaves its id unused', () => {
  assert.deepEqual(
    pollAnswerIds(
      [
        { text: 'Soup', answerId: '1', originalText: 'Soup' },
        { text: 'Cake' },
        { text: 'Bread', answerId: '3', originalText: 'Bread' },
      ],
      ['1', '2', '3']
    ),
    ['1', '4', '3']
  );
});
