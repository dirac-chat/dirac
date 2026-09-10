import assert from 'node:assert/strict';
import test from 'node:test';
import { getMatchedKeywords, getNotificationText } from './matching';
import { getNotificationTraits } from './matrix';

test('HTML5 table repair preserves the renderer visible word boundaries', () => {
  const content = {
    format: 'org.matrix.custom.html',
    body: 'fallback',
    formatted_body: '<table>Bob<tr><td>Hi</td></tr>by</table>',
  };
  assert.equal(getNotificationText(content), 'bobby hi');
  assert.deepEqual(getMatchedKeywords(content, ['Bob', 'Bobby']), ['bobby']);
});

test('matches visible HTML text and entities, not attributes, scripts or reply fallbacks', () => {
  const content = {
    format: 'org.matrix.custom.html',
    body: 'plaintext fallback secret',
    formatted_body:
      '<mx-reply><blockquote>quoted release</blockquote></mx-reply><p><a href="https://secret.test" title="Alice">Re<b>lease</b></a><br>train &amp; café</p><script>secret</script>',
  };
  assert.equal(getNotificationText(content), 'release train & café');
  assert.deepEqual(
    getMatchedKeywords(content, ['secret', 'quoted', 'Alice', 'release train', '& café']),
    ['release train', '& café']
  );
  assert.equal(
    getNotificationTraits({ content, displayName: 'Alice', keywords: [], isRegularMessage: true })
      .displayNameMention,
    false
  );
});

test('strips leading plaintext replies but preserves normal quotations and explicit mentions', () => {
  const content = {
    body: '> <@alice:test> release\r\n> train\r\n\r\nThanks!',
    'm.mentions': { user_ids: ['@alice:test'] },
  };
  assert.deepEqual(getMatchedKeywords(content, ['release', 'alice', 'thanks']), ['thanks']);
  assert.equal(
    getNotificationTraits({
      content,
      myUserId: '@alice:test',
      keywords: [],
      isRegularMessage: true,
    }).userMention,
    true
  );
  assert.equal(
    getNotificationText({ body: 'Intro\n> <@alice:test> release\n\nThanks' }),
    'intro > <@alice:test> release thanks'
  );
  assert.equal(
    getNotificationText({ body: '> ordinary quote\n\nThanks' }),
    '> ordinary quote thanks'
  );
});

test('only uses formatted_body when the message declares HTML format', () => {
  assert.deepEqual(
    getMatchedKeywords({ body: 'visible', formatted_body: 'secret' }, ['visible', 'secret']),
    ['visible']
  );
});

test('whole-word matching supports Unicode, phrases and literal punctuation', () => {
  const content = { body: 'education catapult cat_2 caféine uncafé C++17 release trains' };
  assert.deepEqual(
    getMatchedKeywords(content, ['cat', 'café', 'C++', 'release train'], 'substring'),
    ['cat', 'café', 'c++', 'release train']
  );
  assert.deepEqual(getMatchedKeywords(content, ['cat', 'café', 'C++', 'release train']), []);
  assert.deepEqual(
    getMatchedKeywords(
      { body: '(CAT), C++! release\ntrain cafe\u0301' },
      ['cat', 'C++', 'release train', 'café'],
      'whole_word'
    ),
    ['cat', 'c++', 'release train', 'café']
  );
});

test('normalizes keyword whitespace, case, and duplicates', () => {
  assert.deepEqual(
    getMatchedKeywords({ body: 'Release train' }, ['', '  ', 'Release  train', 'release train']),
    ['release train']
  );
});
