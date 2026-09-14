import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDownloadName } from './downloadName';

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
