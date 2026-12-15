import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  adler32,
  definedClasses,
  dexDirectory,
  loadedDexNames,
  missingClasses,
  requiredClasses,
  zipEntries,
} from './check-android-apk.mjs';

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

/**
 * A dex file that names `referenced` classes (in its string and type tables,
 * as a call to them does) and defines `defined` ones (in its class_defs).
 */
const dexFile = ({ defined = [], referenced = [] }) => {
  const strings = [...defined, ...referenced];
  const header = 0x70;
  const stringIdsOff = header;
  const typeIdsOff = stringIdsOff + 4 * strings.length;
  const classDefsOff = typeIdsOff + 4 * strings.length;
  let dataOff = classDefsOff + 32 * defined.length;
  const data = strings.map((text) => {
    const bytes = Buffer.from(text, 'utf8');
    // A one-byte length (in UTF-16 units) is enough for these names.
    return Buffer.concat([Buffer.from([bytes.length]), bytes, Buffer.from([0])]);
  });
  const dataSize = data.reduce((sum, bytes) => sum + bytes.length, 0);
  // An empty map, 4-aligned, at the end.
  const mapOff = Math.ceil((dataOff + dataSize) / 4) * 4;
  const file = Buffer.alloc(mapOff + 4);
  file.writeUInt32LE(mapOff, 0x34);
  file.write('dex\n035\0', 0, 'latin1');
  file.writeUInt32LE(file.length, 0x20);
  file.writeUInt32LE(header, 0x24);
  file.writeUInt32LE(0x12345678, 0x28);
  file.writeUInt32LE(strings.length, 0x38);
  file.writeUInt32LE(stringIdsOff, 0x3c);
  file.writeUInt32LE(strings.length, 0x40);
  file.writeUInt32LE(typeIdsOff, 0x44);
  file.writeUInt32LE(defined.length, 0x60);
  file.writeUInt32LE(classDefsOff, 0x64);
  strings.forEach((_, i) => {
    file.writeUInt32LE(dataOff, stringIdsOff + 4 * i);
    data[i].copy(file, dataOff);
    dataOff += data[i].length;
    // Type i is string i.
    file.writeUInt32LE(i, typeIdsOff + 4 * i);
  });
  defined.forEach((_, i) => file.writeUInt32LE(i, classDefsOff + 32 * i));
  return sealed(file);
};

/** `file` with its checksum written again, after a change. */
const sealed = (file) => {
  file.writeUInt32LE(adler32(file.subarray(0x0c)), 0x08);
  return file;
};

const dex = (...defined) => dexFile({ defined });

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
  // Nor does code that calls it: a dex file that refers to the class
  // without defining it.
  const referenced = zip({
    'classes.dex': dexFile({
      defined: ['Lchat/dirac/MainActivity;'],
      referenced: [...requiredClasses],
    }),
  });
  assert.deepEqual(missingClasses(referenced), requiredClasses);
});

test('the classes a dex file defines are read from its class definitions', () => {
  const file = dexFile({ defined: ['La/B;', 'Lc/D;'], referenced: ['Le/F;'] });
  assert.deepEqual([...definedClasses(file)], ['La/B;', 'Lc/D;']);
  assert.throws(
    () => definedClasses(Buffer.from('PK not a dex file at all, though long enough'.repeat(3))),
    /not a dex/
  );
});

test('what is not a zip archive is refused', () => {
  assert.throws(() => zipEntries(Buffer.from('not an apk at all, just some bytes')), /not a zip/);
});

test('a dex file Android would not load is refused, not read', () => {
  const good = () => dexFile({ defined: [...requiredClasses] });
  assert.deepEqual([...definedClasses(good())], requiredClasses);
  const damaged = [
    // Big-endian.
    (file) => file.writeUInt32LE(0x78563412, 0x28),
    // Declared longer than it is.
    (file) => file.writeUInt32LE(file.length + 32, 0x20),
    // Another header size.
    (file) => file.writeUInt32LE(0x80, 0x24),
    // A class definition cut short: the section runs past the end.
    (file) => file.writeUInt32LE(file.length - 4, 0x64),
    // String ids outside the file.
    (file) => file.writeUInt32LE(file.length, 0x3c),
  ];
  damaged.forEach((damage, i) => {
    const file = good();
    damage(file);
    assert.throws(() => definedClasses(sealed(file)), /damaged dex/, `case ${i}`);
  });
  ['999', '030', '036', '041'].forEach((number) => {
    const version = good();
    version.write(number, 4, 'latin1');
    assert.throws(() => definedClasses(sealed(version)), /not a dex/, number);
  });
  // Changed after it was written: its checksum no longer matches.
  const changed = good();
  changed[changed.length - 5] ^= 1;
  assert.throws(() => definedClasses(changed), /checksum/);
  // No map.
  const unmapped = good();
  unmapped.writeUInt32LE(0, 0x34);
  assert.throws(() => definedClasses(sealed(unmapped)), /no map/);
  // A map that claims more entries than fit.
  const overfull = good();
  overfull.writeUInt32LE(3, overfull.readUInt32LE(0x34));
  assert.throws(() => definedClasses(sealed(overfull)), /map outside/);
  assert.equal(adler32(Buffer.from('Wikipedia')), 0x11e60398);
});

test('only the dex files Android loads count, in order and without gaps', () => {
  assert.deepEqual(loadedDexNames(['classes2.dex', 'classes.dex', 'classes4.dex', 'a.dex']), [
    'classes.dex',
    'classes2.dex',
  ]);
  assert.deepEqual(loadedDexNames(['classes2.dex']), []);
  const apk = zip({
    'classes.dex': dex('Lchat/dirac/MainActivity;'),
    'classes3.dex': dex(...requiredClasses),
  });
  assert.deepEqual(missingClasses(apk), requiredClasses);
});

test('an app bundle is read from the dex files of its base module', () => {
  const manifest = { 'base/manifest/AndroidManifest.xml': 'manifest' };
  const bundle = zip({
    ...manifest,
    'base/dex/classes.dex': dex('Lchat/dirac/MainActivity;'),
    'base/dex/classes2.dex': dex(...requiredClasses),
  });
  assert.deepEqual(missingClasses(bundle), []);
  // A bundle's top-level or gapped dex files are never loaded.
  const misplaced = zip({
    ...manifest,
    'base/dex/classes.dex': dex('Lchat/dirac/MainActivity;'),
    'base/dex/classes3.dex': dex(...requiredClasses),
    'classes2.dex': dex(...requiredClasses),
  });
  assert.deepEqual(missingClasses(misplaced), requiredClasses);
  assert.equal(dexDirectory(Object.keys(manifest)), 'base/dex/');
  assert.equal(dexDirectory(['AndroidManifest.xml', 'classes.dex']), '');
});
