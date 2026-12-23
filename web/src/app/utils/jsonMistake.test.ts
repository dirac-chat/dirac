import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonMistake } from './jsonMistake';

/** The text with a `^` where its mistake is. */
const marked = (text: string) => {
  const at = jsonMistake(text);
  return at === undefined ? undefined : `${text.slice(0, at)}^${text.slice(at)}`;
};

test('JSON has no mistake', () => {
  [
    '{}',
    '[]',
    ' {"a": [1, -2.5e+3, true, false, null, "\\u00e9\\n\\"x"], "b": {"": []}} ',
    '\n\t"text"\r\n',
    '0',
  ].forEach((text) => {
    JSON.parse(text);
    assert.equal(marked(text), undefined, text);
  });
});

test('a mistake is found where the text stops being JSON', () => {
  [
    '{"a": ^x}',
    '{"a" ^1}',
    '{"a": 1,^}',
    '{^a: 1}',
    '{"a": 1 ^"b": 2}',
    '[1, 2^}',
    '[1,^]',
    '[01^]',
    '{"a": 1}^}',
    '["a^\nb"]',
    '["a^\\x"]',
    '["^\\u12g4"]',
    '^tru',
    '^',
    // A text that ends too soon is wrong at its end.
    '{"a": [1, 2^',
    '{"a": "b^',
  ].forEach((text) => {
    const json = text.replace('^', '');
    assert.throws(() => JSON.parse(json), SyntaxError);
    // The first number of "01" is a whole one: the mistake is what follows it.
    assert.equal(marked(json), text === '[01^]' ? '[0^1]' : text);
  });
});

test('blanks before the text count for the place, as the cursor counts them', () => {
  assert.equal(marked('  \n\u00A0{"a": x}'), '  \n\u00A0{"a": ^x}');
});

test('a text is JSON here if it is for the browser', () => {
  const pieces = [...'{}[],:"\\1- ', '"a"', '.5', 'e3', 'true'];
  // The same texts on every run.
  let seed = 7;
  const next = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  let good = 0;
  for (let i = 0; i < 20000; i += 1) {
    const text = Array.from({ length: 1 + next(7) }, () => pieces[next(pieces.length)]).join('');
    let valid = true;
    try {
      JSON.parse(text);
      good += 1;
    } catch {
      valid = false;
    }
    assert.equal(jsonMistake(text) === undefined, valid, text);
  }
  assert.ok(good > 100);
});

test('awkward texts take no longer than others of their length', () => {
  const size = 64 * 1024;
  const start = performance.now();
  ['[', '{"a":', '"', '\\', '1', '1e', ' ', '["', '[1,'].forEach((part) =>
    jsonMistake(part.repeat(size))
  );
  jsonMistake(`"${'\\u0061'.repeat(size)}`);
  assert.equal(jsonMistake(`${'['.repeat(size)}${']'.repeat(size)}`), undefined);
  assert.ok(performance.now() - start < 500);
});
