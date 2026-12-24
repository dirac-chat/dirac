import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../../backend/client';
import { MediaTooLargeError } from '../../../utils/media/mediaTooLarge';
import { asSentence, failedBecause, keptBecause } from './reasons';

test('no reason of the preparation reaches the user in its own words', () => {
  assert.equal(
    keptBecause('Image exceeds safe decoding budget'),
    'the picture has too many pixels or frames'
  );
  assert.equal(
    keptBecause('Encoder changed the animation frame sequence'),
    'compression would change how the animation plays'
  );
  assert.equal(keptBecause('something new'), 'Dirac couldn’t create a compressed copy');
});

test('a failed transfer is told by what the homeserver answered', () => {
  const matrix = (status: number, errcode?: string) =>
    new BackendError({ code: 'matrix', message: 'raw', matrix: { status, errcode } } as never);
  assert.equal(
    failedBecause('download', new Error('Media download failed: 404')),
    'Dirac couldn’t find the picture on the server'
  );
  assert.equal(
    failedBecause('download', new MediaTooLargeError()),
    'the file is too large for Dirac to process'
  );
  assert.equal(failedBecause('upload', matrix(413)), 'the file exceeds your server’s upload limit');
  assert.equal(
    failedBecause('upload', matrix(429, 'M_LIMIT_EXCEEDED')),
    'the server asked Dirac to try again later'
  );
  assert.equal(failedBecause('upload', matrix(500)), 'the upload failed');
  assert.equal(failedBecause('upload', new Error('anything')), 'the upload failed');
});

test('a reason alone is a sentence', () => {
  assert.equal(asSentence('the upload failed'), 'The upload failed.');
  assert.equal(asSentence('No connection.'), 'No connection.');
});
