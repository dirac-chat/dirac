import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { missingClasses, requiredClasses, zipEntries } from './check-android-apk.mjs';

/** A zip archive of `files` (name to contents), deflated or stored. */
const zip = (files, method = 8) => {
  const locals = [];
  const central = [];
  let offset = 0;
  Object.entries(files).forEach(([name, contents]) => {
    const data = Buffer.from(contents);
    const stored = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(stored.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, stored);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + stored.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
};

const dex = (...descriptors) => `dex\n035\0${descriptors.join('\0')}\0`;

test('an app with the verifier in any of its dex files passes', () => {
  [8, 0].forEach((method) => {
    const apk = zip(
      {
        'AndroidManifest.xml': 'manifest',
        'classes.dex': dex('Lchat/dirac/MainActivity;'),
        'classes2.dex': dex(...requiredClasses, 'Lkotlin/Unit;'),
      },
      method
    );
    assert.deepEqual(missingClasses(apk), []);
  });
});

test('an app built without the verifier fails, naming what it lacks', () => {
  const apk = zip({ 'classes.dex': dex('Lchat/dirac/MainActivity;') });
  assert.deepEqual(missingClasses(apk), requiredClasses);
  // A name elsewhere in the app (a resource) does not count.
  const named = zip({
    'classes.dex': dex('Lchat/dirac/MainActivity;'),
    'res/raw/notes.txt': requiredClasses[0],
  });
  assert.deepEqual(missingClasses(named), requiredClasses);
});

test('what is not a zip archive is refused', () => {
  assert.throws(() => zipEntries(Buffer.from('not an apk at all, just some bytes')), /not a zip/);
});
