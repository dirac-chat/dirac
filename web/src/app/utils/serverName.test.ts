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
    'matrix.example.org.',
    'matrix.example.org.:8448',
    '[::ffff:192.0.2.1]',
    '[2001:db8:0:0:0:0:0:1]',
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
    '[:::]',
    '[1::2::3]',
    '[1:2:3:4:5:6:7]',
    '[1:2:3:4:5:6:7:8:9]',
    '[::12345]',
    '[::1.2.3.999]',
    '.',
    'example..org.',
    'exa_mple.org',
    42,
    null,
    undefined,
  ].forEach((name) => assert.equal(isServerName(name), false, String(name)));
});
