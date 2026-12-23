// Whether the packages in node_modules are patched as `patches/` says.

import fs from 'node:fs';
import path from 'node:path';

/**
 * What a patch leaves in each file it changes: the lines of every hunk, as
 * they are once it is applied.
 *
 * @param {string} patch
 */
const leaves = (patch) => {
  /** @type {{ file: string, lines: string[] }[]} */
  const hunks = [];
  let file = '';
  patch.split('\n').forEach((line) => {
    if (line.startsWith('diff --git ')) file = '';
    else if (!file && line.startsWith('+++ b/')) file = line.slice('+++ b/'.length);
    else if (file && line.startsWith('@@ ')) hunks.push({ file, lines: [] });
    else if (file && /^[ +]/.test(line)) hunks.at(-1)?.lines.push(line.slice(1));
  });
  return hunks;
};

/**
 * The patches that are not applied to what is installed. `npm ci` applies
 * them; packages installed before a patch came or changed do not have it.
 *
 * @param {string} web the folder of the web client
 * @returns {string[]} their file names
 */
export const unappliedPatches = (web) => {
  const folder = path.join(web, 'patches');
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith('.patch'))
    .filter((name) =>
      leaves(fs.readFileSync(path.join(folder, name), 'utf8')).some(({ file, lines }) => {
        const installed = path.join(web, file);
        if (!fs.existsSync(installed)) return true;
        const text = `\n${fs.readFileSync(installed, 'utf8')}\n`;
        return !text.includes(`\n${lines.join('\n')}\n`);
      })
    );
};
