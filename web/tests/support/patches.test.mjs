import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { unappliedPatches } from './patches.mjs';

const PATCH = `diff --git a/node_modules/some/one.js b/node_modules/some/one.js
index af905fb..c1e5d65 100644
--- a/node_modules/some/one.js
+++ b/node_modules/some/one.js
@@ -1,3 +1,4 @@
 one
+between
 two
-three
+drei
@@ -7,2 +8,3 @@
 seven
 eight
+nine
`;
const BEFORE = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';
const AFTER = 'one\nbetween\ntwo\ndrei\nfour\nfive\nsix\nseven\neight\nnine\n';

const web = fs.mkdtempSync(path.join(os.tmpdir(), 'dirac-patches-'));
after(() => fs.rmSync(web, { recursive: true }));
fs.mkdirSync(path.join(web, 'patches'));
fs.mkdirSync(path.join(web, 'node_modules', 'some'), { recursive: true });
fs.writeFileSync(path.join(web, 'patches', 'some+1.0.0.patch'), PATCH);
const install = (text) => fs.writeFileSync(path.join(web, 'node_modules', 'some', 'one.js'), text);

test('a patch that is applied is not named', () => {
  install(AFTER);
  assert.deepEqual(unappliedPatches(web), []);
});

test('one that is not applied is, also where only a part of it is there', () => {
  install(BEFORE);
  assert.deepEqual(unappliedPatches(web), ['some+1.0.0.patch']);
  install(AFTER.replace('nine\n', ''));
  assert.deepEqual(unappliedPatches(web), ['some+1.0.0.patch']);
  install(AFTER.replace('between\n', ''));
  assert.deepEqual(unappliedPatches(web), ['some+1.0.0.patch']);
});

test('and one for a file that is not installed', () => {
  fs.rmSync(path.join(web, 'node_modules', 'some', 'one.js'));
  assert.deepEqual(unappliedPatches(web), ['some+1.0.0.patch']);
});
