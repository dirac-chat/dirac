import test from 'node:test';
import assert from 'node:assert/strict';
import { indefiniteArticle } from './article';

test('the article goes by the sound of the word after it', () => {
  const an = ['Org example odd', 'Encrypted', 'update', 'Image', 'Unimportant', 'Uninvite', 'Hour'];
  const a = ['Sticker', 'Call member', 'User', 'Unique id', 'Usage', 'European', 'One time key'];
  an.forEach((words) => assert.equal(indefiniteArticle(words), 'an', words));
  a.forEach((words) => assert.equal(indefiniteArticle(words), 'a', words));
});

test('a word without vowels is read letter by letter', () => {
  assert.equal(indefiniteArticle('Rtc member'), 'an');
  assert.equal(indefiniteArticle('Html'), 'an');
  assert.equal(indefiniteArticle('Tv guide'), 'a');
  assert.equal(indefiniteArticle('Key'), 'a');
  assert.equal(indefiniteArticle(''), 'a');
});
