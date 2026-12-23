import assert from 'node:assert/strict';
import test from 'node:test';
import { trimReplyFromBody } from './room';

test('the quote of a reply is taken off the start of its text', () => {
  assert.equal(trimReplyFromBody('> <@alice:example.org> hi\n\nhello'), 'hello');
  assert.equal(trimReplyFromBody('> <@alice:example.org> hi\n> there\n\nhello\n'), 'hello\n');
  assert.equal(trimReplyFromBody('> <@alice:example.org> a > b\n\n\nhello'), '\nhello');
});

test('a text without the quote of a reply stays whole', () => {
  [
    'hello',
    '> hi\n\nhello',
    '> <@alice:example.org> hi',
    '> <@alice:example.org> hi\nhello',
    // The message's own quote, after its own words.
    'As they said:\n> <@alice:example.org> hi\n\nhello',
  ].forEach((text) => assert.equal(trimReplyFromBody(text), text));
});

test('a long quote is read at once', () => {
  const start = performance.now();
  trimReplyFromBody(`> <@alice:example.org> ${'a > b '.repeat(10000)}`);
  trimReplyFromBody(`> <@alice:example.org> ${'a > b '.repeat(5000)}\n${'> c\n'.repeat(7000)}d`);
  assert.ok(performance.now() - start < 200);
});
