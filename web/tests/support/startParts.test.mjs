// What the page loads before it knows who is signed in. An import anywhere in
// it that leads to the signed-in client would bring all of that back into the
// start, unseen: nothing breaks, the sign-in page only comes later.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { webRoot } from './shownDataGuards.mjs';

const src = path.join(webRoot, 'src');
const IMPORTS =
  /^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?'([^']+)'|^(?:import|export)\s+type\b[^;]*;/gm;

const fileOf = (from, name) => {
  const at = path.resolve(path.dirname(from), name);
  return [at, `${at}.ts`, `${at}.tsx`, path.join(at, 'index.ts'), path.join(at, 'index.tsx')].find(
    (file) => fs.existsSync(file) && fs.statSync(file).isFile()
  );
};

/** The app's modules and the packages that `entry` loads at once, each with what brought it. */
const loadedWith = (entry) => {
  const from = new Map([[path.join(src, entry), undefined]]);
  const todo = [...from.keys()];
  while (todo.length > 0) {
    const file = todo.shift();
    const names = /\.tsx?$/.test(file)
      ? [...fs.readFileSync(file, 'utf8').matchAll(IMPORTS)].map((match) => match[1])
      : [];
    names.filter(Boolean).forEach((name) => {
      const to = name.startsWith('.') ? fileOf(file, name) : name;
      if (!to || from.has(to)) return;
      from.set(to, file);
      if (name.startsWith('.')) todo.push(to);
    });
  }
  return from;
};

const pathTo = (from, end) => {
  const steps = [];
  for (let at = end; at; at = from.get(at)) steps.unshift(path.relative(src, at));
  return steps.join(' > ');
};

test('the start loads nothing of the signed-in client', () => {
  const loaded = loadedWith('index.tsx');
  assert.ok(loaded.has(path.join(src, 'app/pages/auth/login/Login.tsx')), 'the start is read');
  [
    'app/pages/client/SignedInPages.tsx',
    'app/pages/client/ClientRoot.tsx',
    'app/features/room/RoomTimeline.tsx',
    'app/features/room/RoomInput.tsx',
    'app/utils/accountRemoval.ts',
    'app/utils/sanitize.ts',
  ].forEach((name) => {
    const file = path.join(src, name);
    assert.ok(fs.existsSync(file), `${name} is where it was`);
    assert.ok(!loaded.has(file), `the start loads ${name}: ${pathTo(loaded, file)}`);
  });
});

test("the page's first module stays small", () => {
  const loaded = loadedWith('boot.ts');
  ['react', 'react-dom/client', 'jotai', 'react-router-dom'].forEach((name) =>
    assert.ok(!loaded.has(name), `boot.ts loads ${name} by ${loaded.get(name)}`)
  );
});
