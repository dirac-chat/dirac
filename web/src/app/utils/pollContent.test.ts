import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extensibleText,
  pollEditEvent,
  pollStartEvent,
  readPollStart,
  textOf,
} from './pollContent';

// A poll in the stable form, as MSC3381 writes it.
const stable = {
  'm.text': [{ body: 'Lunch?\n1. Soup\n2. Salad' }],
  'm.poll': {
    question: { 'm.text': [{ mimetype: 'text/html', body: '<b>Lunch?</b>' }, { body: 'Lunch?' }] },
    kind: 'm.undisclosed',
    max_selections: 2,
    answers: [
      { 'm.id': 'soup', 'm.text': [{ body: 'Soup' }] },
      { 'm.id': 'salad', 'm.text': [{ body: 'Salad' }] },
    ],
  },
};

const unstable = {
  'org.matrix.msc1767.text': 'Lunch?',
  'org.matrix.msc3381.poll.start': {
    question: { 'org.matrix.msc1767.text': 'Lunch?' },
    kind: 'org.matrix.msc3381.poll.disclosed',
    max_selections: 1,
    answers: [
      { id: 'soup', 'org.matrix.msc1767.text': 'Soup' },
      { id: 'salad', 'org.matrix.msc1767.text': 'Salad' },
    ],
  },
};

test('a text is read as a string or as the stable form of plain representations', () => {
  assert.equal(extensibleText('Lunch?'), 'Lunch?');
  assert.equal(extensibleText([{ mimetype: 'text/html', body: '<b>x</b>' }, { body: 'x' }]), 'x');
  assert.equal(extensibleText([]), undefined);
  // A stable poll end has only its required text.
  assert.equal(textOf({ 'm.text': [{ body: 'The poll has ended' }] }), 'The poll has ended');
});

test('a poll is read in either form', () => {
  assert.deepEqual(readPollStart(stable), {
    question: 'Lunch?',
    answers: [
      { id: 'soup', text: 'Soup' },
      { id: 'salad', text: 'Salad' },
    ],
    maxSelections: 2,
    undisclosed: true,
    stable: true,
  });
  const read = readPollStart(unstable);
  assert.equal(read?.question, 'Lunch?');
  assert.equal(read?.undisclosed, false);
  assert.equal(read?.stable, false);
  assert.equal(readPollStart({ body: 'hi' }), undefined);
});

test('a poll of a kind not known keeps its votes to itself', () => {
  const unknown = {
    'org.matrix.msc3381.poll.start': {
      ...unstable['org.matrix.msc3381.poll.start'],
      kind: 'org.example.secret',
    },
  };
  assert.equal(readPollStart(unknown)?.undisclosed, true);
});

test('a change of a poll goes in the form it was sent in, keeping its answer ids', () => {
  const poll = readPollStart(stable)!;
  const change = pollEditEvent('$poll', poll, 'Lunch?', poll.stable);
  assert.equal(change.eventType, 'm.poll.start');
  assert.deepEqual(change.content['m.relates_to'], { rel_type: 'm.replace', event_id: '$poll' });
  const replaced = readPollStart(change.content['m.new_content'] as Record<string, unknown>);
  assert.deepEqual(replaced, poll);

  const old = readPollStart(unstable)!;
  const unstableChange = pollEditEvent('$poll', old, 'Lunch?', old.stable);
  assert.equal(unstableChange.eventType, 'org.matrix.msc3381.poll.start');
  assert.deepEqual(readPollStart(unstableChange.content), old);
  assert.equal(pollStartEvent(old, 'Lunch?', false).content.body, 'Lunch?');
});
