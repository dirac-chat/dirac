import { TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { formatErrorDetails, pageOf, withoutNames } from './errorReport';

const EVENT = '$Rqnc-F-dvnEYJTyHq_iKxU2bZ1CI92-kuZq3a5lr5Zg';

/** Gives the test a global for its time. */
const setGlobal = (t: TestContext, name: string, value: unknown) => {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, name, before);
    else Reflect.deleteProperty(globalThis, name);
  });
};

test('a page is told by its route', () => {
  assert.equal(pageOf('/inbox/notifications/'), '/inbox/notifications/');
  assert.equal(pageOf('#/home/!garden:example.org/'), '/home/…/');
  assert.equal(pageOf(`/%23allotment%3Aexample.org/%21garden/${EVENT}/`), '/…/…/…/');
  assert.equal(pageOf('/%23allotment%3Aexample.org/search/?term=apples'), '/…/search/');
  assert.equal(pageOf('/explore/example.org/'), '/explore/…/');
  assert.equal(pageOf('/login/example.org?loginToken=abc'), '/login/…');
  assert.equal(pageOf(''), '');
});

test('a text keeps what went wrong and where in the app', () => {
  [
    ['No member @ada:example.org in !garden:example.org', 'No member <id> in <id>'],
    [`Event ${EVENT} is gone`, 'Event <id> is gone'],
    ['#allotment:example.org', '<id>'],
    ['could not load mxc://example.org/abc', 'could not load <media>'],
    [
      'GET https://hs.example.org/_matrix/client/v3/rooms/%21garden%3Aexample.org/members: 500',
      'GET <homeserver address> 500',
    ],
    ['at /home/%21garden%3Aexample.org/x', 'at /home/<id>/x'],
    ["Cannot read properties of undefined (reading 'map')"],
    ['    at RoomView (https://app.example/assets/index-Ab12.js:10:200)'],
    ['RoomView@https://app.example/assets/index-Ab12.js:10:200'],
    ['RoomView@tauri://localhost/assets/index-Ab12.js:10:200'],
    [
      'at Room (http://localhost:8080/src/Room.tsx?t=17:10:2)',
      'at Room (http://localhost:8080/src/Room.tsx:10:2)',
    ],
    ['at x (/src/node_modules/@scope/pkg/index.js:1:2)'],
  ].forEach(([text, kept = text]) => assert.equal(withoutNames(text), kept));
});

test('error details name no room, person or message', (t) => {
  setGlobal(t, '__APP_VERSION__', '1.2.3');
  setGlobal(t, 'window', {
    location: {
      pathname: '/',
      hash: `#/home/!garden%3Aexample.org/${encodeURIComponent(EVENT)}/?thread=%24leaf`,
    },
  });
  const error = new Error('No member @ada:example.org');
  const details = formatErrorDetails('Room', error);
  assert.match(details, /^Location: \/#\/home\/…\/…\/$/m);
  assert.match(details, /^Error: No member <id>$/m);
  assert.match(details, /errorReport\.test/, 'the stack stays');
  assert.doesNotMatch(details, /example\.org|garden|leaf|Rqnc/);
});
