import test from 'node:test';
import assert from 'node:assert/strict';
import { pageStorageStartProblem, storeEncryptionText, storeProblem } from './storeEncryption';

test('the start errors about the data key are told apart', () => {
  assert.deepEqual(storeProblem('[dirac:store-key-lost] the key is gone'), {
    problem: 'storeKeyLost',
    message: 'the key is gone',
  });
  assert.deepEqual(storeProblem('[dirac:secret-store-unreachable] locked'), {
    problem: 'secretStoreUnreachable',
    message: 'locked',
  });
  assert.deepEqual(storeProblem('[dirac:store-not-converted] no space'), {
    problem: 'storeNotConverted',
    message: 'no space',
  });
  assert.equal(storeProblem('Another copy of Dirac is using its data'), undefined);
  assert.equal(storeProblem('the [dirac:store-key-lost] mark only counts first'), undefined);
});

test('the settings say how the data is kept, never more', () => {
  assert.equal(
    storeEncryptionText({ state: 'encrypted', store: 'the macOS Keychain' }),
    'Encrypted. The key is kept in the macOS Keychain.'
  );
  assert.match(
    storeEncryptionText({ state: 'plain', reason: 'no session bus' }) ?? '',
    /^Data on this device is unencrypted\. .*\(no session bus\)/
  );
  assert.equal(storeEncryptionText({ state: 'notOffered' }), undefined);
  assert.match(storeEncryptionText({ state: 'notYet' }) ?? '', /^Not encrypted on this system yet/);
  assert.equal(storeEncryptionText({ state: 'pending' }), undefined);
  assert.equal(storeEncryptionText(undefined), undefined);
});

test('a page whose storage could not be loaded does not start as if nothing were kept', () => {
  assert.equal(pageStorageStartProblem(undefined), undefined);
  assert.deepEqual(
    pageStorageStartProblem('could not open storage.sqlite3: file is not a database'),
    {
      reason: 'pageStorage',
      message: 'could not open storage.sqlite3: file is not a database',
    }
  );
  assert.deepEqual(pageStorageStartProblem('[dirac:store-key-lost] the key is gone'), {
    reason: 'storeKeyLost',
    message: 'the key is gone',
  });
});

test('data left unencrypted after a failed conversion is said so', () => {
  const text = storeEncryptionText({
    state: 'plain',
    reason:
      'Dirac couldn’t encrypt the data on this device (no room). Nothing was lost. Dirac will try again the next time it starts.',
    conversionFailed: true,
  });
  assert.equal(
    text,
    'Not encrypted yet. Dirac couldn’t encrypt the data on this device (no room). Nothing was lost. Dirac will try again the next time it starts.'
  );
});
