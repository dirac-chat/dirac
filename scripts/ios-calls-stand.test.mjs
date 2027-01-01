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
import { wrongOfConnecting } from '../web/tests/support/stillConnecting.mjs';
import { judgeStart, startInWords } from '../web/tests/support/firstMute.mjs';
import { looksIn, offTimes, offsIn, tooLate, wordsIn } from '../web/tests/support/offLog.mjs';
import { testSignals } from '../web/tests/own-call/signals.mjs';
import { closings } from '../web/tests/support/mediaLog.mjs';
import { leastLate, playedLate, playsInTime } from '../web/tests/support/playedLate.mjs';
import { roomToken } from '../web/tests/support/mediaToken.mjs';
import { hasVoice, lastSound, packetsIn, soundPackets } from '../web/tests/support/soundPackets.mjs';
import { unaskedFor } from '../web/tests/support/unaskedFor.mjs';
import { processesBelow } from '../web/tests/support/stillProcesses.mjs';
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

test('how late a browser plays a sound is told from its receiver', () => {
  const START = 2 ** 32 - 48_000;
  // Made on time, each piece is played `late` ms later; the clock in the sound comes round after a second.
  const sample = (at, late, waited, count) => ({
    at, source: 7, played: at, rtp: (START + (at - late) * 48) % 2 ** 32, count, delay: waited,
  });
  const told = playedLate([
    sample(1000, 50, 0, 0), sample(2000, 50, 2400, 48_000), sample(3000, 1550, 69_600, 96_000),
  ]);
  assert.deepEqual(told.map(({ late }) => late), [0, 0, 1500]);
  assert.deepEqual(told.map(({ waited }) => waited), [undefined, 50, 1400]);
  const now = [2700, 2800, 2900].map((at) => ({ at, late: 0, waited: 50 }));
  assert.equal(playsInTime(now, 3000), true);
  assert.equal(playsInTime([...now, told[2]], 3000), false);
  assert.equal(playsInTime(now.slice(1), 3000), false, 'too few');
  assert.equal(playsInTime(now, 3900), false, 'it stands still');
  assert.equal(leastLate(told, 2500), 0);
  assert.equal(leastLate(told, 3000), 1500);
  assert.equal(leastLate([], 1), undefined);
  // Nothing played since, or a browser that tells only what waited.
  assert.equal(playedLate([sample(1000, 50, 0, 0), { ...sample(1000, 50, 0, 0), at: 1200 }])[1].late, undefined);
  const buffer = playedLate([{ at: 1, source: 7, delay: 0, count: 0 }, { at: 200, source: 7, delay: 4800, count: 9600 }]);
  assert.deepEqual(buffer[1], { at: 200, late: undefined, waited: 500 });
  assert.equal(playsInTime([0, 1, 2].map(() => buffer[1]), 300), false);
  // Another connection has its own clock.
  const two = playedLate([sample(1000, 50, 0, 0), { ...sample(2000, 900, 0, 0), source: 8 }]);
  assert.deepEqual(two.map(({ late }) => late), [0, 0]);
});

