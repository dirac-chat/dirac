// node --test web/element-call/firefox-slots.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SCRIPT = readFileSync(new URL('./legacy-jwt.js', import.meta.url), 'utf8');

/** A description of `slots`, as `[kind, mid, direction, before it, port, after it]`. */
const sdp = (slots) =>
  [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0 1 2',
    ...slots.flatMap(([kind, mid, direction, more = [], port = 9, after = []]) => [
      `m=${kind} ${port} UDP/TLS/RTP/SAVPF 109`,
      'c=IN IP4 0.0.0.0',
      `a=mid:${mid}`,
      ...more,
      `a=${direction}`,
      ...after,
      'a=rtcp-mux',
    ]),
    '',
  ].join('\r\n');

const OFFER = sdp([
  ['audio', '0', 'recvonly'],
  ['audio', '1', 'recvonly'],
  ['video', '2', 'recvonly'],
  ['application', '3', 'sendrecv'],
  ['audio', '4', 'sendonly'],
]);
const IN_USE = ['a=msid:PA_one TR_one', 'a=ssrc:11 cname:one'];

/**
 * The frame's connection in a browser with `own` on its window, whose
 * native `setRemoteDescription` keeps what it is called with.
 */
const frame = (own = { mozInnerScreenX: 0 }, frameElement = {}) => {
  const calls = [];
  class RTCPeerConnection {
    localDescription = { type: 'offer', sdp: OFFER };

    setRemoteDescription(...given) {
      calls.push({ on: this, given });
      return 'the native answer';
    }
  }
  const native = RTCPeerConnection.prototype.setRemoteDescription;
  const window = {
    RTCPeerConnection,
    frameElement,
    stop: () => undefined,
    location: { search: '', replace: () => undefined },
    ...own,
  };
  vm.runInContext(SCRIPT, vm.createContext({ window, URLSearchParams }));
  return {
    connection: new RTCPeerConnection(),
    native,
    calls,
    prototype: RTCPeerConnection.prototype,
  };
};
const answer = (slots) => ({ type: 'answer', sdp: sdp(slots) });

test('gives Firefox a freed slot open but empty, and changes nothing else', () => {
  const { connection, calls } = frame();
  const slots = (...freed) => [
    ['audio', '0', 'sendonly', IN_USE],
    ['audio', '1', ...freed],
    ['video', '2', ...freed],
    ['application', '3', 'sendrecv'],
    ['audio', '4', 'recvonly'],
  ];
  const given = answer(slots('inactive'));
  const before = given.sdp;
  assert.equal(connection.setRemoteDescription(given), 'the native answer');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].on, connection);
  assert.deepEqual({ ...calls[0].given[0] }, answer(slots('sendonly', [], 9, ['a=msid:-'])));
  assert.equal(given.sdp, before, "the caller's description is its own");
});

test('hands on what comes with the answer', () => {
  const { connection, calls } = frame();
  const done = () => undefined;
  connection.setRemoteDescription(answer([['audio', '0', 'inactive']]), done, done);
  assert.deepEqual(calls[0].given.slice(1), [done, done]);
});

test('leaves a slot alone that this page sends on, that is refused, unknown or still used', () => {
  for (const slot of [
    ['audio', '4', 'inactive'],
    ['audio', '0', 'inactive', [], 0],
    ['audio', '9', 'inactive'],
    ['application', '3', 'inactive'],
    ['audio', '0', 'inactive', IN_USE],
    ['audio', '0', 'inactive', ['a=ssrc:11 cname:one']],
  ]) {
    const { connection, calls } = frame();
    const given = answer([slot]);
    connection.setRemoteDescription(given);
    assert.equal(calls[0].given[0], given, slot.join(' '));
  }
});

test('takes only the direction for one, not a line that begins like it', () => {
  const { connection, calls } = frame();
  const given = answer([['audio', '0', 'sendonly', ['a=inactive-since:1', 'a=msid:a=inactive x']]]);
  connection.setRemoteDescription(given);
  assert.equal(calls[0].given[0], given);
});

test("leaves the server's offers, a rollback, no description and no offer as they are", () => {
  const { connection, calls } = frame();
  const freed = sdp([['audio', '0', 'inactive']]);
  const others = [
    { type: 'offer', sdp: freed },
    { type: 'rollback' },
    { type: 'answer' },
    undefined,
  ];
  others.forEach((each) => connection.setRemoteDescription(each));
  connection.localDescription = null;
  const early = { type: 'answer', sdp: freed };
  connection.setRemoteDescription(early);
  assert.deepEqual(
    calls.map(({ given }) => given[0]),
    [...others, early]
  );
});

test('is not there in another browser, whatever it calls itself, or outside the frame', () => {
  const firefoxByName = { navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/162.0' } };
  for (const { native, prototype } of [frame({}), frame(firefoxByName), frame(undefined, null)]) {
    assert.equal(prototype.setRemoteDescription, native);
  }
  const { native, prototype } = frame();
  assert.notEqual(prototype.setRemoteDescription, native);
});
