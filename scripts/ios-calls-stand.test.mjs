import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { errorsIn, keyGiven, where, widgetSays } from '../web/tests/support/browserLog.mjs';
import { layoutFaults } from '../web/tests/support/callLayout.mjs';
import { keyWay, openedAfter } from '../web/tests/support/keyLog.mjs';
import { offTimes, offsIn, tooLate, wordsIn } from '../web/tests/support/offLog.mjs';
import { testSignals } from '../web/tests/own-call/signals.mjs';
import { closings } from '../web/tests/support/mediaLog.mjs';
import { roomToken } from '../web/tests/support/mediaToken.mjs';
import { homeserverLine, mediaLine, newLines, words } from '../web/tests/support/serverLog.mjs';
import { busiest, callService, orders } from './ios-calls-stand.mjs';
import { crashIn } from './ios-crashes.mjs';

const listen = async (t, server) => {
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};
const read = (part) => JSON.parse(Buffer.from(part, 'base64url'));

test('a token is signed with the secret, for one device and one room', () => {
  const [head, body, sign] = roomToken({
    key: 'k', secret: 's', identity: '@ada:calls.test:ONE', room: '!hall:calls.test', now: 1000,
  }).split('.');
  assert.deepEqual(read(head), { alg: 'HS256', typ: 'JWT' });
  assert.equal(sign, createHmac('sha256', 's').update(`${head}.${body}`).digest('base64url'));
  const said = read(body);
  assert.equal(said.sub, '@ada:calls.test:ONE');
  assert.equal(said.video.room, '!hall:calls.test');
  assert.ok(said.nbf < 1000 && said.exp > 1000);
});

test('the call service gives a token to whom the homeserver knows, and to nobody else', async (t) => {
  const homeserver = await listen(t, http.createServer((request, response) => {
    const known = new URL(request.url, 'http://x').searchParams.get('access_token') === 'good';
    response.writeHead(known ? 200 : 401);
    response.end(JSON.stringify(known ? { sub: '@ada:calls.test' } : {}));
  }));
  const service = await listen(
    t,
    callService({ homeserver, livekit: 'ws://127.0.0.1:1', key: 'k', secret: 's' })
  );
  const ask = (token, path = '/sfu/get') => fetch(`${service}${path}`, {
    method: 'POST',
    body: JSON.stringify({ room: '!hall:calls.test', openid_token: { access_token: token }, device_id: 'ONE' }),
  });
  const given = await ask('good');
  assert.equal(given.status, 200);
  const { url, jwt } = await given.json();
  assert.equal(url, 'ws://127.0.0.1:1');
  assert.equal(read(jwt.split('.')[1]).sub, '@ada:calls.test:ONE');
  assert.equal((await ask('bad')).status, 403);
  assert.equal((await ask('good', '/get_token')).status, 404);
});

test('the media server says in its log whom it let go, when and why', () => {
  const line = (what, data) => `2030-01-02T03:04:05.678Z\tINFO\tlivekit\trtc/participant.go:1\t${what}\t${data}`;
  const lost = { participant: '@ada:calls.test:ONE', reason: 'PEER_CONNECTION_DISCONNECTED', clientInfo: { sdk: 'JS' } };
  assert.deepEqual(
    closings([
      'starting LiveKit server',
      line('participant active', JSON.stringify(lost)),
      line('participant closing', JSON.stringify(lost)),
      line('participant closing', '{"participant": "@ad'),
    ].join('\n')),
    [{ at: Date.UTC(2030, 0, 2, 3, 4, 5, 678), identity: '@ada:calls.test:ONE', reason: 'PEER_CONNECTION_DISCONNECTED' }]
  );
});

