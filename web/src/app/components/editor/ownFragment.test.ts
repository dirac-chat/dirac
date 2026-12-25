import test from 'node:test';
import assert from 'node:assert/strict';
import { isOwnFragment } from './ownFragment';

const words = (type: string, text = 'one') => ({ type, children: [{ text }] });
const piece = (fields: object) => ({ children: [{ text: '' }], ...fields });
const line = (...children: object[]) => [{ type: 'paragraph', children }];

test('what the message box makes is its own', () => {
  const formatted = { text: 'a', bold: true, code: true, spoiler: true, spoilerReason: 'end' };
  [
    [],
    [{ text: 'one' }],
    line(formatted, { text: '' }),
    [{ ...words('heading'), level: 3 }],
    [{ type: 'block-quote', children: [words('quote-line'), words('quote-line')] }],
    [{ type: 'code-block', children: [words('code-line')] }],
    [{ type: 'ordered-list', children: [words('list-item')] }],
    [{ type: 'unordered-list', children: [words('list-item')] }],
    line(piece({ type: 'mention', id: '@ada:example.org', name: '@Ada', highlight: false })),
    line(
      piece({
        type: 'mention',
        id: '!hall:example.org',
        name: '#Hall',
        highlight: true,
        eventId: '$event',
        viaServers: ['example.org'],
      })
    ),
    line(piece({ type: 'emoticon', key: '🌱', shortcode: 'seedling' })),
    line(piece({ type: 'command', command: 'me' })),
    // A line with an emoji made code, and lines pasted into a list, a quote or code.
    [
      {
        type: 'code-block',
        children: [
          {
            type: 'code-line',
            children: [
              { text: 'a' },
              piece({ type: 'emoticon', key: '🌱', shortcode: 'seedling' }),
              piece({ type: 'mention', id: '@ada:example.org', name: '@Ada', highlight: false }),
            ],
          },
        ],
      },
    ],
    [{ type: 'unordered-list', children: [words('list-item'), words('paragraph')] }],
    [{ type: 'ordered-list', children: [{ ...words('heading'), level: 1 }, words('paragraph')] }],
    [{ type: 'unordered-list', children: [words('list-item'), words('quote-line')] }],
    [{ type: 'block-quote', children: [words('quote-line'), words('paragraph')] }],
    [{ type: 'code-block', children: [words('code-line'), words('paragraph')] }],
    [
      {
        type: 'unordered-list',
        children: [{ type: 'block-quote', children: [words('quote-line')] }],
      },
    ],
  ].forEach((nodes) => assert.ok(isOwnFragment(nodes), JSON.stringify(nodes)));
});

test('what another editor made, or a node that lacks something, is not', () => {
  [
    'one',
    { type: 'paragraph' },
    [null],
    [words('line')],
    [words('constructor')],
    [{ type: 'paragraph' }],
    [{ type: 'paragraph', children: [] }],
    line({ text: 'a', color: 'red' }),
    line({ text: 1 }),
    line({ text: 'a', bold: 'yes' }),
    line(words('paragraph')),
    [{ ...words('heading'), level: 4 }],
    [words('ordered-list')],
    [{ type: 'code-block', children: [{ text: 'a' }] }],
    [{ type: 'code-block', children: [words('line')] }],
    [{ type: 'unordered-list', children: [words('list-item'), words('heading')] }],
    line(piece({ type: 'emoticon' })),
    line(piece({ type: 'emoticon', key: '🌱' })),
    line(piece({ type: 'mention', id: '@ada:example.org', highlight: false })),
    line(
      piece({
        type: 'mention',
        id: '@ada:example.org',
        name: '@Ada',
        highlight: false,
        viaServers: 'example.org',
      })
    ),
    line(piece({ type: 'command' })),
  ].forEach((nodes) => assert.ok(!isOwnFragment(nodes), JSON.stringify(nodes)));
});
