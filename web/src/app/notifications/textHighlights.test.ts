import assert from 'node:assert/strict';
import test from 'node:test';
import parse from 'html-dom-parser';
import { ChildNode, Text, isText, hasChildren } from 'domhandler';
import { textHighlightRanges, htmlTextHighlightRanges, HighlightTerm } from './textHighlights';
import { matchesRecentMention, hasExplicitUserMention } from './mentions';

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
      { formatted_body: '<a href="https://matrix.to/#/@test:example.org">Test</a>' },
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
