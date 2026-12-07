#!/usr/bin/env node
// Check the packaged executable after bundling. Both slices of the universal
// app are checked; macOS still needs a small table of dynamic symbols.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { elfSections } from './check-android-size.mjs';

const MB = 1_000_000;
// Stripping the alpha.1 release left a 145 MB Linux binary and a 256 MB Mac
// universal binary. Allow growth while failing on a large size regression.
const limits = { linux: 170 * MB, macos: 300 * MB };
const fatMagic = 0xcafebabe;
const mach64Magic = 0xfeedfacf;
const cpuNames = new Map([[0x01000007, 'x86_64'], [0x0100000c, 'arm64']]);
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x02;
const LC_DYSYMTAB = 0x0b;
const macSymbolAllowance = 128 * 1024;
const sizeText = (size) => `${(size / MB).toFixed(1)} MB`;

function machSlices(binary) {
  if (binary.length < 48 || binary.readUInt32BE(0) !== fatMagic || binary.readUInt32BE(4) !== 2) {
    throw new Error('expected a universal Mach-O with two slices');
  }
  const found = new Set();
  return [8, 28].map((at) => {
    const cpu = binary.readUInt32BE(at);
    const name = cpuNames.get(cpu);
    const offset = binary.readUInt32BE(at + 8);
    const length = binary.readUInt32BE(at + 12);
    if (!name || found.has(name) || offset < 48 || length < 32 || offset + length > binary.length) {
      throw new Error('invalid universal Mach-O slice');
    }
    found.add(name);
    const bytes = binary.subarray(offset, offset + length);
    if (bytes.readUInt32LE(0) !== mach64Magic || bytes.readUInt32LE(4) !== cpu) {
      throw new Error(`invalid ${name} Mach-O header`);
    }
    return { name, bytes };
  });
}

function machSymbols({ name, bytes }) {
  const commandCount = bytes.readUInt32LE(16);
  const end = 32 + bytes.readUInt32LE(20);
  if (end > bytes.length) throw new Error(`invalid ${name} Mach-O load commands`);
  let at = 32;
  let symbolBytes;
  let localSymbols;
  let dwarf = false;
  for (let index = 0; index < commandCount; index += 1) {
    if (at + 8 > end) throw new Error(`truncated ${name} Mach-O load command`);
    const command = bytes.readUInt32LE(at);
    const size = bytes.readUInt32LE(at + 4);
    if (size < 8 || at + size > end) throw new Error(`invalid ${name} Mach-O load command`);
    if (command === LC_SYMTAB && size >= 24) {
      const count = bytes.readUInt32LE(at + 12);
      symbolBytes = count * 16 + bytes.readUInt32LE(at + 20);
    }
    if (command === LC_DYSYMTAB && size >= 80) localSymbols = bytes.readUInt32LE(at + 12);
    if (command === LC_SEGMENT_64 && size >= 72 && bytes.toString('ascii', at + 8, at + 15) === '__DWARF') dwarf = true;
    at += size;
  }
  if (symbolBytes === undefined || localSymbols === undefined) throw new Error(`missing ${name} Mach-O symbol information`);
  return { symbolBytes, localSymbols, dwarf };
}

export function desktopSizeProblems(platform, binary) {
  const limit = limits[platform];
  if (platform !== 'linux' && platform !== 'macos') throw new Error(`unsupported desktop platform: ${platform}`);
  const problems = [];
  if (binary.length > limit) problems.push(`the binary is ${sizeText(binary.length)}, more than ${sizeText(limit)}`);
  if (platform === 'linux') {
    for (const { name, size } of elfSections(binary)) {
      if ((name === '.symtab' && size > 24) || (/^\.(?:z?debug)_/.test(name) && size > 0)) {
        problems.push(`the binary is not stripped: ${name} (${sizeText(size)})`);
      }
    }
  } else {
    for (const slice of machSlices(binary)) {
      const { symbolBytes, localSymbols, dwarf } = machSymbols(slice);
      if (localSymbols > 0 || symbolBytes > macSymbolAllowance) {
        problems.push(`${slice.name} is not stripped: ${localSymbols} local symbols, ${sizeText(symbolBytes)} of symbol data`);
      }
      if (dwarf) problems.push(`${slice.name} still has a DWARF segment`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [platform, path] = process.argv.slice(2);
    if (!platform || !path) throw new Error('usage: check-desktop-size.mjs linux|macos <packaged executable>');
    const binary = readFileSync(path);
    const problems = desktopSizeProblems(platform, binary);
    if (problems.length) throw new Error(`${path}:\n  ${problems.join('\n  ')}`);
    console.log(`${path}: ${sizeText(binary.length)}, stripped`);
  } catch (error) {
    console.error(`check-desktop-size: ${error.message}`);
    process.exitCode = 1;
  }
}
