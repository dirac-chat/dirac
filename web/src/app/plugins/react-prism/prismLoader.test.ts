import assert from 'node:assert/strict';
import test from 'node:test';
import Prism from 'prismjs';
import { createPrismLoader, getPrismLanguageDeps, resolvePrismLanguageId } from './prismLoader';

test('resolvePrismLanguageId resolves canonical ids and aliases', () => {
  assert.equal(resolvePrismLanguageId('ts'), 'typescript');
  assert.equal(resolvePrismLanguageId('py'), 'python');
  assert.equal(resolvePrismLanguageId('sh'), 'bash');
  assert.equal(resolvePrismLanguageId('html'), 'markup');
  assert.equal(resolvePrismLanguageId('rust'), 'rust');
  assert.equal(resolvePrismLanguageId('none'), undefined);
  assert.equal(resolvePrismLanguageId('unknown-lang-xyz'), undefined);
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
