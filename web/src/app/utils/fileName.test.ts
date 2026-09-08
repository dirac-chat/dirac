import assert from 'node:assert/strict';
import test from 'node:test';
import { getFileName } from './fileName';

test('upload names preserve Files and provide names for generated Blobs', () => {
  assert.equal(getFileName(new File(['image'], 'photo.png')), 'photo.png');
  assert.equal(getFileName(new Blob(['image'])), 'Attachment');
  assert.equal(getFileName(new Blob(['image']), 'thumbnail.png'), 'thumbnail.png');
  assert.equal(getFileName(new File(['image'], '')), 'Attachment');
});
