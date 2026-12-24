import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));

test('every text a user reads is written', () => {
  const left = readdirSync(app, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /\.tsx?$/.test(file.name))
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => !/\/unwritten(\.test)?\.ts$/.test(path.replace(/\\/g, '/')))
    .flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/\bunwritten\(\s*'([^']*)'/g)].map(
        (match) => `${relative(app, path)}: ${match[1]}`
      )
    );
  assert.deepEqual(left, [], 'texts still to be written');
});
