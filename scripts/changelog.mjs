#!/usr/bin/env node
// Keeps CHANGELOG.md machine-readable and feeds release notes from it.
//
//   node scripts/changelog.mjs validate
//   node scripts/changelog.mjs extract <tag> [--out <file>]   notes for the GitHub release
//   node scripts/changelog.mjs release <version> [--date YYYY-MM-DD]
//                                                              turns [Unreleased] into that version's section
//
// Layout: "# Changelog", an intro, "## [Unreleased]", then "## [vX.Y.Z] - YYYY-MM-DD" sections, newest first.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const TITLE = '# Changelog';
const UNRELEASED = '## [Unreleased]';
const RELEASE_HEADING = /^## \[v(\d+)\.(\d+)\.(\d+)\] - (\d{4})-(\d{2})-(\d{2})$/;
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

export class ChangelogError extends Error {}

const compare = (a, b) => a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2];

export function compareReleaseTags(first, second) {
  const versionOf = (tag) => {
    const version = VERSION.exec(tag);
    if (!version) throw new ChangelogError(`not a release tag: ${tag}`);
    return { parts: version.slice(1).map(Number) };
  };
  return compare(versionOf(first), versionOf(second));
}

function isRealDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// Returns { intro, unreleased, releases: [{ tag, parts, date, notes }] } or throws ChangelogError.
export function parse(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] !== TITLE) throw new ChangelogError(`the first line must be "${TITLE}"`);

  const headings = [];
  lines.forEach((line, index) => {
    if (line.startsWith('## ')) headings.push(index);
    else if (index > 0 && line.startsWith('# ')) throw new ChangelogError(`unexpected top-level heading: ${line}`);
  });
  if (headings.length === 0 || lines[headings[0]] !== UNRELEASED) {
    throw new ChangelogError(`the first section must be "${UNRELEASED}"`);
  }

  const body = (position) => {
    const end = position + 1 < headings.length ? headings[position + 1] : lines.length;
    return lines.slice(headings[position] + 1, end).join('\n').trim();
  };

  const releases = [];
  for (let position = 1; position < headings.length; position += 1) {
    const heading = lines[headings[position]];
    const match = RELEASE_HEADING.exec(heading);
    if (!match) throw new ChangelogError(`malformed release heading: ${heading}`);
    const [major, minor, patch, year, month, day] = match.slice(1).map(Number);
    if (!isRealDate(year, month, day)) throw new ChangelogError(`not a real date: ${heading}`);
    const tag = `v${major}.${minor}.${patch}`;
    const notes = body(position);
    if (!notes) throw new ChangelogError(`${tag} has no notes`);
    const release = { tag, parts: [major, minor, patch], date: heading.slice(-10), notes };
    const previous = releases[releases.length - 1];
    if (previous && compare(previous, release) <= 0) {
      throw new ChangelogError(`${tag} must come before ${previous.tag}: sections go newest first, without repeats`);
    }
    releases.push(release);
  }

  return { intro: lines.slice(1, headings[0]).join('\n').trim(), unreleased: body(0), releases };
}

export function extract(text, tag) {
  const wanted = VERSION.exec(tag);
  if (!wanted) throw new ChangelogError(`not a release tag: ${tag}`);
  const name = `v${Number(wanted[1])}.${Number(wanted[2])}.${Number(wanted[3])}`;
  const release = parse(text).releases.find((entry) => entry.tag === name);
  if (!release) throw new ChangelogError(`CHANGELOG.md has no section for ${name}`);
  return `${release.notes}\n`;
}

// A release may start with a short, plain-text warning for the native updater.
// The rest of the section stays on the GitHub release page.
export function updateWarning(notes) {
  const [heading, warning] = notes.trim().split(/\r?\n\s*\r?\n/, 2);
  if (heading !== '### Before you update') return undefined;
  if (!warning || warning.length > 360 || warning.includes('\n')) {
    throw new ChangelogError('Before you update must start with a warning of up to 360 characters on one line');
  }
  return warning;
}

// Release dates are US Pacific calendar days, so a CI run in UTC and a local run agree.
export function today(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(now);
}

export function release(text, version, date = today()) {
  const wanted = VERSION.exec(version);
  if (!wanted) throw new ChangelogError(`not a version: ${version}`);
  const parts = wanted.slice(1).map(Number);
  const tag = `v${parts.join('.')}`;
  const heading = `## [${tag}] - ${date}`;
  if (!RELEASE_HEADING.test(heading)) throw new ChangelogError(`not a date (YYYY-MM-DD): ${date}`);

  const { unreleased, releases } = parse(text);
  if (!unreleased) throw new ChangelogError('nothing to release: [Unreleased] is empty');
  if (releases[0] && compare({ parts }, releases[0]) <= 0) {
    throw new ChangelogError(`${tag} is not newer than ${releases[0].tag}`);
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  lines.splice(lines.indexOf(UNRELEASED) + 1, 0, '', heading);
  const result = lines.join(eol);
  parse(result);
  return result;
}

function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const file = join(root, 'CHANGELOG.md');
  const [command, ...rest] = argv;
  const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const text = readFileSync(file, 'utf8');

  if (command === 'validate') {
    const { releases, unreleased } = parse(text);
    console.log(`CHANGELOG.md is valid: ${releases.length} releases, latest ${releases[0]?.tag ?? 'none'}, ` +
      `[Unreleased] ${unreleased ? 'has notes' : 'is empty'}.`);
  } else if (command === 'extract' && rest[0]) {
    const notes = extract(text, rest[0]);
    const out = option('--out');
    if (out) writeFileSync(resolve(out), notes);
    else process.stdout.write(notes);
  } else if (command === 'release' && rest[0]) {
    writeFileSync(file, release(text, rest[0], option('--date')));
    console.log(`CHANGELOG.md: [Unreleased] is now v${rest[0].replace(/^v/, '')}.`);
  } else {
    throw new ChangelogError('usage: changelog.mjs validate | extract <tag> [--out <file>] | release <version> [--date YYYY-MM-DD]');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof ChangelogError)) throw error;
    console.error(`changelog: ${error.message}`);
    process.exit(1);
  }
}
