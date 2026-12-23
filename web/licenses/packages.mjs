// Reading the licenses of packages, for the list at /licenses.html: shared by
// the web client's build (plugin.mjs) and scripts/licenses.mjs, which gathers
// what the build cannot see. It has no dependencies.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/**
 * The licenses (SPDX identifiers) whose works may be part of a program under
 * AGPL-3.0-only, or, for fonts, pictures and sounds, be shipped beside it.
 * Add one only after reading what it asks for.
 */
const FITTING = new Set([
  '0BSD',
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'Apache-2.0',
  'blessing',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSL-1.0',
  'CC-BY-4.0',
  'CC0-1.0',
  'CDLA-Permissive-2.0',
  'GPL-2.0-or-later',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'ISC',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'LGPL-3.0',
  'MIT',
  'MIT-0',
  'MPL-2.0',
  'OFL-1.1',
  'Unicode-3.0',
  'Unlicense',
  'WTFPL',
  'Zlib',
]);

/**
 * What an SPDX expression says, by `test` on each identifier: an OR needs one
 * side, an AND both. The old way of writing OR, `MIT/Apache-2.0`, is read too.
 * Undefined when it is no expression.
 */
export function evaluate(expression, test) {
  const tokens = String(expression ?? '')
    .replace(/\//g, ' OR ')
    .match(/[()]|[^\s()]+/g);
  if (!tokens) return undefined;
  let at = 0;
  const one = () => {
    const token = tokens[at];
    at += 1;
    if (token === '(') {
      const inner = either();
      if (tokens[at] !== ')') throw new Error('unbalanced');
      at += 1;
      return inner;
    }
    if (!token || /^(\)|AND|OR|WITH)$/.test(token)) throw new Error('no identifier');
    // An exception only ever adds to what its license allows.
    if (tokens[at] === 'WITH') at += 2;
    return test(token.replace(/\+$/, ''));
  };
  const both = () => {
    let result = one();
    while (tokens[at] === 'AND') {
      at += 1;
      const next = one();
      result = result && next;
    }
    return result;
  };
  const either = () => {
    let result = both();
    while (tokens[at] === 'OR') {
      at += 1;
      const next = both();
      result = result || next;
    }
    return result;
  };
  try {
    const result = either();
    return at === tokens.length ? result : undefined;
  } catch {
    return undefined;
  }
}

/** A license as it is listed: Cargo's old `MIT/Apache-2.0` as the OR it means. */
export const listedLicense = (license) =>
  license
    ?.replace(/\s*\/\s*/g, ' OR ')
    .replace(/^\(([^()]*)\)$/, '$1')
    .trim() || undefined;

/** Whether a work under `expression` may be shipped with an AGPL-3.0-only program. */
export const fits = (expression) => evaluate(expression, (id) => FITTING.has(id)) === true;

/** The identifiers an expression names. */
export function identifiers(expression) {
  const found = [];
  evaluate(expression, (id) => {
    found.push(id);
    return true;
  });
  return [...new Set(found)];
}

const TEXT_FILE =
  /^((un)?licen[cs]es?|copying|copyright|notices?|patents|ofl|third[-_ ]?party[-_ ]?(licen[cs]es?|notices?))([-_. ].*)?$/i;
/** Files with such a name that hold code or data, not the text. */
const NOT_TEXT = /\.(spdx|json|html?|rs|c|h|js|cjs|mjs|ts|cts|mts|map|py|toml|ya?ml|png|svg)$/i;
/** Folders whose licenses are not those of what a package ships. */
const NOT_SHIPPED =
  /^(node_modules|\..*|tests?|__tests__|examples?|benches|benchmarks?|docs?|assets|fixtures)$/i;

/** A license text as it is stored: equal texts differ in line ends and spaces alone. */
export const tidy = (text) =>
  text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');

