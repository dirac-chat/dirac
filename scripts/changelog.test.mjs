import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangelogError, compareReleaseTags, extract, parse, release, today } from './changelog.mjs';

const sample = [
  '# Changelog',
  '',
  'User-visible changes, newest first.',
  '',
  '## [Unreleased]',
  '',
  '### Fixed',
  '',
  '- A pending fix.',
  '',
  '## [v1.2.0] - 2026-03-28',
  '',
  '### Added',
  '',
  '- Polls.',
  '',
  '## [v1.1.3] - 2026-02-25',
  '',
  '- First notes.',
  '',
].join('\n');

const without = (text, start, end) => text.slice(0, text.indexOf(start)) + text.slice(text.indexOf(end));

test('orders release tags numerically and rejects invalid tags', () => {
  assert.ok(compareReleaseTags('v1.9.9', 'v1.10.0') < 0);
  assert.ok(compareReleaseTags('v2.0.0', 'v1.10.0') > 0);
  assert.ok(compareReleaseTags('v2.0.10', 'v2.0.9') > 0);
  assert.equal(compareReleaseTags('v2.0.0', 'v2.0.0'), 0);
  assert.throws(() => compareReleaseTags('v2.0.0', 'v2.0.0-rc.1'), /not a release tag/);
});

test('parses the intro, the unreleased notes and every release', () => {
  const { intro, unreleased, releases } = parse(sample);
  assert.equal(intro, 'User-visible changes, newest first.');
  assert.equal(unreleased, '### Fixed\n\n- A pending fix.');
  assert.deepEqual(releases.map((entry) => [entry.tag, entry.date]), [['v1.2.0', '2026-03-28'], ['v1.1.3', '2026-02-25']]);
});

test('accepts CRLF files and an empty unreleased section', () => {
  const empty = without(sample, '### Fixed', '## [v1.2.0]');
  assert.equal(parse(empty.replace(/\n/g, '\r\n')).unreleased, '');
});

test('rejects files that release tooling could misread', () => {
  const broken = {
    'a missing title': sample.replace('# Changelog', '# Notes'),
    'a missing unreleased section': sample.replace('## [Unreleased]', '## [v1.3.0] - 2026-04-01'),
    'a heading without a date': sample.replace('## [v1.2.0] - 2026-03-28', '## [v1.2.0]'),
    'a heading without the v': sample.replace('[v1.2.0]', '[1.2.0]'),
    'an impossible date': sample.replace('2026-03-28', '2026-02-30'),
    'an empty release': sample.replace('### Added\n\n- Polls.\n', ''),
    'releases out of order': sample.replace('[v1.2.0]', '[v1.1.2]'),
    'a repeated release': sample.replace('[v1.1.3]', '[v1.2.0]'),
    'a second title': sample.replace('## [v1.1.3]', '# Older\n\n## [v1.1.3]'),
  };
  for (const [what, text] of Object.entries(broken)) {
    assert.throws(() => parse(text), ChangelogError, what);
  }
});

test('extracts exactly one release, with or without the v', () => {
  assert.equal(extract(sample, 'v1.2.0'), '### Added\n\n- Polls.\n');
  assert.equal(extract(sample, '1.1.3'), '- First notes.\n');
  assert.throws(() => extract(sample, 'v9.9.9'), /no section for v9\.9\.9/);
  assert.throws(() => extract(sample, 'latest'), ChangelogError);
});

test('release turns the unreleased notes into a dated section and leaves a fresh one', () => {
  const next = release(sample, '1.3.0', '2026-04-02');
  const { unreleased, releases } = parse(next);
  assert.equal(unreleased, '');
  assert.deepEqual([releases[0].tag, releases[0].date, releases[0].notes], ['v1.3.0', '2026-04-02', '### Fixed\n\n- A pending fix.']);
  assert.equal(releases.length, 3);
  assert.equal(extract(next, 'v1.2.0'), extract(sample, 'v1.2.0'));
});

test('release keeps CRLF line endings', () => {
  const next = release(sample.replace(/\n/g, '\r\n'), 'v1.3.0', '2026-04-02');
  assert.ok(!/[^\r]\n/.test(next));
  assert.equal(parse(next).releases[0].tag, 'v1.3.0');
});

test('release refuses an empty section, an old version and a bad date', () => {
  const empty = without(sample, '### Fixed', '## [v1.2.0]');
  assert.throws(() => release(empty, '1.3.0', '2026-04-02'), /nothing to release/);
  assert.throws(() => release(sample, '1.2.0', '2026-04-02'), /not newer/);
  assert.throws(() => release(sample, '1.1.9', '2026-04-02'), /not newer/);
  assert.throws(() => release(sample, '1.3.0', 'April 2'), /not a date/);
  assert.throws(() => release(sample, 'next', '2026-04-02'), /not a version/);
});

test('the default release date is the Pacific calendar day', () => {
  assert.equal(today(new Date('2026-10-02T03:00:00Z')), '2026-10-01');
  assert.equal(today(new Date('2026-10-02T08:00:00Z')), '2026-10-02');
});
