import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopSizeProblems } from './check-desktop-size.mjs';

function universal({ intelLocals = 0, armStrings = 0, armDwarf = false } = {}) {
  const header = Buffer.alloc(48);
  header.writeUInt32BE(0xcafebabe);
  header.writeUInt32BE(2, 4);
  const slices = [
    { cpu: 0x01000007, locals: intelLocals, strings: 0, dwarf: false },
    { cpu: 0x0100000c, locals: 0, strings: armStrings, dwarf: armDwarf },
  ];
  let offset = header.length;
  for (const [index, { cpu, locals, strings, dwarf }] of slices.entries()) {
    const bytes = Buffer.alloc(32 + 24 + 80 + (dwarf ? 72 : 0));
    bytes.writeUInt32LE(0xfeedfacf);
    bytes.writeUInt32LE(cpu, 4);
    bytes.writeUInt32LE(dwarf ? 3 : 2, 16);
    bytes.writeUInt32LE(bytes.length - 32, 20);
    // LC_SYMTAB and LC_DYSYMTAB, then an optional __DWARF segment.
    bytes.writeUInt32LE(2, 32);
    bytes.writeUInt32LE(24, 36);
    bytes.writeUInt32LE(strings, 52);
    bytes.writeUInt32LE(0x0b, 56);
    bytes.writeUInt32LE(80, 60);
    bytes.writeUInt32LE(locals, 68);
    if (dwarf) {
      bytes.writeUInt32LE(0x19, 136);
      bytes.writeUInt32LE(72, 140);
      bytes.write('__DWARF', 144);
    }

    const entry = 8 + index * 20;
    header.writeUInt32BE(cpu, entry);
    header.writeUInt32BE(offset, entry + 8);
    header.writeUInt32BE(bytes.length, entry + 12);
    slices[index].bytes = bytes;
    offset += bytes.length;
  }
  return Buffer.concat([header, ...slices.map(({ bytes }) => bytes)]);
}

test('the macOS guard checks symbols and debug information in each architecture', () => {
  assert.deepEqual(desktopSizeProblems('macos', universal({ armStrings: 8000 })), []);
  const problems = desktopSizeProblems('macos', universal({ intelLocals: 1, armStrings: 250_000, armDwarf: true }));
  assert.deepEqual(problems.map((problem) => problem.split(/ is| still/)[0]), ['x86_64', 'arm64', 'arm64']);
  const truncated = universal().subarray(0, 100);
  assert.throws(() => desktopSizeProblems('macos', truncated), /invalid universal Mach-O slice/);
});
