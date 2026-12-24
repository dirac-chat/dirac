import test from 'node:test';
import assert from 'node:assert/strict';
import { serverFromInput } from './serverAddress';

test('a homeserver is taken without the spaces and slashes around it', () => {
  assert.equal(serverFromInput(' example.org/ '), 'example.org');
  assert.equal(serverFromInput('https://example.org//'), 'https://example.org');
  assert.equal(serverFromInput('http://localhost:8008'), 'http://localhost:8008');
  assert.equal(serverFromInput('https.example'), 'https.example');
});

test('a scheme alone names no homeserver yet', () => {
  ['https:', 'https:/', 'https://', ' HTTP:// ', 'http:', '', '  '].forEach((typed) => {
    assert.equal(serverFromInput(typed), '', typed);
  });
});
