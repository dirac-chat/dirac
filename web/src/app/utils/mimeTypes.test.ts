import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FALLBACK_MIMETYPE,
  getFileNameWithoutExt,
  isAnimatedImageSource,
  isDrawingMimeType,
  knownMimeType,
  normalizeMimeType,
  safeFile,
} from './mimeTypes';

test('a type is compared by its first part, in small letters', () => {
  assert.equal(normalizeMimeType(' Text/Plain ; charset=utf-8'), 'text/plain');
  [undefined, null, 5, {}, '', ' ; a=b'].forEach((type) =>
    assert.equal(normalizeMimeType(type), undefined)
  );
});

test('a type nobody shows counts as mere bytes', () => {
  assert.equal(knownMimeType('VIDEO/WebM; codecs=vp8'), 'video/webm');
  assert.equal(knownMimeType('video/quicktime'), 'video/mp4');
  ['video/x-matroska', 'audio/x-odd', 'image/heic', 'image/svg+xml', '', undefined, 5].forEach(
    (type) => assert.equal(knownMimeType(type), FALLBACK_MIMETYPE, `${type}`)
  );
});

test('a picked file goes out under a type that is known, or as bytes', () => {
  const typeOf = (type: string) => safeFile(new File(['a'], 'a', { type })).type;
  ['image/png', 'video/mp4', 'audio/ogg', 'text/plain', 'application/pdf'].forEach((type) =>
    assert.equal(typeOf(type), type)
  );
  assert.equal(typeOf('text/plain; charset=utf-8'), 'text/plain');
  assert.equal(typeOf('video/quicktime'), 'video/mp4');
  ['image/heic', 'application/x-msdownload', ''].forEach((type) =>
    assert.equal(typeOf(type), FALLBACK_MIMETYPE)
  );
  const { name, size } = safeFile(new File(['boat'], 'boat.heic', { type: 'image/heic' }));
  assert.deepEqual([name, size], ['boat.heic', 4]);
});

test('a file that goes out as it is stays the same file', () => {
  const file = new File(['boat'], 'boat.png', { type: 'image/png' });
  assert.equal(safeFile(file), file);
});

test('a name goes without its ending', () => {
  const names = { 'boat.png': 'boat', 'a.b.png': 'a.b', boat: 'boat', '.png': '.png', '': '' };
  Object.entries(names).forEach(([name, plain]) =>
    assert.equal(getFileNameWithoutExt(name), plain)
  );
});

test('a picture that moves is told by its type or its name', () => {
  assert.equal(isAnimatedImageSource(undefined, 'IMAGE/GIF'), true);
  assert.equal(isAnimatedImageSource('wave.GIF', 'image/png'), true);
  assert.equal(isAnimatedImageSource('wave.apng'), true);
  assert.equal(isAnimatedImageSource('gif', 'image/png'), false);
  assert.equal(isAnimatedImageSource({ a: 1 }), false);
  assert.equal(isAnimatedImageSource(), false);
});

test('a drawing is known by each of its names', () => {
  ['image/svg+xml', 'image/SVG', 'image/svg+xml; charset=utf-8', 'image/svg-xml'].forEach((type) =>
    assert.equal(isDrawingMimeType(type), true, type)
  );
  ['image/png', 'image/svgz', undefined, 5].forEach((type) =>
    assert.equal(isDrawingMimeType(type), false, `${type}`)
  );
});
