import assert from 'node:assert/strict';
import test from 'node:test';
import { textFileLanguage } from './textFiles';
import { languageTitle } from '../plugins/code-colors/colored';

test('a file is read in the language of its name, whatever type it came with', () => {
  const titles: Record<string, string> = {
    'main.rs': 'Rust',
    'a.b.py': 'Python',
    'App.TSX': 'TSX',
    'index.ts': 'TypeScript',
    'values.yml': 'YAML',
    'tool.ps1': 'PowerShell',
    'main.tf': 'HCL',
    Dockerfile: 'Dockerfile',
    'Dockerfile.dev': 'Dockerfile',
    Makefile: 'Makefile',
    'CMakeLists.txt': 'CMake',
    'go.mod': 'Go module',
    '.bashrc': 'Shell',
    'fix.patch': 'Diff',
    'page.vue': 'Vue',
  };
  Object.entries(titles).forEach(([name, title]) => {
    ['', 'text/plain', 'application/octet-stream', 'video/mp2t'].forEach((type) => {
      const language = textFileLanguage(name, type);
      assert.equal(languageTitle(language ?? ''), title, `${name}, ${type}`);
    });
  });
});

test('without a name that tells, the type does', () => {
  assert.equal(textFileLanguage('data', 'application/json'), 'json');
  assert.equal(textFileLanguage('data', 'text/plain; charset=utf-8'), '');
  assert.equal(textFileLanguage('run', 'application/x-sh'), 'sh');
  assert.equal(textFileLanguage('a.unknown', 'text/x-c'), 'c');
  assert.equal(textFileLanguage('A', 'text/x-java-source,java'), 'java');
  assert.equal(textFileLanguage('notes.txt', 'text/plain'), 'txt');
});

test('what is no text is not opened as one', () => {
  ['a.zip', 'a.docx', 'a.mat', 'a', 'constructor', 'a.constructor'].forEach((name) =>
    assert.equal(textFileLanguage(name, 'application/octet-stream'), undefined, name)
  );
});
