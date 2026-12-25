import test from 'node:test';
import assert from 'node:assert/strict';
import { isPickedServer, serverFromInput } from './serverAddress';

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

test('the server of a Matrix ID is the one that was picked, however either is written', () => {
  const at = 'https://matrix.example.org/';
  ['example.org', 'Example.ORG', 'https://example.org', 'https://Example.org'].forEach((picked) => {
    assert.equal(isPickedServer('example.org', picked, at), true, picked);
    assert.equal(isPickedServer('EXAMPLE.org', picked, at), true, picked);
  });
  assert.equal(
    isPickedServer('home.lan:8008', 'http://home.lan:8008', 'http://home.lan:8008'),
    true
  );
  // One picked without encryption is not where the name alone leads.
  assert.equal(isPickedServer('example.org', 'http://example.org', at), false);
  assert.equal(isPickedServer('other.example', 'example.org', at), false);
  assert.equal(isPickedServer('example.org.evil.example', 'example.org', at), false);
});
