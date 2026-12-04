import assert from 'node:assert/strict';
import test from 'node:test';
import { PollState } from '../../../../backend/protocol.gen';
import { nextSelection, pollEnd, pollResponse, pollTally } from './poll';

const ME = '@ada:example.org';

const poll = (votes: Record<string, string[]>): PollState => {
  const everyone = new Set(Object.values(votes).flat());
  return {
    question: 'Lunch?',
    kind: 'disclosed',
    maxSelections: 1,
    answers: [
      { id: 'soup', text: 'Soup' },
      { id: 'salad', text: 'Salad' },
    ],
    votes: Object.entries(votes).map(([answerId, voters]) => ({
      answerId,
      count: voters.length,
      voters,
    })),
    voterCount: everyone.size,
    ownAnswers: Object.entries(votes)
      .filter(([, voters]) => voters.includes(ME))
      .map(([answerId]) => answerId),
    unreadable: 0,
    incomplete: false,
    editable: false,
    hasBeenEdited: false,
  };
};

test('votes are counted per answer, and voters once', () => {
  const tally = pollTally(poll({ soup: [ME, '@bea:example.org'], salad: ['@bea:example.org'] }));
  assert.equal(tally.voters, 2);
  assert.equal(tally.counts.get('soup'), 2);
  assert.equal(tally.counts.get('salad'), 1);
  assert.equal(tally.most, 2);
  assert.deepEqual(Array.from(tally.mine), ['soup']);
});

test('a poll nobody voted in has no winner', () => {
  const tally = pollTally(poll({}));
  assert.equal(tally.voters, 0);
  assert.equal(tally.most, 0);
});

test("an open undisclosed poll shows only the account's own choice", () => {
  const tally = pollTally({
    ...poll({}),
    kind: 'undisclosed',
    ownAnswers: ['salad'],
  });
  assert.equal(tally.voters, 0);
  assert.equal(tally.counts.size, 0);
  assert.deepEqual(Array.from(tally.mine), ['salad']);
});

test('one choice moves, and a second click on it changes nothing', () => {
  assert.deepEqual(nextSelection(new Set(), 'soup', 1), ['soup']);
  assert.deepEqual(nextSelection(new Set(['soup']), 'salad', 1), ['salad']);
  assert.equal(nextSelection(new Set(['soup']), 'soup', 1), undefined);
});

test('several choices add up to the limit', () => {
  assert.deepEqual(nextSelection(new Set(['soup']), 'salad', 2), ['soup', 'salad']);
  assert.equal(nextSelection(new Set(['soup', 'salad']), 'bread', 2), undefined);
  assert.deepEqual(nextSelection(new Set(['soup', 'salad']), 'soup', 2), ['salad']);
});

test('a vote names the poll and the answers chosen', () => {
  assert.deepEqual(pollResponse('$poll', ['soup']), {
    eventType: 'org.matrix.msc3381.poll.response',
    content: {
      'm.relates_to': { rel_type: 'm.reference', event_id: '$poll' },
      'org.matrix.msc3381.poll.response': { answers: ['soup'] },
    },
  });
});

test('closing a poll leaves a line for clients without polls', () => {
  const end = pollEnd('$poll', 'Lunch?');
  assert.equal(end.eventType, 'org.matrix.msc3381.poll.end');
  assert.equal(end.content.body, 'Lunch? (poll ended)');
  assert.deepEqual(end.content['org.matrix.msc3381.poll.end'], {});
  assert.deepEqual(end.content['m.relates_to'], { rel_type: 'm.reference', event_id: '$poll' });
});
