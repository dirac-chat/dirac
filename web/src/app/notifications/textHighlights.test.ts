import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToDOM as parse } from 'html-react-parser';
import { ChildNode, Text, isText, hasChildren } from 'domhandler';
import {
  MAX_TEXT_RANGES,
  textHighlightRanges,
  htmlTextHighlightRanges,
  searchTextRanges,
  HighlightTerm,
} from './textHighlights';
import { matchesRecentMention, hasExplicitUserMention } from './mentions';
import { eachGrapheme, fallbackGraphemes } from './graphemes';

test('ranges preserve original case, Unicode offsets and whitespace while avoiding substrings', () => {
  const text = 'testament TEST cafe\u0301 release\n  train';
  const terms: HighlightTerm[] = ['test', 'café', 'release train'].map((value) => ({
    text: value,
    mode: 'whole_word',
  }));
  assert.deepEqual(
    textHighlightRanges(text, terms).map(({ start, end }) => text.slice(start, end)),
    ['TEST', 'cafe\u0301', 'release\n  train']
  );
});

test('inline ranges preserve decomposed Hangul and contextual Greek letter casing', () => {
  const text = '한'.normalize('NFD');
  assert.deepEqual(textHighlightRanges(text, [{ text: '한', mode: 'whole_word' }]), [
    { start: 0, end: text.length },
  ]);
  assert.deepEqual(textHighlightRanges('ΟΣ', [{ text: 'ος', mode: 'whole_word' }]), [
    { start: 0, end: 2 },
  ]);
});

test('a message has a limited number of marks, the first ones', () => {
  const terms: HighlightTerm[] = [{ text: 'test', mode: 'whole_word' }];
  const text = 'Test '.repeat(MAX_TEXT_RANGES + 100);
  const last = { start: (MAX_TEXT_RANGES - 1) * 5, end: MAX_TEXT_RANGES * 5 - 1 };
  const found = [textHighlightRanges(text, terms), searchTextRanges(text, /test/i)];
  found.forEach((ranges) => {
    assert.equal(ranges.length, MAX_TEXT_RANGES);
    assert.deepEqual(ranges[0], { start: 0, end: 4 });
    assert.deepEqual(ranges[ranges.length - 1], last);
  });
});

test('HTML ranges span inline formatting and do not confuse adjacent block words', () => {
  const roots = parse('<p>test<b>ament</b> re<b>lease</b> train</p><p>TEST</p>');
  const terms: HighlightTerm[] = [
    { text: 'test', mode: 'whole_word' },
    { text: 'release train', mode: 'whole_word' },
  ];
  const texts: Text[] = [];
  const visit = (node: ChildNode) => {
    if (isText(node)) texts.push(node);
    else if (hasChildren(node)) node.children.forEach(visit);
  };
  roots.forEach(visit);
  const highlighted = texts.flatMap((node) =>
    htmlTextHighlightRanges(node, terms).map(({ start, end }) => node.data.slice(start, end))
  );
  assert.deepEqual(highlighted, ['re', 'lease', ' train', 'TEST']);
});

test('Recent Mentions defaults to explicit metadata or legacy user links, with names opt-in', () => {
  const user = '@test:example.org';
  const plain = { body: 'Hello Test' };
  assert.equal(matchesRecentMention(plain, user), false);
  assert.equal(matchesRecentMention(plain, user, ['test']), true);
  assert.equal(matchesRecentMention({ body: 'testament' }, user, ['test']), false);
  assert.equal(hasExplicitUserMention({ 'm.mentions': { user_ids: [user] } }, user), true);
  assert.equal(
    hasExplicitUserMention(
      { format: 'org.matrix.custom.html', formatted_body: '<a href="https://matrix.to/#/@test:example.org">Test</a>' },
      user
    ),
    true
  );
  assert.equal(
    hasExplicitUserMention(
      {
        formatted_body:
          '<mx-reply><a href="https://matrix.to/#/@test:example.org">Test</a></mx-reply>Thanks',
      },
      user
    ),
    false
  );
  assert.equal(
    hasExplicitUserMention(
      {
        'm.mentions': {},
        formatted_body: '<a href="https://matrix.to/#/@test:example.org">Test</a>',
      },
      user
    ),
    false
  );
});

test('a text is taken apart like the segmenter does it, ASCII without asking', () => {
  const text = 'ab 1\ufe0f\u20e3 cafe\u0301\r\nx\r\n\u0600' + '12 👩‍👩‍👧‍👦z 👍🏽🇬🇧q\r';
  const found: string[] = [];
  eachGrapheme(text, (start, end) => found.push(text.slice(start, end)));
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  assert.deepEqual(
    found,
    Array.from(segmenter.segment(text), ({ segment }) => segment)
  );
});

test('keyword and search ranges preserve joined emoji, flags, modifiers and combining characters', () => {
  [['👩‍👩‍👧‍👦', '👩'], ['👍🏽', '👍'], ['🇬🇧', '🇬'], ['e\u0301', 'é']].forEach(([body, query]) => {
    assert.deepEqual(textHighlightRanges(body, [{ text: query, mode: 'substring' }]), [{ start: 0, end: body.length }]);
  });
  assert.deepEqual(searchTextRanges('👩‍👩‍👧‍👦', /👩/gu), [
    { start: 0, end: 11 }, { start: 0, end: 11 },
  ]);
  assert.deepEqual(fallbackGraphemes('x👩‍👩‍👧‍👦👍🏽🇬🇧e\u0301').map((part) => part.segment),
    ['x', '👩‍👩‍👧‍👦', '👍🏽', '🇬🇧', 'e\u0301']);
});

test('images contribute the same text to matching and rendered ranges', () => {
  const roots = parse('re<img src="mxc://local/example" alt=":smile:">lease');
  const terms: HighlightTerm[] = [{ text: 'release', mode: 'whole_word' }];
  const ranges = roots.filter(isText).flatMap((node) => htmlTextHighlightRanges(node, terms));
  assert.deepEqual(ranges, []);
});
