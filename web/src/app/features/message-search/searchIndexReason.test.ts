import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENCRYPTED_SEARCH_NEWER_REASON,
  ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON,
  indexUnavailableReason,
} from './searchIndex';

test('an index that could not be started is kept, and nothing says to reset it', () => {
  const browser = indexUnavailableReason('failed', false);
  assert.equal(
    browser,
    'Encrypted search is unavailable in this window right now: Dirac could not start the search index. Your index is kept. Reload Dirac to try again.'
  );
  // The apps start the index with the app: a reload of the page starts nothing.
  const app = indexUnavailableReason('failed', true);
  assert.match(app ?? '', /Your index is kept\. Restart Dirac to try again\.$/);
  [browser, app].forEach((reason) => assert.doesNotMatch(reason ?? '', /reset|delet/i));
});

test('only an index that cannot be read names the reset, after another try', () => {
  const browser = indexUnavailableReason('unreadable', false) ?? '';
  assert.match(browser, /^Dirac could not read the search index for encrypted rooms\./);
  assert.match(browser, /Reload Dirac to try again\. If this message stays, reset the index/);
  assert.match(browser, /under Settings > Search/);
  assert.match(indexUnavailableReason('unreadable', true) ?? '', /Restart Dirac to try again\./);
  assert.notEqual(browser, indexUnavailableReason('failed', false));
});

test('the other lasting states keep their words, and a working index has none', () => {
  assert.equal(
    indexUnavailableReason('noStorage', false),
    ENCRYPTED_SEARCH_STORAGE_UNAVAILABLE_REASON
  );
  assert.equal(indexUnavailableReason('newer', false), ENCRYPTED_SEARCH_NEWER_REASON);
  // Opening and busy pass by themselves.
  assert.equal(indexUnavailableReason('opening', false), undefined);
  assert.equal(indexUnavailableReason('busy', false), undefined);
  assert.equal(indexUnavailableReason(undefined, false), undefined);
});
