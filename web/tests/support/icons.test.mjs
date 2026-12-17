import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Icon, Icons } from 'folds';
import { Icons as sourceIcons } from '../../folds/src/components/icon/Icons.tsx';

// Fingerprints of the 131 keys and the SVG paths in the original Folds catalog.
const upstream = JSON.parse(
  readFileSync(
    new URL('../../folds/scripts/upstream-icon-fingerprints.json', import.meta.url),
    'utf8'
  )
);
const upstreamPaths = new Set(upstream.paths);
const PRUNED_UPSTREAM_KEYS = new Set([
  'ArrowDropBottom',
  'ArrowDropLeft',
  'ArrowDropRight',
  'ArrowDropTop',
  'ArrowTop',
  'Bookmark',
  'Category',
  'Funnel',
  'HashPlus',
  'HashSearch',
  'Heart',
  'Inbox',
  'NoEntry',
  'SpaceSearch',
  'Star',
  'Sun',
  'ThreadReply',
  'ThreadUnread',
]);
const expectedKeys = [...upstream.keys, 'MessageSearch']
  .filter((key) => !PRUNED_UPSTREAM_KEYS.has(key))
  .sort();

function fingerprint(path) {
  const tokens = path.match(/[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?|[a-z]/gi);
  return createHash('sha256').update(tokens.join(' ')).digest('hex');
}

for (const [label, catalog] of [
  ['Folds source', sourceIcons],
  ['Folds distribution', Icons],
]) {
  test(`${label} keeps every icon key and replaces every original path`, () => {
    assert.deepEqual(Object.keys(catalog).sort(), expectedKeys);
    for (const [key, icon] of Object.entries(catalog)) {
      for (const filled of [false, true]) {
        const { type, props } = icon(filled);
        assert.equal(type, 'path', key);
        assert.equal(props.fill, 'currentColor', key);
        assert.ok(/^M[\d.-]/.test(props.d), key);
        assert.ok(!upstreamPaths.has(fingerprint(props.d)), `Upstream path in ${key}`);
      }
    }

    for (const key of upstream.filled) {
      if (PRUNED_UPSTREAM_KEYS.has(key)) continue;
      assert.notEqual(catalog[key](false).props.d, catalog[key](true).props.d, key);
    }
  });
}

test('Folds distributes the current icon paths', () => {
  for (const key of expectedKeys) {
    for (const filled of [false, true]) {
      assert.equal(Icons[key](filled).props.d, sourceIcons[key](filled).props.d, key);
    }
  }
});

test('icon components retain the view box, labels and locator attributes', async () => {
  // The app passes these through on several icons (labels, test locators).
  const props = {
    src: Icons.MessageSearch,
    'aria-label': 'Search Messages',
    'data-testid': 'search-icon',
  };
  // Render with the React the built bundle resolves: Folds' own copy when
  // web/folds/node_modules exists (after a Folds rebuild), else the web client's.
  const fromBundle = createRequire(createRequire(import.meta.url).resolve('folds'));
  const load = (name) => import(pathToFileURL(fromBundle.resolve(name)).href);
  const { createElement } = await load('react');
  const { renderToStaticMarkup } = await load('react-dom/server');
  const markup = renderToStaticMarkup(createElement(Icon, props));
  assert.match(markup, /viewBox="0 0 24 24"/);
  assert.match(markup, /aria-label="Search Messages"/);
  assert.match(markup, /data-testid="search-icon"/);
});