/** The license and notice files under `directory`, the ones at its top first, but none `skip` matches. */
export function textFiles(directory, skip) {
  const found = [];
  const walk = (folder, prefix) => {
    const entries = readdirSync(folder, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    const folders = [];
    for (const entry of entries) {
      const path = `${prefix}${entry.name}`;
      if (skip?.test(path)) continue;
      if (entry.isDirectory()) {
        if (!NOT_SHIPPED.test(entry.name)) folders.push(entry.name);
      } else if (entry.isFile() && TEXT_FILE.test(entry.name) && !NOT_TEXT.test(entry.name)) {
        found.push(path);
      }
    }
    for (const name of folders) walk(join(folder, name), `${prefix}${name}/`);
  };
  walk(directory, '');
  return found;
}

/** The texts of the license and notice files under `directory`, each once. */
export const readTexts = (directory, skip) => [
  ...new Set(
    textFiles(directory, skip)
      .map((file) => tidy(readFileSync(join(directory, file), 'utf8')))
      .filter(Boolean)
  ),
];

/** What the licenses say themselves, and a file that only names one does not. */
const TERMS = [
  'permission is hereby granted',
  'permission to use, copy, modify',
  'redistribution and use in source',
  'redistribution and use of this software',
  'terms and conditions',
  'mozilla public license version 2.0 =',
  'boost software license - version',
  "provided 'as-is', without any express",
  'released into the public domain',
  'the author disclaims copyright',
  'unicode license v3',
  'permission notice shall be included',
  'community data license agreement',
  'creative commons attribution',
  'creative commons legal code',
  'sil open font license',
  'blue oak model license',
  'everyone is permitted to copy and distribute',
];

/** Whether one of `texts` is a license, not only the name of one. */
export const hasLicenseText = (texts) =>
  texts.some((text) => {
    const words = text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
    return TERMS.some((terms) => words.includes(terms));
  });

/** The web address of a `repository` field in any of the forms npm and Cargo take. */
export function webAddress(repository) {
  const given = typeof repository === 'string' ? repository : repository?.url;
  if (!given) return undefined;
  const short = given.match(/^(?:github:)?([\w.-]+\/[\w.-]+)$/);
  const address = short ? `https://github.com/${short[1]}` : given;
  const url = address
    .replace(/^git\+/, '')
    .replace(/^(ssh:\/\/)?git@([^:/]+)[:/]/, 'https://$2/')
    .replace(/^(git|ssh):\/\//, 'https://')
    .replace(/\.git(?=$|[/#])/, '')
    .replace(/#.*$/, '');
  return /^https?:\/\/[^\s"<>]+$/.test(url) ? url : undefined;
}

/** The license a package.json names, as an SPDX expression where it is one. */
export function npmLicense({ license, licenses }) {
  const name = (value) => (typeof value === 'string' ? value : value?.type);
  if (name(license)) return name(license);
  const several = Array.isArray(licenses) ? licenses.map(name).filter(Boolean) : [];
  return several.length > 0 ? several.join(' OR ') : undefined;
}

/** Element's packages, whose package.json only points to what their README says. */
const ELEMENT = 'AGPL-3.0-or-later OR LicenseRef-Element-Commercial';
const STATED_IN_README = {
  '@element-hq/element-call-embedded': ELEMENT,
  '@vector-im/compound-design-tokens': ELEMENT,
  '@vector-im/compound-web': ELEMENT,
};

/** What the list says of the npm package in `directory`. */
export function readNpmPackage(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const { name, version } = manifest;
  const named = npmLicense(manifest);
  const [, elsewhere] = named?.match(/^SEE LICEN[CS]E IN ([\w.-]+)$/i) ?? [];
  // The README says there who holds the copyright and which license is meant.
  const pointsTo = elsewhere ?? (STATED_IN_README[name] ? 'README.md' : undefined);
  const file = pointsTo && join(directory, pointsTo);
  const pointed = file && existsSync(file) ? [tidy(readFileSync(file, 'utf8'))] : [];
  return {
    name,
    version,
    license: pointsTo ? STATED_IN_README[name] ?? named : listedLicense(named),
    source:
      webAddress(manifest.repository) ??
      webAddress(manifest.homepage) ??
      `https://www.npmjs.com/package/${name}`,
    texts: [...new Set([...pointed, ...readTexts(directory)])],
  };
}

/**
 * The folder of the npm package a bundled module `id` is from, or undefined
 * for a file of the client's own, in `root`, and for one the bundler made.
 */
export function packageFolder(id, root) {
  const file = id.replace(/^\0+/, '').replace(/[?#].*$/, '');
  if (!/^([/\\]|[A-Za-z]:)/.test(file)) return undefined;
  const manifest = (folder) => {
    const path = join(folder, 'package.json');
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  // Vite writes a module's path with forward slashes on Windows too.
  for (let folder = dirname(resolve(file)); dirname(folder) !== folder; folder = dirname(folder)) {
    // The client's folder, or one it is in, such as the repository's.
    if (`${root}${sep}`.startsWith(`${folder}${sep}`)) return undefined;
    if (basename(folder) === 'node_modules') return undefined;
    // A package may hold smaller manifests, which only say how files are read.
    const { name, version } = manifest(folder) ?? {};
    if (name && version) return folder;
  }
  return undefined;
}

const byName = (a, b) => {
  const [first, second] = [a.name.toLowerCase(), b.name.toLowerCase()];
  if (first !== second) return first < second ? -1 : 1;
  return String(a.version ?? '').localeCompare(String(b.version ?? ''), 'en', { numeric: true });
};

/**
 * The list as it is stored and served: packages by name, each with the numbers
 * of its texts, and the texts, each once, in the order they come up.
 */
export function pack(packages) {
  const numbers = new Map();
  const listed = [...packages].sort(byName).map(({ texts, ...rest }) => ({
    ...rest,
    texts: texts.map((text) => {
      if (!numbers.has(text)) numbers.set(text, numbers.size);
      return numbers.get(text);
    }),
  }));
  return { packages: listed, texts: [...numbers.keys()] };
}

/** The packages of a stored list, each with its texts themselves. */
export const unpack = ({ packages, texts }) =>
  packages.map((entry) => ({ ...entry, texts: entry.texts.map((number) => texts[number]) }));

/**
 * What is wrong with packages, given with their texts: those without a license
 * text, and those whose license does not fit.
 */
export const problems = (packages) => ({
  withoutText: packages.filter((entry) => !hasLicenseText(entry.texts)),
  notFitting: packages.filter((entry) => !fits(entry.license)),
});
