import assert from 'node:assert/strict';
import test from 'node:test';
import { PollState } from '../../../../backend/protocol.gen';
import {
  MAX_REFERENCE_PAGES,
  mayHaveVotes,
  nextSelection,
  pollEditRefusal,
  pollEnd,
  pollReferencesRequest,
  pollResponse,
  pollTally,
} from './poll';

const ME = '@ada:example.org';

const poll = (votes: Record<string, string[]>): PollState => ({
  question: 'Lunch?',
  kind: 'disclosed',
  maxSelections: 1,
  answers: [
    { id: 'soup', text: 'Soup' },
    { id: 'salad', text: 'Salad' },
  ],
  votes: Object.entries(votes).map(([answerId, voters]) => ({ answerId, voters })),
  hasBeenEdited: false,
});

test('votes are counted per answer, and voters once', () => {
  const tally = pollTally(
    poll({ soup: [ME, '@bea:example.org'], salad: ['@bea:example.org'] }),
    ME
  );
  assert.equal(tally.voters, 2);
  assert.equal(tally.counts.get('soup'), 2);
  assert.equal(tally.counts.get('salad'), 1);
  assert.equal(tally.most, 2);
  assert.deepEqual(Array.from(tally.mine), ['soup']);
});

test('a poll nobody voted in has no winner', () => {
  const tally = pollTally(poll({}), ME);
  assert.equal(tally.voters, 0);
  assert.equal(tally.most, 0);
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

test("a poll's references are asked of the homeserver, page by page", () => {
  assert.deepEqual(pollReferencesRequest('!r:example.org', '$p/1'), {
    method: 'GET',
    path: '/_matrix/client/v1/rooms/!r%3Aexample.org/relations/%24p%2F1/m.reference',
    query: [['limit', '50']],
  });
  assert.deepEqual(pollReferencesRequest('!r:example.org', '$p', 'next').query, [
    ['limit', '50'],
    ['from', 'next'],
  ]);
});

/** The homeserver's pages, each naming the next as `next_batch`. */
const pages = (...chunks: unknown[][]) => {
  const asked: Array<string | undefined> = [];
  const fetchPage = async (from?: string) => {
    asked.push(from);
    const index = from === undefined ? 0 : Number(from);
    const next = index + 1 < chunks.length ? { next_batch: `${index + 1}` } : {};
    return { chunk: chunks[index], ...next };
  };
  return { asked, fetchPage };
};
const plain = { type: 'm.room.message' };
const vote = { type: 'org.matrix.msc3381.poll.response' };

test('a poll may be changed only while the homeserver knows no vote', async () => {
  assert.equal(await mayHaveVotes(pages([]).fetchPage), false);
  assert.equal(await mayHaveVotes(pages([plain]).fetchPage), false);
  assert.equal(await mayHaveVotes(pages([vote]).fetchPage), true);
  assert.equal(await mayHaveVotes(pages([{ type: 'm.poll.response' }]).fetchPage), true);
  // In an encrypted room, any reference may be a vote.
  assert.equal(await mayHaveVotes(pages([{ type: 'm.room.encrypted' }]).fetchPage), true);
  // An answer it cannot read: assume votes.
  assert.equal(await mayHaveVotes(async () => null), true);
  assert.equal(await mayHaveVotes(async () => ({})), true);
});

test('the references are read page by page, up to a limit', async () => {
  // Pages of other references do not count as votes.
  const quiet = pages([plain], [plain], [plain]);
  assert.equal(await mayHaveVotes(quiet.fetchPage), false);
  assert.deepEqual(quiet.asked, [undefined, '1', '2']);
  // A vote on a later page counts, and nothing after it is asked.
  const later = pages([plain], [vote], [plain]);
  assert.equal(await mayHaveVotes(later.fetchPage), true);
  assert.deepEqual(later.asked, [undefined, '1']);
  // Past the limit, assume votes.
  const endless = pages(...Array.from({ length: MAX_REFERENCE_PAGES + 1 }, () => [plain]));
  assert.equal(await mayHaveVotes(endless.fetchPage), true);
  assert.equal(endless.asked.length, MAX_REFERENCE_PAGES);
  const exact = pages(...Array.from({ length: MAX_REFERENCE_PAGES }, () => [plain]));
  assert.equal(await mayHaveVotes(exact.fetchPage), false);
});

test('a poll that ended or may have votes is not changed', () => {
  assert.equal(pollEditRefusal({ ended: false, mayHaveVotes: false }), undefined);
  assert.match(pollEditRefusal({ ended: true, mayHaveVotes: false }) ?? '', /ended/);
  assert.match(pollEditRefusal({ ended: false, mayHaveVotes: true }) ?? '', /voted/);
});
