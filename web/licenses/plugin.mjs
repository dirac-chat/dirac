// Writes the list of licenses that /licenses.html shows, legal/licenses.json,
// into a build of the web client. The npm packages are those whose modules the
// bundles really hold, read here and now, so they need no upkeep. The rest
// (Rust crates, Element Call, Android libraries, media) comes from
// gathered.json, which scripts/licenses.mjs writes: a machine that builds only
// the web client may have neither Rust nor a network.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasLicenseText,
  pack,
  packageFolder,
  problems,
  readNpmPackage,
  unpack,
} from './packages.mjs';

/** Where the list is in the client; web/public/legal/licenses.js asks for it. */
export const LIST_FILE = 'legal/licenses.json';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[/\\]$/, '');
/** Packages whose data another plugin compiles into the client (emojiDataPlugin.mjs). */
const COMPILED_IN = ['emojibase-data'].map((name) => join(root, 'node_modules', name));
const gathered = () =>
  JSON.parse(readFileSync(new URL('./gathered.json', import.meta.url), 'utf8'));

/**
 * The whole list, with the npm packages in `folders`. `partial` names what is
 * known to be incomplete, which the page says.
 */
export function buildList(folders, { packages, texts, partial, npmTexts } = gathered()) {
  // npm may install one version of a package in several places.
  const read = new Map();
  for (const folder of folders) {
    const entry = readNpmPackage(folder);
    read.set(`${entry.name} ${entry.version}`, entry);
  }
  const npm = [...read.values()].map((it) => {
    const entry = { ...it, kind: 'npm', in: ['client'] };
    // A package that comes without its license text, whose repository has it.
    const kept = npmTexts[entry.name];
    if (hasLicenseText(entry.texts) || kept?.license !== entry.license) return entry;
    return { ...entry, texts: kept.texts.map((number) => texts[number]), from: kept.from };
  });
  return { partial, ...pack([...npm, ...unpack({ packages, texts })]) };
}

/**
 * The plugins of the page's build and of its workers' builds: Vite bundles
 * each worker by itself, before the page that starts it.
 */
export function licenses() {
  const folders = new Set(COMPILED_IN);
  const collect = (bundle) => {
    for (const file of Object.values(bundle)) {
      const ids = file.type === 'chunk' ? Object.keys(file.modules) : file.originalFileNames ?? [];
      for (const id of ids) {
        const folder = packageFolder(file.type === 'chunk' ? id : `${root}/${id}`, root);
        if (folder) folders.add(folder);
      }
    }
  };
  return {
    worker: () => ({
      name: 'dirac-licenses-worker',
      generateBundle(_, bundle) {
        collect(bundle);
      },
    }),
    page: () => ({
      name: 'dirac-licenses',
      // The dev server has no bundles: its list is without the npm packages.
      configureServer(server) {
        server.middlewares.use(`/${LIST_FILE}`, (_, response) => {
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(buildList([])));
        });
      },
      generateBundle: {
        order: 'post',
        handler(_, bundle) {
          collect(bundle);
          const list = buildList(folders);
          const { withoutText, notFitting } = problems(unpack(list));
          for (const { name, version } of withoutText) {
            this.warn(`${name} ${version} comes without a license text`);
          }
          for (const { name, version, license } of notFitting) {
            this.warn(`${name} ${version} is under ${license}, which may not fit AGPL-3.0-only`);
          }
          this.emitFile({ type: 'asset', fileName: LIST_FILE, source: JSON.stringify(list) });
        },
      },
    }),
  };
}
