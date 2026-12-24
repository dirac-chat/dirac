#!/usr/bin/env node
// Lets browsers keep the web client's assets for good instead of asking for them every
// time: their names carry a hash of their content. Added to the build's _headers.
//
//   node scripts/web-asset-headers.mjs [directory]
//
// Each file of the build gets a rule of its own.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHeaders } from '../web/deploymentHeaders.mjs';
import { filesBySize } from './web-dist-files.mjs';

// Cloudflare reads this many rules of a _headers file, and leaves out the rest.
export const RULE_LIMIT = 100;
// Left for what a deployment adds after this, such as staging's rule for search engines.
const RESERVE = 5;

/**
 * The rules for the assets of the build in `directory`, and the assets that got none for
 * lack of room: the page's own files come first, then the largest. A browser asks about
 * the others again each time, and gets them only when they changed.
 */
export function assetRules(directory) {
  const page = readFileSync(join(directory, 'index.html'), 'utf8');
  const assets = filesBySize(directory)
    .map(({ path }) => path.split('\\').join('/'))
    .filter((path) => /^assets\/[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(path) && !path.endsWith('.map'));
  const named = (path) => Number(page.includes(path));
  assets.sort((a, b) => named(b) - named(a));
  const room = RULE_LIMIT - RESERVE - parseHeaders(readFileSync(join(directory, '_headers'), 'utf8')).length;
  return {
    rules: assets.slice(0, room)
      .map((path) => `/${path}\n  Cache-Control: public, max-age=31536000, immutable\n`).join(''),
    kept: Math.min(assets.length, room),
    others: assets.slice(room),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const directory = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '../web/dist'));
    const { rules, kept, others } = assetRules(directory);
    if (kept === 0) throw new Error(`${directory} has no assets with a hash in their names`);
    appendFileSync(join(directory, '_headers'), rules);
    console.log(`Browsers keep ${kept} assets for good.`);
    if (others.length > 0) {
      console.log(`::warning::No room in _headers for ${others.length} assets, which browsers ask about each time: ${others.join(', ')}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
