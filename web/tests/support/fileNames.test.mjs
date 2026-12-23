// node --test web/tests/support/fileNames.test.mjs
//
// Windows and macOS do not tell `Addresses` from `addresses`: an import of the
// one may find the other there, and the client then builds on Linux alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The names in a folder that an import could take for each other. */
const alike = (names) => {
  const byImport = new Map();
  new Set(names.map((name) => name.replace(/\.(m?[jt]sx?)$/, ''))).forEach((name) => {
    const key = name.toLowerCase();
    byImport.set(key, [...(byImport.get(key) ?? []), name]);
  });
  return [...byImport.values()].filter((group) => group.length > 1);
};

test('names that differ only in their letters’ case are found', () => {
  assert.deepEqual(alike(['Addresses.tsx', 'addresses.ts', 'rules.ts']), [
    ['Addresses', 'addresses'],
  ]);
  assert.deepEqual(alike(['NewChat.tsx', 'newChat.css.ts', 'newChat.test.ts']), []);
  assert.deepEqual(alike(['rules.ts', 'rules.tsx']), []);
});

test('no two modules of the client differ only in their letters’ case', () => {
  const found = [];
  const walk = (folder) => {
    const entries = readdirSync(folder, { withFileTypes: true });
    alike(entries.map(({ name }) => name)).forEach((names) =>
      found.push(`${path.relative(web, folder)}: ${names.join(', ')}`)
    );
    entries
      .filter((entry) => entry.isDirectory())
      .forEach(({ name }) => walk(path.join(folder, name)));
  };
  ['src', 'tests'].forEach((folder) => walk(path.join(web, folder)));
  assert.deepEqual(found, []);
});