test("a browser's log has known words alone, whatever the page says", () => {
  const secrets = [
    '@ada:calls.test', '_@ada:calls.test_ABCDEFGHIJ_m.call', '1BCDEFGHIJ', '#hall:calls.test',
    '!hallway123:calls.test', '2001:db8::7', '192.0.2.7', 'AAECAwQFBgcICQoLDA0ODw', 'ab/cd/ef+gh==',
    'eyJhbGciOiJIUzI1NiJ9.e30.x', 'ada', 'calls.test',
  ];
  for (const one of secrets) {
    const part = encodeURIComponent(one);
    assert.equal(
      where(`http://127.0.0.1:24008/_matrix/client/v3/rooms/${part}/state/${part}?access_token=${part}#${part}`),
      ':24008/_matrix/client/v3/rooms/./state/.'
    );
    assert.equal(where(`https://${part}.example/${part}`).includes(one), false);
    assert.equal(errorsIn(`M_FORBIDDEN TypeError: ${one} may not`), 'M_FORBIDDEN TypeError');
    assert.equal(errorsIn(one), 'no known kind');
    assert.equal(widgetSays(`[widget-says] toWidget ${one} answered`), 'toWidget something else answered');
    assert.equal(widgetSays(`[widget-says] toWidget send_event ${one}`), 'toWidget send_event');
    assert.equal(widgetSays(`[widget-says] ${one} send_event answered`), undefined);
    assert.equal(widgetSays(one), undefined);
  }
  assert.equal(
    where('http://[2001:db8::7]:8448/_matrix/client/versions'), '…/_matrix/client/versions'
  );
  assert.equal(where('about:blank'), '…/.');
  assert.equal(where('no address'), '…');
  assert.equal(
    widgetSays('[widget-says] toWidget notify_capabilities answered'), 'toWidget notify_capabilities answered'
  );
});

test("the servers' logs name no person, room, device, address, key or token", () => {
  const secrets = [
    '@ada:calls.test', '@ada:calls.test:ABCDEFGHIJ', 'ABCDEFGHIJ', '!hall:calls.test', '#hall:calls.test',
    '[2001:db8::7]:7882', '192.0.2.7:7882', '192.0.2.7', 'AAECAwQFBgcICQoLDA0ODw', 'ab/cd/ef+gh==', 'PA_bCdEfGhIjKlM',
    'eyJhbGciOiJIUzI1NiJ9.e30.x', 'calls.test', 'syt_YWRh_abcdefghij_1abcde', 'aBcDeFgHiJkLmNoP', 'ada-7f3e',
  ];
  const names = ['ada'];
  for (const one of secrets) {
    const fields = ['reason', 'transport', 'state', 'source', 'kind', 'participant', 'error', 'room', 'pID', 'url'];
    const data = JSON.stringify(Object.fromEntries(fields.map((name) => [name, one])));
    const media = mediaLine(
      `2030-01-02T03:04:05.678Z\tINFO\tlivekit.${one}\trtc/${one}/participant.go:12\tgone ${one} away\t${data}`, names
    );
    assert.equal(media.includes(one), false, media);
    assert.match(media, /^2030-01-02T03:04:05\.678Z INFO participant\.go:12 gone \. away (?:account 1|a stranger), error: \.$/);
    const part = encodeURIComponent(one);
    const asked = homeserverLine(
      `2030-01-02 03:04:05,678 - synapse.access.http.24008 - 514 - INFO - GET-7 - 127.0.0.1 - 24008 - {${one}} ` +
        'Processed request: 1.250sec/0.001sec (0.002sec, 0.000sec) (0.001sec/0.002sec/1) 12B 200! ' +
        `"GET /_matrix/client/v3/rooms/${part}?access_token=${part} HTTP/1.1" "${one}" [0 dbevts]`, names
    );
    assert.equal(asked.includes(one), false, asked);
    assert.match(asked, / GET \/_matrix\/client\/v3\/rooms\/\. 200 after 1\.250 s the other side had gone$/);
    assert.equal(
      homeserverLine(`2030-01-02 03:04:05,678 - synapse.http - 514 - WARNING - ${one} - Nothing from ${one}`, names),
      '2030-01-02T03:04:05.678Z WARNING synapse.http Nothing from .'
    );
    assert.equal(homeserverLine(one, names), undefined);
    assert.equal(mediaLine(one, names), undefined);
    assert.equal(words(one), '.');
  }
  const lost = { participant: '@ada:calls.test:ONE', reason: 'PEER_CONNECTION_DISCONNECTED', isExpectedToResume: false };
  assert.equal(
    mediaLine(
      `2030-01-02T03:04:05.678Z\tINFO\tlivekit\trtc/participant.go:1\tparticipant closing\t${JSON.stringify(lost)}`, names
    ),
    '2030-01-02T03:04:05.678Z INFO participant.go:1 participant closing ' +
      'account 1, reason PEER_CONNECTION_DISCONNECTED, isExpectedToResume false'
  );
  assert.equal(homeserverLine('ValueError: @ada:calls.test', names), '  ValueError');
});

