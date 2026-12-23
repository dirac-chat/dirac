import assert from 'node:assert/strict';
import test from 'node:test';
import { HostFile } from '../../backend/hostFile';
import {
  getImageFileUrl,
  getMouseEventCords,
  getThumbnailDimensions,
  getVideoFileUrl,
  syntaxErrorPosition,
  tryDecodeURIComponent,
} from './dom';

// What needs a page is in tests/shared-helpers.browser.mjs.

test('a file of the page loads from an address of its own', async (t) => {
  const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
  const urls = [getImageFileUrl(file), getVideoFileUrl(file), getImageFileUrl(new Blob(['b']))];
  t.after(() => urls.forEach((url) => URL.revokeObjectURL(url)));
  urls.forEach((url) => assert.match(url, /^blob:/));
  assert.equal(new Set(urls).size, 3);
  assert.equal(await (await fetch(urls[0])).text(), 'hello');
});

test("a file the app's host keeps loads from where the host serves it", () => {
  const url = 'dirac-media://localhost/share/1';
  const kept = new HostFile('1', url, 'a.mp4', 'video/mp4', 100);
  assert.equal(getImageFileUrl(kept), url);
  assert.equal(getVideoFileUrl(kept), url);
});

test('a thumbnail fits in 400 by 300, keeps its shape and is never larger than the video', () => {
  const cases: [[number, number], [number, number]][] = [
    [
      [400, 300],
      [400, 300],
    ],
    [
      [320, 240],
      [320, 240],
    ],
    [
      [800, 200],
      [400, 100],
    ],
    [
      [200, 600],
      [100, 300],
    ],
    [
      [1920, 1080],
      [400, 225],
    ],
    [
      [1080, 1920],
      [168, 300],
    ],
    [
      [0, 0],
      [0, 0],
    ],
  ];
  cases.forEach(([size, thumbnail]) =>
    assert.deepEqual(getThumbnailDimensions(...size), thumbnail, String(size))
  );
});

test('an address that cannot be decoded is shown as it is', () => {
  assert.equal(tryDecodeURIComponent('caf%C3%A9%20au%20lait'), 'caf\u00E9 au lait');
  assert.equal(tryDecodeURIComponent('%23hall%3Aexample.org'), '#hall:example.org');
  ['100%', '%E0%A4%A', '%zz'].forEach((text) => assert.equal(tryDecodeURIComponent(text), text));
  assert.equal(tryDecodeURIComponent(''), '');
});

test('the place of a mistake in JSON is read from the message where it names one', () => {
  const place = (message: string) => syntaxErrorPosition(new SyntaxError(message));
  assert.equal(place("Expected ',' or '}' in JSON at position 12 (line 1 column 13)"), 12);
  assert.equal(place('Unexpected token in JSON at position 0 (line 1 column 1)'), 0);
  // Browsers that name no position, or count lines and columns.
  assert.equal(place('Unexpected end of JSON input'), undefined);
  assert.equal(
    place('JSON.parse: unexpected character at line 1 column 2 of the JSON data'),
    undefined
  );
  assert.equal(place(''), undefined);
});

test('a click is a place without a size', () => {
  const event = { clientX: 12, clientY: 34, pageX: 100, pageY: 200 } as MouseEvent;
  assert.deepEqual(getMouseEventCords(event), { x: 12, y: 34, width: 0, height: 0 });
});