test('the packets of a sound are read as they pass the media server', () => {
  const PORT = 5000;
  const packet = (ms, { to = PORT, number = 1, rtp = 960, bytes = 40, extended = false }) => {
    const sound = Buffer.alloc(12 + (extended ? 8 : 0) + bytes);
    sound[0] = extended ? 0x90 : 0x80; sound[1] = 111;
    sound.writeUInt16BE(number, 2); sound.writeUInt32BE(rtp, 4); sound.writeUInt32BE(77, 8);
    if (extended) sound.writeUInt16BE(1, 14);
    const udp = Buffer.alloc(8);
    udp.writeUInt16BE(to, 2); udp.writeUInt16BE(8 + sound.length, 4);
    const ip = Buffer.alloc(20); ip[0] = 0x45;
    // Cut off after what is needed, as tcpdump does.
    const all = Buffer.concat([Buffer.alloc(4), ip, udp, sound]);
    const kept = all.subarray(0, 56);
    const head = Buffer.alloc(16);
    head.writeUInt32LE(Math.floor(ms / 1000), 0); head.writeUInt32LE((ms % 1000) * 1000, 4);
    head.writeUInt32LE(kept.length, 8); head.writeUInt32LE(all.length, 12);
    return Buffer.concat([head, kept]);
  };
  const head = Buffer.alloc(24);
  head.writeUInt32LE(0xa1b2c3d4, 0);
  const dump = Buffer.concat([
    head,
    packet(10_000, {}), packet(10_020, { number: 2, extended: true }), packet(10_021, { to: 9, number: 7 }),
  ]);
  const lines = [];
  const take = soundPackets(PORT, (line) => lines.push(line));
  // In pieces of any length.
  for (let at = 0; at < dump.length; at += 7) take(dump.subarray(at, at + 7));
  assert.deepEqual(lines, ['10000.0 in 77 1 960 40', '10020.0 in 77 2 960 40', '10021.0 out 77 7 960 40']);
  assert.deepEqual(packetsIn(`${lines[0]}\nhalf a`), [
    { at: 10_000, way: 'in', source: 77, number: 1, rtp: 960, bytes: 40 },
  ]);
});

test('the last of a voice that came to the media server is told by the size of its packets', () => {
  const press = 100_000;
  // A tone of 100 ms and a pause of 100 ms, as the app's encoder has them, a packet every 20 ms, 5 ms
  // on its way; then silence of no voice, and as it goes on, less and less of it.
  const BEAT = [211, 243, 210, 204, 205, 241, 235, 189, 178, 162];
  const sent = ({ from = press - 5_000, to, off = Infinity, late = () => 5 }) => {
    const all = [];
    for (let made = from, i = 0; made < to; made += 20, i += 1) {
      const silence = made < off + 200 ? 157 : 42;
      all.push({
        at: made + late(made), number: (65_500 + i) % 2 ** 16, rtp: (2 ** 32 - 4_800 + i * 960) % 2 ** 32,
        bytes: made < off ? BEAT[i % 10] : silence,
      });
    }
    return all;
  };
  const good = sent({ to: press + 3_000, off: press + 40 });
  const told = lastSound(good, press, press + 6_000);
  assert.deepEqual(
    [told.voice, told.made, told.any, told.least, told.silence, told.missing, told.proof],
    [25, 25, 2_985, 162, 157, 0, true]
  );
  assert.match(told.sizes, / 5:211 25:243 45:157 /);
  // Let through for longer, and sent late.
  const long = lastSound(sent({ to: press + 3_000, off: press + 700 }), press);
  assert.deepEqual([long.voice, long.made, long.proof], [685, 685, true]);
  const held = (made) => (made > press - 100 ? 905 : 5);
  const late = lastSound(sent({ to: press + 3_000, off: press + 40, late: held }), press);
  assert.deepEqual([late.voice, late.made, late.proof], [925, 25, true]);
  // One that nobody saw can have had a voice in it.
  const lost = lastSound(good.filter(({ at }) => at !== press + 45), press);
  assert.deepEqual([lost.missing, lost.proof], [1, false]);
  // One that was sent again, and two that came in the wrong order: nothing is missing.
  const loud = good.find(({ bytes, at }) => bytes === 243 && at > press - 200);
  const again = lastSound([...good, { ...loud, at: press + 401 }].sort((a, b) => a.at - b.at), press);
  assert.deepEqual([again.voice, again.missing, again.twice, again.proof], [25, 0, 1, true]);
  const middle = good.findIndex(({ at }) => at > press - 100);
  const turned = lastSound(good.toSpliced(middle, 2, good[middle + 1], good[middle]), press);
  assert.deepEqual([turned.voice, turned.missing, turned.twice, turned.proof], [25, 0, 0, true]);
  // On again: that voice is no longer of this press, but what was lost in between is.
  const on = [...good, ...sent({ from: press + 7_000, to: press + 8_000 }).map((one, i) => ({
    ...one, number: (good.at(-1).number + 1 + i) % 2 ** 16,
  }))];
  const off = lastSound(on, press, press + 6_000);
  assert.deepEqual([off.voice, off.proof], [25, true]);
  assert.equal(lastSound(on.filter((one) => one !== good.at(-1)), press, press + 6_000).proof, false);
  // No voice before, silence as large as its pauses, nothing at all after it, or nothing at all.
  assert.equal(hasVoice(good.map((one) => ({ ...one, bytes: 157 }))), false);
  assert.equal(lastSound(good.map((one) => ({ ...one, bytes: Math.max(one.bytes, 162) })), press).proof, false);
  assert.equal(lastSound(good.filter(({ at }) => at < press + 40), press).proof, false);
  assert.equal(lastSound([], press).proof, false);
});

