import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeFences } from './codeFences';

test('code between fences is found with its language', () => {
  const text = 'a ```js\nlet a;\n``` b ```one line``` c';
  const found = codeFences(text);
  assert.deepEqual(
    found.map(({ language, code }) => [language, code]),
    [
      ['js', 'let a;\n'],
      ['one line', ''],
    ]
  );
  assert.deepEqual(
    found.map(({ start, end }) => text.slice(start, end)),
    ['```js\nlet a;\n```', '```one line```']
  );
});

test('it is found as a pattern would find it', () => {
  const pattern = /```([^\n`]*)\n?([\s\S]*?)```/g;
  const pieces = ['`', '``', '```', 'a', '\n', ' '];
  for (let seed = 0; seed < 20_000; seed += 1) {
    let rest = seed * 7919;
    let text = '';
    while (rest > 0) {
      text += pieces[rest % pieces.length];
      rest = Math.floor(rest / pieces.length);
    }
    assert.deepEqual(
      codeFences(text),
      Array.from(text.matchAll(pattern)).map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        language: match[1].trim(),
        code: match[2],
      })),
      JSON.stringify(text)
    );
  }
});

test('a fence without an end takes no longer than other text', () => {
  const before = performance.now();
  assert.deepEqual(codeFences(`\`\`\`${'a'.repeat(4_000_000)}`), []);
  assert.deepEqual(codeFences(`\`\`\`${'a\n'.repeat(2_000_000)}`), []);
  assert.ok(performance.now() - before < 500, `${performance.now() - before} ms`);
});
