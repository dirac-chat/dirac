// The sample server configurations (web/docker-nginx.conf, web/contrib) send
// the client with the headers of web/page-policy.json, as web/public/_headers
// does, and answer with every file the build has.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { effectiveHeaders } from '../web/deploymentHeaders.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const shipped = read('web/public/_headers');

const PATHS = [
  '/',
  '/index.html',
  '/sso-return.html',
  '/web-build.json',
  '/web-asset-history.json',
  '/pdfjs/cmaps/78-H.bcmap',
  '/public/element-call/index.html',
  '/public/element-call',
  '/public/element-call-elsewhere/',
];

/** What an nginx configuration's `add_header` lines send with a path, its `map`s read. */
const nginxHeaders = (config) => {
  const maps = new Map(
    [...config.matchAll(/^map \$uri \$(\w+) \{\n([^}]*)\}/gm)].map(([, name, body]) => [
      name,
      [...body.matchAll(/^\s*(\S+) "([^"]*)";$/gm)].map(([, key, value]) => ({ key, value })),
    ])
  );
  const valueOf = (name, path) => {
    const rows = maps.get(name);
    const row =
      rows.find(({ key }) => key === path) ??
      rows.find(({ key }) => key.startsWith('~') && new RegExp(key.slice(1)).test(path)) ??
      rows.find(({ key }) => key === 'default');
    return row.value;
  };
  const added = [...config.matchAll(/^\s*add_header (\S+) (?:\$(\w+)|"([^"]*)") always;$/gm)];
  return (path) =>
    new Map(
      added
        .map(([, header, map, value]) => [
          header.toLowerCase(),
          map === undefined ? value : valueOf(map, path),
        ])
        .filter(([, value]) => value !== '')
    );
};

/** The same of a Caddyfile's `header` lines, their matchers read. */
const caddyHeaders = (config) => {
  const matchers = new Map(
    [...config.matchAll(/^ {2}@(\w+) (not )?path (.+)$/gm)].map(([, name, not, patterns]) => [
      name,
      (path) =>
        patterns
          .split(' ')
          .some((one) => (one.endsWith('*') ? path.startsWith(one.slice(0, -1)) : path === one)) !==
        !!not,
    ])
  );
  const lines = [...config.matchAll(/^ {2}header (?:@(\w+) )?(\S+) "([^"]*)"$/gm)].map(
    ([, matcher, name, value]) => ({ matcher, name, value })
  );
  for (const [, matcher, body] of config.matchAll(/^ {2}header @(\w+) \{\n([^}]*)\}/gm)) {
    for (const [, name, value] of body.matchAll(/^\s*(\S+) "([^"]*)"$/gm))
      lines.push({ matcher, name, value });
  }
  return (path) =>
    new Map(
      lines
        .filter(({ matcher }) => matcher === undefined || matchers.get(matcher)(path))
        .map(({ name, value }) => [name.toLowerCase(), value])
    );
};

/** What the web client's own host sends, and that other sites are not told the client's address. */
const wanted = (path) => new Map(effectiveHeaders(shipped, path)).set('referrer-policy', 'same-origin');

const sorted = (headers) => Object.fromEntries([...headers].sort(([a], [b]) => (a < b ? -1 : 1)));

for (const [file, headersOf] of [
  ['web/docker-nginx.conf', nginxHeaders],
  ['web/contrib/nginx/dirac.domain.tld.conf', nginxHeaders],
  ['web/contrib/caddy/caddyfile', caddyHeaders],
]) {
  test(`${file} sends every path what the web client's own host sends`, () => {
    const sent = headersOf(read(file));
    PATHS.forEach((path) =>
      assert.deepEqual(sorted(sent(path)), sorted(wanted(path)), path)
    );
  });
}

test('every file of the build is answered with itself', () => {
  for (const file of ['web/docker-nginx.conf', 'web/contrib/nginx/dirac.domain.tld.conf']) {
    const config = read(file);
    assert.match(config, /location \/ \{\s*try_files \$uri \/index\.html;\s*\}/, file);
    assert.doesNotMatch(config, /rewrite /, file);
  }
  assert.match(read('web/contrib/caddy/caddyfile'), /not file \{path\}\n {2}\}\n {2}rewrite @pages \/index\.html\n {2}file_server/);
});