test('a log that is still written is read on by whole lines, also where it begins anew', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'stand-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const file = join(folder, 'one.log');
  const read = newLines(file);
  assert.deepEqual(read(), []);
  writeFileSync(file, 'one\ntw');
  assert.deepEqual(read(), ['one']);
  assert.deepEqual(read(), []);
  appendFileSync(file, 'o\nthree\n');
  assert.deepEqual(read(), ['two', 'three']);
  writeFileSync(file, 'four\n');
  assert.deepEqual(read(), ['four']);
});

test('the next order can be there as soon as the last one is done, and freezes nothing', () => {
  const did = [];
  let file;
  // The test writes its next word the moment the last one is gone.
  const next = ['second'];
  const follow = orders({
    read: () => file,
    done: () => { file = next.shift(); },
    acts: { first: () => did.push('first'), second: () => did.push('second') },
    freeze: (still) => did.push(still ? 'still' : 'on'),
  });
  follow();
  file = 'first';
  follow();
  assert.deepEqual(did, ['first']);
  follow();
  follow();
  assert.deepEqual(did, ['first', 'second']);
  file = '';
  follow();
  follow();
  // While the server stands still nothing else is done.
  file = 'first';
  follow();
  file = undefined;
  follow();
  assert.deepEqual(did, ['first', 'second', 'still', 'on']);
});

test('of a key only its number is told, and whose it is', () => {
  assert.equal(keyGiven('[key-given] own 3 now'), 'own key 3, in use');
  assert.equal(keyGiven('[key-given] other 255 later'), "another's key 255");
  assert.equal(keyGiven('[key-given] own secret now'), undefined);
  assert.equal(keyGiven('[key-given] @ada:calls.test 3 now'), undefined);
  assert.equal(keyGiven('something [key-given] own 3 now'), undefined);
});

test('of the key in use both logs say when it was sent and when it came', () => {
  const at = (time) => Date.parse(`2030-01-02T${time}Z`);
  const said = (time, what) => `2030-01-02T${time}456Z  INFO dirac_host_tauri::own_call_ios: own call: ${what}`;
  const app = [
    said('10:00:00.100', 'another own key, number 2'), // of the call before
    said('10:00:10.100', 'another own key, number 0'),
    said('10:00:11.100', 'key 0 sent to 1'),
    said('10:01:00.100', 'key 1 sent to 0'),
    said('10:01:05.100', 'another own key, number 1'),
    said('10:02:00.100', 'key 2 sent to 1'),
    said('10:02:05.100', 'another own key, number 2'),
  ].join('\n');
  const browser = [
    "10:00:01.000 another's key 2, in use",
    "10:00:12.000 another's key 0, in use",
    "10:00:13.000 another's key 0",
    '10:02:10.000 own key 2, in use',
    "10:02:30.000 another's key 2, in use",
  ].join('\n');
  const way = (until, changes = {}) =>
    keyWay({ app, browser, from: at('10:00:05.000'), until: at(until), now: at('10:03:00.000'), ...changes });
  const told = at('10:02:30.000');
  assert.deepEqual(way('10:00:30.000'), { used: 0, sent: at('10:00:11.100'), came: at('10:00:12.000'), told });
  // Made for nobody, as the other's membership had run out.
  assert.deepEqual(way('10:01:30.000'), { used: 1, sent: Infinity, came: Infinity, told });
  assert.deepEqual(way('10:02:50.000'), { used: 2, sent: at('10:02:00.100'), came: at('10:02:30.000'), told });
  const none = way('10:02:50.000', { browser: '' });
  assert.deepEqual([none.came, none.told], [Infinity, -Infinity]);
  assert.equal(way('10:02:50.000', { browser: `${browser}\n10:02:59.000 the log is full` }).told, -Infinity);
  assert.deepEqual(way('10:00:06.000'), { used: undefined, sent: Infinity, came: Infinity, told });
  // The browser's log goes over midnight.
  const late = keyWay({
    app: '2030-01-02T23:59:58.000000Z  INFO x: own call: another own key, number 0',
    browser: "23:59:59.000 another's key 0, in use",
    from: at('23:59:00.000'), until: at('23:59:59.900'), now: at('23:59:59.900') + 5_000,
  });
  assert.equal(late.came, at('23:59:59.000'));

  assert.equal(openedAfter({ opened: 50, start: 10, came: 30 }), 20);
  assert.equal(openedAfter({ opened: 50, start: 10, came: 5 }), 40);
  assert.equal(openedAfter({ opened: 50, start: 10, came: Infinity }), Infinity);
  assert.equal(openedAfter({ opened: Infinity, start: 10, came: 30 }), Infinity);
});

