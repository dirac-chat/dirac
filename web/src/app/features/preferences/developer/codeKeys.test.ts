import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeKey, codeEdit } from './codeKeys';

/** The text with `|` where the caret stands, or two around what is selected. */
const press = (marked: string, key: CodeKey): string => {
  const [head, ...rest] = marked.split('|');
  const text = head + rest.join('');
  const start = head.length;
  const end = rest.length === 2 ? start + rest[0].length : start;
  const { from, to, put, select } = codeEdit(text, start, end, key);
  const next = text.slice(0, from) + put + text.slice(to);
  const [first, last] = select;
  if (first === last) return `${next.slice(0, first)}|${next.slice(first)}`;
  return `${next.slice(0, first)}|${next.slice(first, last)}|${next.slice(last)}`;
};

test('Tab indents at the caret, or every line selected', () => {
  assert.equal(press('a|b', 'indent'), 'a  |b');
  assert.equal(press('{\n|"a": 1,\n"b"|: 2\n}', 'indent'), '{\n  |"a": 1,\n  "b"|: 2\n}');
  // The line behind the last one selected is not one of them.
  assert.equal(press('|a\n|b', 'indent'), '  |a\n|b');
  assert.equal(press('|a\n\nb|', 'indent'), '  |a\n\n  b|');
});

test('Shift and Tab take one step back, never more than there is', () => {
  assert.equal(press('    a|b', 'outdent'), '  a|b');
  assert.equal(press(' a|b', 'outdent'), 'a|b');
  assert.equal(press('a|b', 'outdent'), 'a|b');
  assert.equal(press('  |a', 'outdent'), '|a');
  assert.equal(press('x\n |  a', 'outdent'), 'x\n| a');
  assert.equal(press('|  a\n\tb|', 'outdent'), '|a\nb|');
});

test('Enter keeps the indentation and opens a bracket', () => {
  assert.equal(press('  "a": 1,|', 'newline'), '  "a": 1,\n  |');
  assert.equal(press('  "a": {|}', 'newline'), '  "a": {\n    |\n  }');
  assert.equal(press('[|', 'newline'), '[\n  |');
  assert.equal(press('  ab|cd|ef', 'newline'), '  ab\n  |ef');
  // The caret inside the indentation takes what stands before it.
  assert.equal(press('  |  a', 'newline'), '  \n  |  a');
});
