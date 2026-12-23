import assert from 'node:assert/strict';
import test from 'node:test';
import { namingType, resolveDownloadName, shownFileName } from './downloadName';

test('downloads preserve long extensions from attachment filenames and message bodies', () => {
  ['My Modpack.mrpack', 'My Modpack.MRPACK', 'archive.torrent'].forEach((name) => {
    [{ filename: name, body: 'A caption' }, { body: name }].forEach((source) => {
      assert.equal(
        resolveDownloadName({ ...source, mimeType: 'application/octet-stream', kind: 'file' }),
        name
      );
    });
  });
});

test('a file name reads in the order of its characters', () => {
  const controls = [0x61c, 0x200e, 0x200f, 0x202a, 0x202c, 0x202e, 0x2066, 0x2069];
  controls.forEach((code) => {
    const mark = String.fromCodePoint(code);
    const name = `notes${mark}2024.txt${mark}`;
    assert.equal(shownFileName(name), 'notes2024.txt');
    assert.equal(resolveDownloadName({ filename: name, kind: 'file' }), 'notes2024.txt');
    assert.equal(
      resolveDownloadName({
        url: `https://example.com/${encodeURIComponent(`a${mark}b.txt`)}`,
        kind: 'file',
      }),
      'ab.txt'
    );
  });
  // Names in other scripts, and emoji of several parts, stay as they are.
  ['מסמך.pdf', 'مستند.pdf', '👩‍👩‍👧.png'].forEach((name) => {
    assert.equal(shownFileName(name), name);
    assert.equal(resolveDownloadName({ filename: name }), name);
  });
});

test('download suffixes stay before long extensions', () => {
  assert.match(
    resolveDownloadName({
      filename: 'My Modpack.mrpack',
      mimeType: 'application/octet-stream',
      suffixMode: 'all',
      stableId: 'mxc://example/pack',
    }),
    /^My Modpack-[a-z0-9]{4}\.mrpack$/
  );
  assert.match(
    resolveDownloadName({ filename: 'file.mrpack', kind: 'file', suffixMode: 'generic' }),
    /^file-[a-z0-9]{4}\.mrpack$/
  );
});

test('downloads recover long extensions from source URLs', () => {
  assert.equal(
    resolveDownloadName({ url: 'https://example.com/My%20Modpack.mrpack', kind: 'file' }),
    'My Modpack.mrpack'
  );
  assert.equal(
    resolveDownloadName({ url: 'https://example.com/pack?format=mrpack', kind: 'file' }),
    'pack.mrpack'
  );
});

test('short extensions and extensionless download fallbacks still work', () => {
  assert.equal(resolveDownloadName({ filename: 'report.pdf' }), 'report.pdf');
  assert.equal(resolveDownloadName({ filename: 'photo', mimeType: 'image/png' }), 'image.png');
  assert.equal(resolveDownloadName({ filename: 'Modpack', kind: 'file' }), 'Modpack.bin');
});

test('long attachment names are shortened in the stem and keep their extension', () => {
  const versioned = ' v0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.1.json';
  [70, 90, 110, 300].forEach((prefixLength) => {
    const name = `${'Some Long Document Title'.repeat(15).slice(0, prefixLength)}${versioned}`;
    [{ filename: name, body: 'A caption' }, { body: name }].forEach((source) => {
      const resolved = resolveDownloadName({
        ...source,
        mimeType: 'application/json',
        url: 'mxc://example/doc',
        kind: 'file',
      });
      assert.ok(resolved.length <= 120, resolved);
      assert.match(resolved, /[^. ]\.json$/);
      assert.ok(name.startsWith(resolved.slice(0, -'.json'.length)), resolved);
    });
  });

  assert.match(
    resolveDownloadName({
      filename: `${'x'.repeat(200)}.json`,
      suffixMode: 'all',
      stableId: 'mxc://example/doc',
    }),
    /^x+-[a-z0-9]{4}\.json$/
  );
  assert.equal(
    resolveDownloadName({ filename: 'y'.repeat(200), kind: 'file' }),
    `${'y'.repeat(120)}.bin`
  );
});

test('a shortened name never ends in half an emoji', () => {
  // Half of one cannot be written to a file system, nor handed to the app.
  const half = /[\ud800-\udbff](?![\udc00-\udfff])/;
  [0, 1].forEach((shift) => {
    const long = `${'x'.repeat(shift)}${'🎉'.repeat(100)}`;
    [`${long}.json`, long, `${long}.${'e'.repeat(80)}`].forEach((filename) => {
      const resolved = resolveDownloadName({ filename, kind: 'file' });
      assert.doesNotMatch(resolved, half);
      assert.ok(resolved.includes('🎉'));
    });
  });
});

test('URL-derived downloads retain the final extension after dots in the stem', () => {
  ['image.abcdef.png', 'My.Modpack.mrpack', 'photo.v2.png'].forEach((name) => {
    const url = `https://example.com/${name}`;
    assert.equal(resolveDownloadName({ url }), name);
    const finalDot = name.lastIndexOf('.');
    const withSuffix = resolveDownloadName({ url, suffixMode: 'all' });
    assert.equal(withSuffix.slice(0, finalDot), name.slice(0, finalDot));
    assert.match(withSuffix.slice(finalDot, finalDot + 5), /^-[a-z0-9]{4}$/);
    assert.equal(withSuffix.slice(finalDot + 5), name.slice(finalDot));
  });
});

test('a HEIC or HEIF picture without an extension keeps its kind', () => {
  assert.equal(resolveDownloadName({ filename: 'sunset', mimeType: 'image/heic' }), 'sunset.heic');
  assert.equal(resolveDownloadName({ filename: 'sunset', mimeType: 'image/heif' }), 'sunset.heif');
  assert.equal(
    resolveDownloadName({ filename: 'burst', mimeType: 'image/heic-sequence' }),
    'burst.heics'
  );
});

test('the declared type names a file the homeserver sends as plain bytes', () => {
  assert.equal(namingType('application/octet-stream', 'image/heic'), 'image/heic');
  assert.equal(namingType('', 'image/heif'), 'image/heif');
  assert.equal(namingType(undefined, 'image/heif'), 'image/heif');
  assert.equal(namingType('image/png', 'image/heic'), 'image/png');
  assert.equal(
    resolveDownloadName({
      filename: 'sunset',
      mimeType: namingType('application/octet-stream', 'image/heic'),
    }),
    'sunset.heic'
  );
});

test('a picture named by a person or room gets the ending of its type', () => {
  const name = (title: string) => resolveDownloadName({ title, mimeType: 'image/png' });
  assert.equal(name('@ada:example.org'), '@ada_example.org.png');
  assert.equal(name('Node.js'), 'Node.js.png');
  assert.equal(name('Ada'), 'Ada.png');
});
