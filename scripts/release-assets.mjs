#!/usr/bin/env node
// Turns the build jobs' output into the files attached to a GitHub release:
// installers under stable names (so "releases/latest/download/<name>" links never change),
// the signed updater payloads, and latest.json, the manifest the in-app updater reads.
//
//   node scripts/release-assets.mjs <built files dir> <output dir> <tag> <owner/repo> <notes file>
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { updateWarning } from './changelog.mjs';
import { isTag } from './version.mjs';

// What each platform must deliver. `updater` names the keys of latest.json served by that file.
// Debian and RPM installations need their own signed payloads.
export const ASSETS = [
  { pattern: /-setup\.exe$/, name: 'Dirac_x64-setup.exe', updater: ['windows-x86_64'] },
  { pattern: /\.AppImage$/, name: 'Dirac_x86_64.AppImage', updater: ['linux-x86_64'] },
  { pattern: /\.deb$/, name: 'Dirac_amd64.deb', updater: ['linux-x86_64-deb'] },
  { pattern: /\.rpm$/, name: 'Dirac_x86_64.rpm', updater: ['linux-x86_64-rpm'] },
  { pattern: /\.dmg$/, name: 'Dirac_universal.dmg' },
  { pattern: /\.app\.tar\.gz$/, name: 'Dirac_universal.app.tar.gz', updater: ['darwin-x86_64', 'darwin-aarch64'] },
  { pattern: /\.apk$/, name: 'Dirac.apk' },
];

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
  );
}

/** The most of a version's notes that goes into latest.json, which every running app fetches. */
const CHANGES_LIMIT = 40_000;

/**
 * What the app's own update dialog shows of a version: its changelog section, cut after a whole
 * line when it is beyond any there was, and where the versions before it are, for who skipped some.
 */
export function changesOf(fullNotes, repository) {
  const text = fullNotes.trim();
  if (!text) return undefined;
  const end = text.length > CHANGES_LIMIT ? text.lastIndexOf('\n', CHANGES_LIMIT) : text.length;
  const shown = text.slice(0, end > 0 ? end : CHANGES_LIMIT).trimEnd();
  return `${shown}\n\n[View all release notes on GitHub](https://github.com/${repository}/releases)`;
}

export function assemble({ input, output, tag, repository, fullNotes = '', now = new Date() }) {
  if (!isTag(tag)) throw new Error(`not a release tag: ${tag}`);
  // Desktop clients up to v2.0.0-alpha.19 show this in a plain-text native dialog, and later ones
  // when no page of theirs answers. What those show otherwise is `changes`.
  const notesLink = `Release notes: https://github.com/${repository}/releases/tag/${tag}`;
  const warning = updateWarning(fullNotes);
  const notes = warning ? `${warning}\n\n${notesLink}` : notesLink;
  const files = walk(input);
  const only = (pattern, what) => {
    const found = files.filter((file) => pattern.test(file));
    if (found.length !== 1) {
      throw new Error(`expected exactly one ${what}, found ${found.length}: ${found.join(', ') || 'none'}`);
    }
    return found[0];
  };

  mkdirSync(output, { recursive: true });
  const platforms = {};
  for (const asset of ASSETS) {
    copyFileSync(only(asset.pattern, asset.name), join(output, asset.name));
    if (!asset.updater) continue;
    const signaturePattern = new RegExp(`${asset.pattern.source.replace(/\$$/, '')}\\.sig$`);
    const signature = readFileSync(only(signaturePattern, `signature for ${asset.name}`), 'utf8').trim();
    if (signature.length < 40) throw new Error(`the signature for ${asset.name} looks empty`);
    for (const platform of asset.updater) {
      platforms[platform] = {
        signature,
        url: `https://github.com/${repository}/releases/download/${tag}/${asset.name}`,
      };
    }
  }

  const changes = changesOf(fullNotes, repository);
  const manifest = {
    version: tag.slice(1),
    notes,
    ...(changes && { changes }),
    pub_date: now.toISOString(),
    platforms,
  };
  writeFileSync(join(output, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output, tag, repository, notesFile] = process.argv.slice(2);
  if (!notesFile) {
    console.error('usage: release-assets.mjs <built files dir> <output dir> <tag> <owner/repo> <notes file>');
    process.exit(1);
  }
  try {
    const manifest = assemble({ input, output, tag, repository, fullNotes: readFileSync(notesFile, 'utf8') });
    console.log(`Assembled ${ASSETS.length} files and latest.json for ${Object.keys(manifest.platforms).join(', ')}.`);
  } catch (error) {
    console.error(`release-assets: ${error.message}`);
    process.exit(1);
  }
}