test('of the processes only a test\'s own browsers stand still, with all that is theirs', () => {
  const listed = `    1     0 /sbin/launchd
  700     1 node
  710   700 /Users/one/Library/Caches/chromium_headless_shell-1/chrome headless shell
  711   710 /Users/one/Library/Caches/chromium_headless_shell-1/chrome headless shell
  720   700 xcrun
  800     1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
`;
  assert.deepEqual(processesBelow(listed, 700, /chrom/i), [710, 711]);
  assert.deepEqual(processesBelow(listed, 720, /chrom/i), []);
});

test('how long a picture is not asked for begins anew whenever there is none to ask for', () => {
  const log = (...said) => said.map(([at, line]) => ({ at, line: `own call: ${line}` }));
  const there = 'the page is told of a camera: on, a picture is there';
  const muted = 'the page is told of a camera: off, muted';
  const asked = 'media 1 a picture of somebody is asked for';
  const letGo = 'media 1 a picture of somebody is not wanted';
  assert.equal(unaskedFor(log([100, there], [140, asked]), 50, 9_000), 40);
  // Theirs went and came again: both times it was asked for soon.
  const twice = log([100, there], [140, asked], [900, muted], [905, letGo], [7_000, there], [7_020, asked]);
  assert.equal(unaskedFor(twice, 50, 9_000), 40);
  // Let go while it is there, and never asked for again.
  assert.equal(unaskedFor(log([100, there], [140, asked], [900, letGo]), 50, 9_000), 8_100);
  // Out of the call again there is nothing to ask for.
  const out = [[900, 'media 1 names that count in the call: 0'], [905, letGo]];
  assert.equal(unaskedFor(log([100, there], [140, asked], ...out), 50, 9_000), 40);
  // It was there and asked for before, and stayed so.
  assert.equal(unaskedFor(log([10, there], [20, asked]), 50, 9_000), 0);
  // Without the line nobody can ask.
  const away = log(
    [100, there], [110, 'media 1 cannot be told anything'],
    [8_000, 'media 1 can be told things'], [8_030, asked]
  );
  assert.equal(unaskedFor(away, 50, 9_000), 30);
  assert.equal(unaskedFor(log([100, muted]), 50, 9_000), undefined);
});

test('how late the app looked at a press is told from the line it writes a second later', () => {
  const line = (time, after, at) =>
    `2027-01-01T10:00:${time}0000Z  INFO x: own call: microphone off: the last sound went on ${after} ms after the word, at ${at}`;
  const word = Date.parse('2027-01-01T10:00:02.000Z');
  assert.deepEqual(looksIn([line('03.01', -5, word - 5), line('05.30', 8, word + 8)].join('\n')), [
    { device: 'microphone', at: word - 5, late: 10 },
    { device: 'microphone', at: word + 8, late: 2300 },
  ]);
});

