import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VersionLabel } from './VersionLabel';

const version = '1.2.3';
const sourceUrl = 'https://github.com/dirac-chat/dirac';

test('shows seven characters and links to the full build commit', () => {
  const commit = 'abcdef0123456789abcdef0123456789abcdef01';
  const html = renderToStaticMarkup(createElement(VersionLabel, { version, commit, sourceUrl }));

  assert.match(html, /^v1\.2\.3 \(<a /);
  assert.ok(html.includes(`href="${sourceUrl}/commit/${commit}"`));
  assert.match(html, />abcdef0<\/a>\)$/);
});

test('shows only the version when the build commit is unknown', () => {
  const html = renderToStaticMarkup(
    createElement(VersionLabel, { version, commit: '', sourceUrl })
  );

  assert.equal(html, 'v1.2.3');
});
