import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fileNameEnding,
  namingType,
  resolveDownloadName,
  shownFileName,
  splitFileName,
} from './downloadName';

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

test('a file name is shown in one line, without blanks in rows', () => {
  const blank = '\u3164\u2800\u00a0\u2003';
  const spread = ` notes\n\n${blank.repeat(50)}2024\u200b.t\u00adxt `;
  assert.equal(shownFileName(spread), 'notes 2024.txt');
  const family = '👩‍👩‍👧 می‌خواهم.png';
  assert.equal(shownFileName(family), family);
  assert.equal(
    resolveDownloadName({ filename: `notes${blank.repeat(50)}.txt`, kind: 'file' }),
    'notes .txt'
  );
});

test('a file is known by the ending of its name', () => {
  const endings = [
    ['photos.ZIP', 'zip'],
    ['song.mp3', 'mp3'],
    ['notes.pdf.txt', 'txt'],
    [`notes.pdf${' '.repeat(80)}.txt `, 'txt'],
    ['notes', undefined],
    ['.profile', undefined],
    ['Meeting of 24. December', undefined],
  ] as const;
  endings.forEach(([name, ending]) => assert.equal(fileNameEnding(name), ending, name));
});

test('the last part of a long file name stands for itself', () => {
  assert.deepEqual(splitFileName('notes.txt'), ['notes.txt', '']);
  const long = `The plans of the harbor ${'and the pier '.repeat(20)}2024.txt`;
  const [start, end] = splitFileName(long);
  assert.equal(start + end, long);
  assert.equal(end, 'pier 2024.txt'.padStart(14));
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
