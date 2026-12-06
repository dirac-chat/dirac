#!/usr/bin/env node
// Turns the build jobs' output into the files attached to a GitHub release:
// installers under stable names (so "releases/latest/download/<name>" links never change),
// the signed updater payloads, and latest.json, the manifest the in-app updater reads.
//
//   node scripts/release-assets.mjs <built files dir> <output dir> <tag> <owner/repo>
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

// What each platform must deliver. `updater` names the keys of latest.json served by that file.
// An installed .deb or .rpm looks up its own key first and cannot install an AppImage, so those two get
// an entry whenever the build produced a signature for them (`optional`); without one they keep the
// AppImage entry out of their way by not being listed at all.
export const ASSETS = [
  { pattern: /-setup\.exe$/, name: 'Dirac_x64-setup.exe', updater: ['windows-x86_64'] },
  { pattern: /\.AppImage$/, name: 'Dirac_x86_64.AppImage', updater: ['linux-x86_64'] },
  { pattern: /\.deb$/, name: 'Dirac_amd64.deb', updater: ['linux-x86_64-deb'], optional: true },
  { pattern: /\.rpm$/, name: 'Dirac_x86_64.rpm', updater: ['linux-x86_64-rpm'], optional: true },
  { pattern: /\.dmg$/, name: 'Dirac_universal.dmg' },
  { pattern: /\.app\.tar\.gz$/, name: 'Dirac_universal.app.tar.gz', updater: ['darwin-x86_64', 'darwin-aarch64'] },
  { pattern: /\.apk$/, name: 'Dirac.apk' },
];

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
  );
}

export function assemble({ input, output, tag, repository, now = new Date() }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`not a release tag: ${tag}`);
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
    if (asset.optional && !files.some((file) => signaturePattern.test(file))) continue;
    const signature = readFileSync(only(signaturePattern, `signature for ${asset.name}`), 'utf8').trim();
    if (signature.length < 40) throw new Error(`the signature for ${asset.name} looks empty`);
    for (const platform of asset.updater) {
      platforms[platform] = {
        signature,
        url: `https://github.com/${repository}/releases/download/${tag}/${asset.name}`,
      };
    }
  }

  // Both the v1.9.3 and current desktop clients show this in a plain-text native dialog.
  const notes = `Release notes: https://github.com/${repository}/releases/tag/${tag}`;
  const manifest = { version: tag.slice(1), notes, pub_date: now.toISOString(), platforms };
  writeFileSync(join(output, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output, tag, repository] = process.argv.slice(2);
  if (!repository) {
    console.error('usage: release-assets.mjs <built files dir> <output dir> <tag> <owner/repo>');
    process.exit(1);
  }
  try {
    const manifest = assemble({ input, output, tag, repository });
    console.log(`Assembled ${ASSETS.length} files and latest.json for ${Object.keys(manifest.platforms).join(', ')}.`);
  } catch (error) {
    console.error(`release-assets: ${error.message}`);
    process.exit(1);
  }
}
