import test from 'node:test';
import assert from 'node:assert/strict';
import { clientAllowedServer } from '../../hooks/useClientConfig';
import { isPickedServer, serverFromInput, serverOfAddress, userToSend } from './serverAddress';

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

test('an address that names a homeserver not taken is for none that is shown', () => {
  const closed = { homeserverList: ['example.org', 'other.example'] };
  const at = (asked?: string) => serverOfAddress(closed, asked);
  assert.deepEqual(at('blocked.example'), { server: 'example.org', refused: true });
  assert.deepEqual(at('http://example.org'), { server: 'example.org', refused: true });
  [undefined, '', ' ', 'https://', 'https://Example.org/', 'example.org'].forEach((asked) =>
    assert.deepEqual(at(asked), { server: 'example.org', refused: false }, asked)
  );
  assert.deepEqual(at('other.example'), { server: 'other.example', refused: false });
  assert.deepEqual(serverOfAddress({ ...closed, allowCustomHomeservers: true }, 'any.example'), {
    server: 'any.example',
    refused: false,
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

test('only the server of a full Matrix ID is sent in lower case', () => {
  assert.equal(userToSend('@Robin:Example.ORG'), '@Robin:example.org');
  assert.equal(userToSend('@robin:Home.LAN:8008'), '@robin:home.lan:8008');
  assert.equal(userToSend('@robin:[2001:DB8::1]:8448'), '@robin:[2001:db8::1]:8448');
  ['Robin', 'Robin@Example.org', '@robin', 'robin:Example.org'].forEach((typed) => {
    assert.equal(userToSend(typed), typed);
  });
});

test('a homeserver of the list is allowed however it is written', () => {
  const homeserverList = ['example.org', 'Other.example'];
  ['example.org', 'Example.ORG', 'other.example', 'Other.example'].forEach((server) => {
    assert.equal(clientAllowedServer({ homeserverList }, server), true, server);
  });
  ['elsewhere.example', 'example.org.evil.example', ''].forEach((server) => {
    assert.equal(clientAllowedServer({ homeserverList }, server), false, server);
  });
  assert.equal(clientAllowedServer({}, 'example.org'), false);
  assert.equal(clientAllowedServer({ allowCustomHomeservers: true }, 'example.org'), true);
});
