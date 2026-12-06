import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventDisplayBody } from './room';

test("a poll's end reads as its text, also without a body", () => {
  assert.equal(
    getEventDisplayBody('org.matrix.msc3381.poll.end', {
      'org.matrix.msc1767.text': 'Where to? (poll ended)',
      body: 'Where to? (poll ended)',
    }),
    'Where to? (poll ended)'
  );
  assert.equal(
    getEventDisplayBody('org.matrix.msc3381.poll.end', {
      'org.matrix.msc1767.text': 'The poll has ended. Top answer: North',
    }),
    'The poll has ended. Top answer: North'
  );
  assert.equal(getEventDisplayBody('m.poll.end', {}), 'Poll ended');
});
