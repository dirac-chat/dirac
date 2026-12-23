import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor } from 'slate';
import { editorWith, line } from '../../../../../tests/support/slateEditor';
import {
  AUTOCOMPLETE_PREFIXES,
  AutocompletePrefix,
  getAutocompletePrefix,
  getAutocompleteQuery,
  getAutocompleteQueryText,
} from './autocompleteQuery';

const all = (editor: Editor) => Editor.range(editor, []);

test('a word that starts with #, @, : or / asks for suggestions', () => {
  assert.deepEqual(AUTOCOMPLETE_PREFIXES, ['#', '@', ':', '/']);
  AUTOCOMPLETE_PREFIXES.forEach((prefix) => {
    const editor = editorWith(line(`${prefix}ada`));
    const range = all(editor);
    assert.deepEqual(getAutocompleteQuery(editor, range, AUTOCOMPLETE_PREFIXES), {
      range,
      prefix,
      text: 'ada',
    });
    assert.equal(getAutocompletePrefix(editor, range, AUTOCOMPLETE_PREFIXES), prefix);
    assert.equal(getAutocompleteQueryText(editor, range, prefix), 'ada');
  });
});

test('the sign alone asks with no text', () => {
  const editor = editorWith(line('@'));
  assert.equal(getAutocompleteQuery(editor, all(editor), AUTOCOMPLETE_PREFIXES)?.text, '');
});

test('only the first character counts, and what follows is taken as it is', () => {
  const ask = (text: string) => {
    const editor = editorWith(line(text));
    return getAutocompleteQuery(editor, all(editor), AUTOCOMPLETE_PREFIXES);
  };
  assert.equal(ask('ada'), undefined);
  assert.equal(ask('ada@example.org'), undefined);
  assert.equal(ask(''), undefined);
  assert.equal(ask('@Ada:example.org')?.text, 'Ada:example.org');
  assert.equal(ask('::')?.text, ':');
});

test('only the signs given are looked for', () => {
  const editor = editorWith(line('@ada'));
  const range = all(editor);
  assert.equal(getAutocompleteQuery(editor, range, [AutocompletePrefix.Emoticon]), undefined);
  assert.equal(getAutocompleteQuery(editor, range, []), undefined);
  assert.equal(getAutocompleteQuery(editor, range, [AutocompletePrefix.UserMention])?.text, 'ada');
});
