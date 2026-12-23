import assert from 'node:assert/strict';
import test from 'node:test';
import { getMatrixToRoom, getMatrixToRoomEvent, getMatrixToUser } from '../plugins/matrix-to';
import { sanitizeCustomHtml } from './sanitize';

test('formatting stays, also a lot of it', () => {
  const rainbow = '<font color="#ff0000">a</font>'.repeat(1500);
  assert.equal(sanitizeCustomHtml(rainbow), rainbow);
  const table = `<table>${'<tr><td><b>1</b></td></tr>'.repeat(900)}</table>`;
  assert.equal(sanitizeCustomHtml(table), table);
  const nested = `<b><i><u>${'<p>word</p>'.repeat(1000)}</u></i></b>`;
  assert.equal(sanitizeCustomHtml(nested), nested);
});

test('formatting left open over a very long message is taken off, the rest stays', () => {
  const html = `${'<b>'.repeat(50)}${'<p>word <sub>1</sub></p>'.repeat(1000)}`;
  assert.equal(sanitizeCustomHtml(html), '<p>word <sub>1</sub></p>'.repeat(1000));
});

test('a link keeps an address with a scheme that may be opened, and no other', () => {
  const href = (address: string) =>
    /href="([^"]*)"/.exec(sanitizeCustomHtml(`<a href="${address}">a</a>`))?.[1];
  [
    'https://example.org/a?b=c#d',
    'HTTPS://example.org/',
    'mailto:ann@example.org',
    'magnet:?xt=a',
    // The links Dirac makes for people, rooms and messages.
    getMatrixToUser('@ann:example.org'),
    getMatrixToRoom('#harbor:example.org'),
    getMatrixToRoom('!harbor:example.org', ['example.org']),
    getMatrixToRoomEvent('!harbor:example.org', '$message'),
  ].forEach((address) => assert.equal(href(address), address));
  ['/public/a.html', '#/home/', 'a.html', '//example.org', 'file:///a', ''].forEach((address) =>
    assert.equal(href(address), undefined, address)
  );
});

test('a picture without an address leaves its text', () => {
  assert.equal(sanitizeCustomHtml('a <img alt="b"> c'), 'a <span>b</span> c');
  assert.equal(sanitizeCustomHtml('a <img src=""> c'), 'a <span></span> c');
  assert.match(sanitizeCustomHtml('<img src="mxc://a/b" alt="c">'), /^<img src="mxc:\/\/a\/b"/);
});

test('HTML nested too deep to be read whole is not shown in part', () => {
  const nested = (depth: number) =>
    `before ${'<div>'.repeat(depth)}inside${'</div>'.repeat(depth)} after`;
  assert.match(sanitizeCustomHtml(nested(900)), /^before .*inside.* after$/);
  assert.equal(sanitizeCustomHtml(nested(5000)), '');
});
