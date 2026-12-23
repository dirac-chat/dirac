import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getFileNameWithoutExt,
  isAnimatedImageSource,
  normalizeMimeType,
  safeFile,
} from './mimeTypes';

test('a type is compared by its first part, in small letters', () => {
  assert.equal(normalizeMimeType(' Text/Plain ; charset=utf-8'), 'text/plain');
  [undefined, null, 5, {}, '', ' ; a=b'].forEach((type) =>
    assert.equal(normalizeMimeType(type), undefined)
  );
});

test('a picked file goes out under a type that is known, or as bytes', () => {
  const typeOf = (type: string) => safeFile(new File(['a'], 'a', { type })).type;
  ['image/png', 'video/mp4', 'audio/ogg', 'text/plain', 'application/pdf'].forEach((type) =>
    assert.equal(typeOf(type), type)
  );
  assert.equal(typeOf('text/plain; charset=utf-8'), 'text/plain');
  ['image/heic', 'application/x-msdownload', ''].forEach((type) =>
    assert.equal(typeOf(type), 'application/octet-stream')
  );
  const file = new File(['boat'], 'boat.heic', { type: 'image/heic', lastModified: 5 });
  const { name, size, lastModified } = safeFile(file);
  assert.deepEqual([name, size, lastModified], ['boat.heic', 4, 5]);
});

test('a name goes without its ending', () => {
  const names = { 'boat.png': 'boat', 'a.b.png': 'a.b', boat: 'boat', '.png': '.png', '': '' };
  Object.entries(names).forEach(([name, plain]) =>
    assert.equal(getFileNameWithoutExt(name), plain)
  );
});

test('a picture that moves is told by its type or its name', () => {
  assert.equal(isAnimatedImageSource(undefined, 'IMAGE/GIF'), true);
  assert.equal(isAnimatedImageSource('wave.GIF ', 'image/png'), true);
  assert.equal(isAnimatedImageSource('wave.apng'), true);
  assert.equal(isAnimatedImageSource('gif', 'image/png'), false);
  assert.equal(isAnimatedImageSource(), false);
});
