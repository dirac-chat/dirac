import assert from 'node:assert/strict';
import test from 'node:test';
import type { IconName, IconSrc } from 'folds';
import {
  getAllParents,
  getEventDisplayBody,
  getMentionContent,
  getOrphanParents,
  getRoomIconSrc,
  mapParentWithChildren,
  trimReplyFromBody,
  trimReplyFromFormattedBody,
} from './room';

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

test('the quote of a reply is taken off its formatted text, up to its last end', () => {
  const quote = '<mx-reply><blockquote>hi</blockquote></mx-reply>';
  assert.equal(trimReplyFromFormattedBody(`${quote}<b>hello</b>`), '<b>hello</b>');
  assert.equal(trimReplyFromFormattedBody(`${quote}${quote}hello`), 'hello');
  assert.equal(trimReplyFromFormattedBody(quote), '');
  // What stands before the quote goes with it.
  assert.equal(trimReplyFromFormattedBody(`before${quote}hello`), 'hello');
  ['<b>hello</b>', '<mx-reply>hello', ''].forEach((text) =>
    assert.equal(trimReplyFromFormattedBody(text), text)
  );
});

// The town holds the street and the park, the street the house; the house is
// in the park too.
const places = () =>
  new Map([
    ['!street', new Set(['!town'])],
    ['!park', new Set(['!town'])],
    ['!house', new Set(['!street', '!park'])],
  ]);

test('a room is in the spaces that list it and in every space around those', () => {
  const parents = getAllParents(places(), '!house');
  assert.deepEqual(Array.from(parents).sort(), ['!park', '!street', '!town']);
  assert.deepEqual(Array.from(getAllParents(places(), '!street')), ['!town']);
  assert.equal(getAllParents(places(), '!town').size, 0);
  assert.equal(getAllParents(places(), '!unknown').size, 0);
  assert.equal(getAllParents(new Map(), '!house').size, 0);
});

test('spaces that list each other are walked once, and a room is never its own parent', () => {
  const circle = new Map([
    ['!a', new Set(['!b'])],
    ['!b', new Set(['!a'])],
    ['!self', new Set(['!self'])],
    ['!room', new Set(['!a'])],
  ]);
  assert.deepEqual(Array.from(getAllParents(circle, '!a')), ['!b']);
  assert.equal(getAllParents(circle, '!self').size, 0);
  assert.deepEqual(Array.from(getAllParents(circle, '!room')).sort(), ['!a', '!b']);
  // There is no outermost space then.
  assert.deepEqual(getOrphanParents(circle, '!room'), []);
});

test('the outermost spaces of a room are those that are in no other', () => {
  assert.deepEqual(getOrphanParents(places(), '!house'), ['!town']);
  const two = places();
  two.set('!house', new Set(['!street', '!club']));
  assert.deepEqual(getOrphanParents(two, '!house').sort(), ['!club', '!town']);
  assert.deepEqual(getOrphanParents(places(), '!town'), []);
});

test("a space's rooms are added to the map given, beside the spaces they are in already", () => {
  const map = places();
  const street = map.get('!street');
  mapParentWithChildren(map, '!club', ['!house', '!bar']);
  assert.deepEqual(Array.from(map.get('!house') ?? []).sort(), ['!club', '!park', '!street']);
  assert.deepEqual(Array.from(map.get('!bar') ?? []), ['!club']);
  assert.equal(map.get('!street'), street, 'the others stay as they are');
  // Listed again, a room is not in the space twice.
  mapParentWithChildren(map, '!club', ['!bar']);
  assert.deepEqual(Array.from(map.get('!bar') ?? []), ['!club']);
  mapParentWithChildren(map, '!empty', []);
  assert.equal(map.has('!empty'), false);
});

test('a space that lists one it is in does not become its parent', () => {
  const map = places();
  mapParentWithChildren(map, '!street', ['!town', '!shop']);
  assert.equal(map.has('!town'), false);
  assert.deepEqual(Array.from(map.get('!shop') ?? []), ['!street']);
});

test("a room's icon tells its kind and who may join", () => {
  // Each icon stands for its own name here.
  const icons = new Proxy({} as Record<IconName, IconSrc>, {
    get: (_, name) => name as unknown as IconSrc,
  });
  const cases: [string | undefined, string | undefined, IconName][] = [
    [undefined, 'public', 'HashGlobe'],
    [undefined, 'invite', 'HashLock'],
    [undefined, 'knock', 'HashLock'],
    [undefined, 'private', 'HashLock'],
    [undefined, 'restricted', 'Hash'],
    [undefined, 'knock_restricted', 'Hash'],
    [undefined, undefined, 'Hash'],
    ['m.space', 'public', 'SpaceGlobe'],
    ['m.space', 'invite', 'SpaceLock'],
    ['m.space', 'knock', 'SpaceLock'],
    ['m.space', 'private', 'SpaceLock'],
    ['m.space', 'restricted', 'Space'],
    ['m.space', 'knock_restricted', 'Space'],
    ['m.space', undefined, 'Space'],
    // A voice room looks the same whoever may join.
    ['org.matrix.msc3417.call', 'public', 'VolumeHigh'],
    ['org.matrix.msc3417.call', 'invite', 'VolumeHigh'],
    ['org.matrix.msc3417.call', undefined, 'VolumeHigh'],
    // A kind of room we do not know is a room.
    ['org.example.board', 'public', 'HashGlobe'],
    ['org.example.board', undefined, 'Hash'],
  ];
  cases.forEach(([type, rule, icon]) =>
    assert.equal(getRoomIconSrc(icons, type, rule) as unknown, icon, `${type} ${rule}`)
  );
});