test('a first mute is right only where all is known of it and nothing was late', () => {
  const T = Date.parse('2027-01-01T10:00:00.000Z');
  const time = (at) => new Date(at).toISOString();
  /** The app's line of a word at `word`, which it writes `late` ms later than it should. */
  const off = (word, { after = -5, late = 10 } = {}) =>
    `${time(word + 1000 + late)}  INFO x: own call: microphone off: the last sound went on ${after} ms after the word, at ${word + after}`;
  const none = `${time(T + 1010)}  INFO x: own call: microphone off: no sound went through the gate`;
  const word = (at, longest) =>
    `${time(at)}  INFO x: own call: the word of ${at}: in the second before it the main thread took ${longest} ms to a turn, over 80 ms before, 0 of them at work, and another one 50 ms`;
  const [one, two] = [T + 4, T + 1_104];
  const presses = [{ at: T, shown: T + 60 }, { at: T + 1_100, on: T + 1_090, shown: T + 1_150 }];
  const judge = (lines, more = {}) =>
    judgeStart({ log: lines.join('\n'), presses, still: false, limit: 200, shownBy: 1_000, ...more });

  const right = judge([off(one), off(two)]);
  assert.deepEqual([right.over, right.missing, right.last], [[], [], -1]);
  assert.match(startInWords(right.rows), /^press to last voice -1 ms, shown after 60 ms, the app 10 ms late; again -1 ms/);
  // What went on last went on before the unmute.
  assert.match(startInWords(judge([off(one), off(two, { after: -1_109 })]).rows), /again nothing had gone out in between/);

  const over = (lines, more) => judge(lines, more).over.join('; ');
  assert.match(over([none, off(two)]), /NO SOUND WENT THROUGH THE GATE/);
  assert.match(over([off(one, { after: 230 }), off(two)]), /the first mute: SOUND FOR 234 ms/);
  assert.match(over([off(one), off(two, { late: 1_800 })]), /1800 ms LATE at the second/);
  assert.match(over([off(one), off(two)], { still: true }), /STILL HEARD/);
  assert.match(over([word(one, 3_000), off(one), word(two, 50), off(two)]), /^$/);
  assert.match(over([word(one, 50), word(two, 3_000), off(two)]), /STOOD STILL FOR 3000 ms/);
  assert.match(over([off(one), off(two)], { presses: [{ at: T, shown: T + 3_000 }, presses[1]] }), /first mute NOT SHOWN/);
  assert.match(over([off(one, { after: 90 }), off(two)]), /SHOWN AS MUTED BEFORE THE LAST SOUND/);

  // What nothing tells of is never right.
  const missing = (lines, more) => judge(lines, more).missing.join('; ');
  assert.match(missing([off(two)]), /no line for the first mute/);
  assert.match(missing([off(one)]), /no line for the second/);
  assert.match(missing([]), /first mute.*second/);
  assert.match(missing([off(one), off(two)], { still: undefined }), /still heard/);
  assert.match(missing([off(one)], { presses: [presses[0]] }), /the second was not pressed/);
  assert.match(missing([], { presses: [] }), /the first mute was not pressed/);
});

test('a call says that it is still connecting five seconds after the press or the connection, and no longer than that', () => {
  const STILL = 'Still connecting to the call…';
  const wrong = (said, connected = 600, way = 9_000, slow = 1) =>
    wrongOfConnecting({ said, connected, way, slow }).join('; ');
  assert.equal(wrong([[5_700, STILL], [9_050, '']]), '');
  // The connection itself takes long: then it counts from the press.
  assert.equal(wrong([[5_200, STILL], [20_100, '']], 12_000, 20_000), '');
  assert.match(wrong([[17_100, STILL], [20_100, '']], 12_000, 20_000), /late/);
  assert.equal(wrong([], 600, 1_000), '');
  assert.match(wrong([]), /said nothing/);
  assert.match(wrong([[1_000, STILL], [9_050, '']]), /too early/);
  assert.match(wrong([[5_700, STILL], [7_000, '']]), /before there was a way/);
  assert.match(wrong([[5_700, STILL], [11_000, '']]), /stayed/);
  assert.equal(wrong([[5_700, STILL], [11_000, '']], 600, 9_000, 3), '');
  assert.match(wrong([[5_700, STILL]]), /still says/);
  assert.match(wrong([[5_700, STILL], [9_050, ''], [9_500, 'Reconnecting to the call…']]), /something else.*again/);
  assert.match(wrong([[5_700, 'Reconnecting to the call…'], [9_050, '']]), /something else/);
  assert.match(wrong([], NaN, 1_000), /not known/);
  assert.match(wrong([], 600, NaN), /not known/);
});
