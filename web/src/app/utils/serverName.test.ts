import assert from 'node:assert/strict';
import test from 'node:test';
import { isServerName } from './serverName';

test('server names with a DNS name, an IP address and a port are valid', () => {
  [
    'example.org',
    'matrix.example.org:8448',
    'localhost',
    '1.2.3.4',
    '1.2.3.4:80',
    '[::1]',
    '[1234:5678::abcd]:8448',
  ].forEach((name) => assert.equal(isServerName(name), true, name));
});

test('anything else is not a server name', () => {
  [
    '',
    ' ',
    'not a server',
    'example.org:',
    'example.org:0',
    'example.org:70000',
    'a..b',
    '-a.org',
    'a-.org',
    '[]',
    '[zz]',
    'exa_mple.org',
    42,
    null,
    undefined,
  ].forEach((name) => assert.equal(isServerName(name), false, String(name)));
});