test('the text shown for an event is its body, if it has one', () => {
  assert.equal(getEventDisplayBody('m.room.message', { body: 'hello' }), 'hello');
  assert.equal(getEventDisplayBody('m.sticker', { body: 'Waving cat' }), 'Waving cat');
  assert.equal(getEventDisplayBody('m.poll.start', { body: '1. Tea 2. Milk' }), '1. Tea 2. Milk');
  [{}, { body: '' }, { body: 7 }].forEach((content) =>
    assert.equal(getEventDisplayBody('m.room.message', content), undefined)
  );
});

test('the plain text of a message tells a spoiler by its name', () => {
  const content = {
    body: 'it was the cook',
    formatted_body: 'it was <SPAN DATA-MX-SPOILER="who">the cook</SPAN>',
  };
  assert.equal(getEventDisplayBody('m.room.message', content), 'it was [Spoiler: who]');
});

test('a sticker or a poll without a body is named', () => {
  assert.equal(getEventDisplayBody('m.sticker', {}), 'Sticker');
  assert.equal(getEventDisplayBody('m.sticker', { body: '' }), 'Sticker');

  assert.equal(
    getEventDisplayBody('m.poll.start', {
      'm.poll': { question: { 'm.text': [{ body: 'Tea?' }] }, answers: [] },
    }),
    'Poll: Tea?'
  );
  assert.equal(
    getEventDisplayBody('org.matrix.msc3381.poll.start', {
      'org.matrix.msc3381.poll.start': {
        question: { 'org.matrix.msc1767.text': 'Tea?' },
        answers: [],
      },
    }),
    'Poll: Tea?'
  );
  ['m.poll.start', 'org.matrix.msc3381.poll.start'].forEach((type) =>
    assert.equal(getEventDisplayBody(type, {}), 'Poll')
  );
  ['m.poll.end', 'org.matrix.msc3381.poll.end'].forEach((type) => {
    assert.equal(getEventDisplayBody(type, { 'm.text': [{ body: 'Tea won' }] }), 'Tea won');
    assert.equal(getEventDisplayBody(type, {}), 'Poll ended');
  });
  assert.equal(getEventDisplayBody('m.poll.response', {}), undefined);
});

test('an event of a type made up to confuse is not named', () => {
  ['constructor', 'toString', '__proto__', ''].forEach((type) =>
    assert.equal(getEventDisplayBody(type, {}), undefined, type)
  );
});

test('mentions name the people and the room only where there are any', () => {
  assert.deepEqual(getMentionContent([], false), {});
  assert.deepEqual(getMentionContent(['@ann:example.org'], false), {
    user_ids: ['@ann:example.org'],
  });
  assert.deepEqual(getMentionContent([], true), { room: true });
  assert.deepEqual(getMentionContent(['@bo:example.org', '@ann:example.org'], true), {
    user_ids: ['@bo:example.org', '@ann:example.org'],
    room: true,
  });
});

test('the spaces of a room come in its order, each before the next with all around it', () => {
  const map = new Map([
    ['!room', new Set(['!first', '!second', '!third'])],
    ['!first', new Set(['!around first', '!third'])],
    ['!second', new Set(['!around second', '!around first'])],
    ['!third', new Set(['!around third'])],
  ]);
  assert.deepEqual(Array.from(getAllParents(map, '!room')), [
    '!first',
    '!around first',
    '!third',
    '!around third',
    '!second',
    '!around second',
  ]);
  // The room opens in the first of these.
  assert.deepEqual(getOrphanParents(map, '!room'), [
    '!around first',
    '!around third',
    '!around second',
  ]);
});

test('a space that lists itself does not get lost inside itself', () => {
  const map = places();
  mapParentWithChildren(map, '!town', ['!town', '!hall']);
  assert.equal(map.has('!town'), false);
  assert.deepEqual(getOrphanParents(map, '!hall'), ['!town']);
});

test('what only looks like the quote of a reply stays', () => {
  [
    '> <> hi\n\nhello',
    '> <@alice:example.org>hi\n\nhello',
    '> * <@alice:example.org> waves\n\nhello',
    ' > <@alice:example.org> hi\n\nhello',
    '> <@alice:example.org\n> hi\n\nhello',
    '> <@alice:example.org> hi\n> there',
  ].forEach((text) => assert.equal(trimReplyFromBody(text), text));
});

test('awkward texts take no longer than others of their length', () => {
  const size = 64 * 1024;
  const start = performance.now();
  const whole = [
    `> <${'>'.repeat(size)}`,
    `> <${'<'.repeat(size)}\n\nhello`,
    `> <a> b\n${'>\n'.repeat(size)}c`,
    `> <a> ${'> '.repeat(size)}`,
    '\n'.repeat(size),
  ];
  whole.forEach((text) => assert.equal(trimReplyFromBody(text), text));
  assert.equal(trimReplyFromBody(`> <a> b\n${'>\n'.repeat(size)}\nc`), 'c');
  trimReplyFromFormattedBody('</mx-reply'.repeat(size));
  trimReplyFromFormattedBody('<mx-reply>'.repeat(size));
  assert.ok(performance.now() - start < 200);
});
