import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { HIDDEN, HIDE_SECRETS, captureFailure, sameSecret, secretMatches } from './secrets.mjs';

const KEY = 'EsTa bQx1 Zz9k';

test('a failed comparison of a secret does not print it', () => {
  sameSecret(KEY, KEY, 'the key');
  assert.throws(
    () => sameSecret('EsTa bQx1 Zz9j', KEY, 'the saved key'),
    (/** @type {Error} */ e) =>
      /^the saved key: not the same/.test(e.message) &&
      !e.message.includes('EsTa') &&
      !e.message.includes('Zz9')
  );
  secretMatches(KEY, /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/, 'the key shown');
  assert.throws(
    () => secretMatches(KEY, /^\d+$/, 'the key shown'),
    (/** @type {Error} */ e) => e.message === 'the key shown: not of the expected form'
  );
});

test('the page script hides every key shown', () => {
  const elements = [{ textContent: KEY }, { textContent: KEY }];
  const document = {
    querySelectorAll: (selector) => {
      assert.equal(selector, '[data-testid="recovery-key"]');
      return elements;
    },
  };
  // eslint-disable-next-line no-new-func
  assert.equal(new Function('document', `return ${HIDE_SECRETS}`)(document), true);
  assert.deepEqual(
    elements.map((e) => e.textContent),
    [HIDDEN, HIDDEN]
  );
});

test('the native suites never print the Recovery Key', () => {
  ['desktop.webdriver.mjs', 'android.app.mjs'].forEach((suite) => {
    const text = readFileSync(new URL(`../${suite}`, import.meta.url), 'utf8');
    // No assertion of node's is handed the key: its failure prints it.
    const statements = text.split(';');
    const printing = statements.filter(
      (s) => /\bassert\.\w+\(/.test(s) && /\brecoveryKey\b/.test(s)
    );
    assert.deepEqual(printing, [], suite);
    // What a failure captures is taken with the keys hidden.
    const failure = text.slice(text.lastIndexOf('} catch (error) {'));
    const hidden = failure.indexOf('captureFailure(');
    assert.ok(hidden >= 0, `${suite} captures a failure with the key shown`);
    assert.ok(
      hidden < failure.indexOf("shot('failure')"),
      `${suite} hides the key after the capture`
    );
    assert.ok(hidden < failure.indexOf('innerText'), `${suite} hides the key after the dump`);
  });
});

test('nothing of the page is captured unless the keys were hidden', async () => {
  const run = async (hide) => {
    let captured = false;
    await captureFailure({
      hide,
      capture: async () => {
        captured = true;
      },
    });
    return captured;
  };
  const quiet = console.error;
  console.error = () => undefined;
  try {
    assert.equal(await run(async () => true), true);
    // Failed, timed out (answered the fallback), or a key still showing.
    assert.equal(
      await run(async () => {
        throw new Error('the page did not answer');
      }),
      false
    );
    assert.equal(await run(async () => false), false);
    assert.equal(await run(async () => undefined), false);
  } finally {
    console.error = quiet;
  }
});

test('the page expression answers false while a key still shows', () => {
  // A key the page puts back at once: hiding it did not hold.
  const stubborn = {
    get textContent() {
      return 'EsTa bQx1 Zz9k';
    },
    set textContent(_) {
      // The page puts the key back.
    },
  };
  const document = { querySelectorAll: () => [stubborn] };
  // eslint-disable-next-line no-new-func
  assert.equal(new Function('document', `return ${HIDE_SECRETS}`)(document), false);
});