test('a call\'s screen is judged by what can be seen and pressed', () => {
  const button = (name, x, y, width = 44, height = 44, free = true) => ({ name, box: { x, y, width, height }, free });
  const screen = (changes = {}) => ({
    window: { width: 390, height: 844 },
    kept: { top: 47, right: 0, bottom: 34, left: 0 },
    wide: 390,
    stage: { x: 8, y: 100, width: 374, height: 600 },
    tiles: [{ x: 8, y: 100, width: 374, height: 600 }],
    menu: null,
    buttons: ['a', 'b', 'c', 'd', 'End'].map((name, i) => button(name, 20 + i * 60, 740)),
    ...changes,
  });
  const last = (one) => ({ buttons: [...screen().buttons.slice(0, 4), one] });
  assert.deepEqual(layoutFaults(screen()), []);
  assert.deepEqual(layoutFaults(null), ['there is no call on the screen']);
  assert.deepEqual(layoutFaults(screen(last(button('End', 260, 780)))), ['End: under an edge of the system']);
  assert.deepEqual(layoutFaults(screen(last(button('End', 260, 740, 30)))), ['End: too small']);
  assert.deepEqual(layoutFaults(screen(last(button('End', 260, 740, 44, 44, false)))), ['End: covered']);
  assert.deepEqual(layoutFaults(screen(last(button('End', 260, 670)))), ['End: over the people']);
  assert.deepEqual(layoutFaults(screen(last(button('End', 230, 740)))), ['d: over End']);
  assert.deepEqual(layoutFaults(screen({ stage: { x: 8, y: 20, width: 374, height: 600 } })), ['the people lie under an edge of the system']);
  assert.deepEqual(layoutFaults(screen({ wide: 420 })), ['the page goes on sideways']);
  assert.deepEqual(layoutFaults(screen({ menu: { x: 200, y: 300, width: 240, height: 200 } })), ['the menu goes over an edge']);
});

test('what keeps the machine busy is told by the programs and their share', () => {
  const text = [' 12.4 node', '101.0 livekit-server', '  0.5 com.apple.Web', ' 60.2 com.apple.Web', '  0.0 a/b', ''];
  assert.equal(
    busiest(text.join('\n')),
    'livekit-server 101% (1), com.apple.Web 61% (2), node 12% (1), a.b 0% (1)'
  );
  assert.equal(busiest(''), '');
});

test('each time a device is turned off is told with its press, and the late ones', () => {
  const log = [
    '10:00:01Z own call: microphone off: the last sound went on -3 ms after the word, at 1000090',
    '10:00:05Z own call: camera off: the last picture went on 40 ms after the word, at 1005050',
    '10:00:06Z own call: microphone off: no sound went through the gate',
    '10:00:09Z own call: microphone off: the last sound went on 2534 ms after the word, at 1012540',
    '10:00:12Z own call: microphone off: the last sound went on 0 ms after the word, at 1020000',
  ].join('\n');
  const offs = offsIn(log);
  assert.equal(offs.length, 5);
  const presses = [
    { device: 'microphone', at: 1000000 },
    { device: 'camera', at: 1005000 },
    { device: 'microphone', at: 1009990 },
    { device: 'camera', at: 1030000 },
  ];
  const times = offTimes(offs, presses);
  assert.deepEqual(times, [
    { device: 'microphone', afterWord: -3, afterPress: 90 },
    { device: 'camera', afterWord: 40, afterPress: 50 },
    { device: 'microphone', none: true }, // an alarm, and shown as one
    { device: 'microphone', afterWord: 2534, afterPress: 2550 },
    { device: 'microphone', afterWord: 0 }, // outside the page
    { device: 'camera' }, // off already
  ]);
  assert.equal(presses.length, 4);
  assert.deepEqual(tooLate(times, 200), [times[3]]);
  assert.deepEqual(tooLate([{ device: 'camera', afterWord: 3, afterPress: 200 }], 200).length, 1);
});

