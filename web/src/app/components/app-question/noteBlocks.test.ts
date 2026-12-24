import test from 'node:test';
import assert from 'node:assert/strict';
import { noteBlocks, noteParts } from './noteBlocks';

test('titles, lists and lines as a changelog has them', () => {
  assert.deepEqual(
    noteBlocks(
      '### Fixed\n\n- One thing.\n- Another,\n  on two lines.\n\nThe end\nof it.\n\nMore.'
    ),
    [
      { kind: 'title', parts: [{ text: 'Fixed' }] },
      {
        kind: 'list',
        items: [
          [{ text: 'One thing.' }],
          [{ text: 'Another,' }, { text: ' ' }, { text: 'on two lines.' }],
        ],
      },
      { kind: 'line', parts: [{ text: 'The end' }, { text: ' ' }, { text: 'of it.' }] },
      { kind: 'line', parts: [{ text: 'More.' }] },
    ]
  );
  assert.deepEqual(noteBlocks(''), []);
});

test('bold words, code and links to web pages', () => {
  assert.deepEqual(noteParts('**New:** `/me`, see [the page](https://example.org/a) now'), [
    { text: 'New:', bold: true },
    { text: ' ' },
    { text: '/me', code: true },
    { text: ', see ' },
    { text: 'the page', href: 'https://example.org/a' },
    { text: ' now' },
  ]);
  // The full stop ends the sentence, not the address.
  assert.deepEqual(noteParts('Release notes: https://example.org/v2.1.0.'), [
    { text: 'Release notes: ' },
    { text: 'https://example.org/v2.1.0', href: 'https://example.org/v2.1.0' },
    { text: '.' },
  ]);
});

test('nothing else becomes more than text', () => {
  ['<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '![a](b)', '<b>bold</b>'].forEach(
    (line) => assert.deepEqual(noteParts(line), [{ text: line }], line)
  );
});
