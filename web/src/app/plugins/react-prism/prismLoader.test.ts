import assert from 'node:assert/strict';
import test from 'node:test';
import Prism from 'prismjs';
import {
  createPrismLoader,
  getPrismLanguageDeps,
  isPrismLanguageLoaded,
  resolvePrismLanguageId,
} from './prismLoader';

test('resolvePrismLanguageId resolves canonical ids and aliases', () => {
  assert.equal(resolvePrismLanguageId('ts'), 'typescript');
  assert.equal(resolvePrismLanguageId('py'), 'python');
  assert.equal(resolvePrismLanguageId('sh'), 'bash');
  assert.equal(resolvePrismLanguageId('html'), 'markup');
  assert.equal(resolvePrismLanguageId('rust'), 'rust');
  assert.equal(resolvePrismLanguageId('none'), undefined);
  assert.equal(resolvePrismLanguageId('unknown-lang-xyz'), undefined);
});

// First, while no other test has loaded anything.
test('the extras of a language come with it, also of a built-in one and before what builds on it', async () => {
  const loadOrder: string[] = [];
  const load = createPrismLoader((id) => {
    loadOrder.push(id);
    return import(`prismjs/components/prism-${id}.js`);
  });
  const shown = (code: string, lang: string) => Prism.highlight(code, Prism.languages[lang], lang);

  assert.equal(isPrismLanguageLoaded('js'), false, 'built in, without its extras');
  assert.equal(await load('ts'), true);
  assert.ok(loadOrder.indexOf('js-extras') < loadOrder.indexOf('typescript'));
  assert.equal(isPrismLanguageLoaded('js'), true);
  assert.match(shown('console.log(Math.PI)', 'js'), /console class-name/);
  assert.match(shown('console.log(1)', 'ts'), /console class-name/);

  assert.equal(await load('css'), true);
  assert.match(shown('.a{color:#fff;width:10px}', 'css'), /hexcode color/);

  assert.equal(await load('php'), true);
  assert.match(shown('<?php $this->x;', 'php'), /token this/);
  assert.equal(await load('cs'), true);
  assert.match(shown('/// <summary>a</summary>', 'cs'), /token tag/);

  const count = loadOrder.length;
  assert.equal(await load('php'), true);
  assert.equal(loadOrder.length, count, 'each loaded once');
  assert.equal(new Set(loadOrder).size, count);
});

test('createPrismLoader loads dependency chains before target language', async () => {
  const loadOrder: string[] = [];
  const load = createPrismLoader((id) => {
    loadOrder.push(id);
    return import(`prismjs/components/prism-${id}.js`);
  });

  // tsx requires jsx and typescript (which depend on markup/javascript/clike).
  assert.deepEqual(getPrismLanguageDeps('tsx'), ['jsx', 'typescript']);
  const ok = await load('tsx');
  assert.equal(ok, true);
  assert.ok(Prism.languages.tsx);
  assert.ok(loadOrder.indexOf('jsx') < loadOrder.indexOf('tsx'));
  assert.ok(loadOrder.indexOf('typescript') < loadOrder.indexOf('tsx'));

  const html = Prism.highlight('const x: number = <div>{1}</div>;', Prism.languages.tsx, 'tsx');
  assert.match(html, /class="token keyword"/);
});

test('createPrismLoader returns false for unknown languages without throwing', async () => {
  const load = createPrismLoader(() => Promise.resolve());
  assert.equal(await load('not-a-real-language'), false);
});