test('the way of a press to the app is told by its parts', () => {
  const log = [
    "INFO x: own call: the word of 1000320: in the second before it the main thread took 270 ms to a turn, over 15 ms before, 4 of them at work, and another one 260 ms",
    'INFO x: own call: microphone off: the last sound went on -2 ms after the word, at 1000319',
    "INFO x: own call: the word of 1009010: in the second before it the main thread took 52 ms to a turn, over 0 ms before, 0 of them at work, and another one 51 ms",
    'INFO x: own call: camera off: the last picture went on 0 ms after the word, at 1009010',
  ].join('\n');
  const presses = [{ device: 'microphone', at: 1000000 }, { device: 'camera', at: 1009000 }];
  // The first of them is another word, from before the press.
  const times = offTimes(offsIn(log), presses, [999990, 1000030, 1009004], wordsIn(log));
  assert.deepEqual(times, [
    {
      device: 'microphone', afterWord: -2, afterPress: 319, inPage: 30, onItsWay: 291,
      mainThread: { longest: 270, ended: 15, atWork: 4, another: 260 },
    },
    {
      device: 'camera', afterWord: 0, afterPress: 10, inPage: 4, onItsWay: 6,
      mainThread: { longest: 52, ended: 0, atWork: 0, another: 51 },
    },
  ]);
});

test('a sound that stands still in the browser is not heard again', (t) => {
  let sample = 0;
  let stands = false;
  const ticks = [];
  const ear = {
    fftSize: 2048,
    getFloatTimeDomainData(block) {
      if (!stands) sample += 1921;
      block.forEach((_, i) => { block[i] = 0.1 * Math.sin((2 * Math.PI * 700 * (sample + i)) / 48000); });
    },
  };
  class RTCPeerConnection extends EventTarget {}
  const page = { RTCPeerConnection };
  const fakes = {
    window: page,
    AudioContext: class {
      sampleRate = 48000;
      resume = async () => {};
      createAnalyser = () => ear;
      createMediaStreamSource = () => ({ connect() {} });
    },
    Audio: class { play = async () => {}; },
    MediaStream: class {},
    setInterval: (act) => ticks.push(act),
  };
  Object.entries(fakes).forEach(([name, value]) => {
    const had = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (had ? Object.defineProperty(globalThis, name, had) : delete globalThis[name]));
  });
  testSignals({ own: 'first', signals: { phone: { tone: 700, color: 'blue' } } });
  const track = { kind: 'audio', readyState: 'live' };
  new page.RTCPeerConnection().dispatchEvent(Object.assign(new Event('track'), { track }));
  const heard = () => page.__decoded['tone:700']?.length ?? 0;
  const listen = () => { for (let i = 0; i < 5; i += 1) ticks.forEach((act) => act()); };
  listen();
  assert.equal(heard(), 5);
  stands = true;
  listen();
  assert.equal(heard(), 5);
  stands = false;
  listen();
  assert.equal(heard(), 10);
});

test('a crash of the app is told by its kind and its place', () => {
  const report = {
    procName: 'Dirac Dev',
    exception: { type: 'EXC_CRASH', signal: 'SIGABRT' },
    termination: { indicator: 'Abort trap: 6' },
    asi: { 'libsystem_c.dylib': ['abort() called'] },
    faultingThread: 1,
    threads: [{}, { name: 'render_thread', frames: [{ imageIndex: 0, symbol: 'abort' }, { imageIndex: 1, imageOffset: 12 }] }],
    usedImages: [{ name: 'libsystem_c.dylib' }, { name: 'LiveKitWebRTC' }],
  };
  assert.equal(
    crashIn(`{"app_name":"Dirac Dev"}\n${JSON.stringify(report, null, 2)}`),
    [
      'Dirac Dev: EXC_CRASH, SIGABRT, Abort trap: 6',
      '  said: abort() called',
      '  on render_thread:',
      '    libsystem_c.dylib abort',
      '    LiveKitWebRTC +12',
    ].join('\n')
  );
  assert.match(crashIn('{}\n{"procName":"Dirac Dev"}'), /^Dirac Dev: /);
});
