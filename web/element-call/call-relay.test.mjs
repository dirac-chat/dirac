// node --test web/element-call/call-relay.test.mjs
// The script a Dirac server puts first in Element Call's frame when calls go
// through it (backend/host-server/src/call-relay.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SCRIPT = readFileSync(
  new URL('../../backend/host-server/src/call-relay.js', import.meta.url),
  'utf8'
);
const OWN = 'https://dirac.example.org';
const USER = '@alice:hs.example.org';
const TURN = {
  urls: ['turn:dirac.example.org:3478?transport=udp'],
  username: '1900000000',
  credential: 'secret',
};

/** Runs the script in a frame; gives the frame and what reached its natives. */
const frame = (settings = { media: 'relay', turn: TURN }) => {
  const calls = { fetch: [], open: [], beacon: [], sockets: [], peers: [], configured: [] };
  class NativeSocket {
    constructor(...args) {
      calls.sockets.push(args);
    }
  }
  NativeSocket.OPEN = 1;
  class NativePeer {
    constructor(config) {
      calls.peers.push(config);
    }

    setConfiguration(config) {
      calls.configured.push(config);
    }
  }
  NativePeer.generateCertificate = () => 'certificate';
  function NativeXhr() {}
  NativeXhr.prototype.open = function open(...args) {
    calls.open.push(args);
  };
  const window = {
    fetch: (request) => {
      calls.fetch.push(request);
      return Promise.resolve(new Response('{}'));
    },
    Request,
    Response,
    URL,
    URLSearchParams,
    Promise,
    Reflect,
    Object,
    Array,
    JSON,
    Error,
    TypeError,
    String,
    encodeURIComponent,
    location: {
      origin: OWN,
      href: `${OWN}/public/element-call/index.html?userId=${encodeURIComponent(USER)}`,
      search: `?userId=${encodeURIComponent(USER)}`,
    },
    document: {
      querySelector: (selector) =>
        selector === 'meta[name="dirac-call-relay"]' && settings
          ? { getAttribute: () => JSON.stringify(settings) }
          : null,
    },
    navigator: {
      sendBeacon(...args) {
        calls.beacon.push(args);
        return true;
      },
    },
    XMLHttpRequest: NativeXhr,
    WebSocket: NativeSocket,
    RTCPeerConnection: NativePeer,
  };
  window.window = window;
  vm.runInNewContext(SCRIPT, window);
  return { window, calls, NativePeer };
};

const relayed = (url) =>
  `${OWN}/_dirac/relay?to=${encodeURIComponent(url)}&account=${encodeURIComponent(USER)}`;

test('a request elsewhere goes through the server, with its method, headers and body', async () => {
  const { window, calls } = frame();
  await window.fetch('https://jwt.example.net/sfu/get', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"room":"x"}',
    credentials: 'omit',
  });
  const [sent] = calls.fetch;
  assert.equal(sent.url, relayed('https://jwt.example.net/sfu/get'));
  assert.equal(sent.method, 'POST');
  assert.equal(sent.credentials, 'same-origin');
  assert.equal(sent.headers.get('content-type'), 'application/json');
  assert.equal(await sent.text(), '{"room":"x"}');
});

test('a request to the server itself is left alone', async () => {
  const { window, calls } = frame();
  await window.fetch(`${OWN}/public/element-call/config.json`);
  assert.equal(calls.fetch[0].url, `${OWN}/public/element-call/config.json`);
});

test('XMLHttpRequest and beacons elsewhere go through the server', () => {
  const { window, calls } = frame();
  const xhr = new window.XMLHttpRequest();
  xhr.open('GET', 'https://sfu.example.net/rtc/validate', true);
  xhr.open('GET', '/assets/a.js');
  window.navigator.sendBeacon('https://hs.example.org/leave', 'x');
  assert.deepEqual(calls.open, [
    ['GET', relayed('https://sfu.example.net/rtc/validate'), true],
    ['GET', '/assets/a.js'],
  ]);
  assert.equal(calls.beacon[0][0], relayed('https://hs.example.org/leave'));
});

test("the call server's signaling goes through the server's socket relay", () => {
  const { window, calls } = frame();
  const socket = new window.WebSocket('wss://sfu.example.net/rtc?access_token=t');
  assert.ok(socket instanceof window.WebSocket);
  assert.equal(window.WebSocket.OPEN, 1);
  new window.WebSocket('wss://dirac.example.org/_dirac/ws', ['a']);
  assert.deepEqual(calls.sockets, [
    [
      `wss://dirac.example.org/_dirac/relay/socket?to=${encodeURIComponent(
        'wss://sfu.example.net/rtc?access_token=t'
      )}`,
    ],
    ['wss://dirac.example.org/_dirac/ws', ['a']],
  ]);
});

test("a peer connection uses the server's relay and nothing else", () => {
  const { window, calls, NativePeer } = frame();
  const peer = new window.RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.example.net:19302' }],
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
  });
  assert.ok(peer instanceof NativePeer);
  assert.equal(window.RTCPeerConnection.generateCertificate(), 'certificate');
  peer.setConfiguration({ iceServers: [{ urls: 'stun:stun.example.net:19302' }] });
  const relayOnly = { iceServers: [TURN], iceTransportPolicy: 'relay' };
  assert.deepEqual(JSON.parse(JSON.stringify(calls.peers)), [
    { ...relayOnly, bundlePolicy: 'max-bundle' },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.configured)), [relayOnly]);
  new window.RTCPeerConnection();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.peers[1])), relayOnly);
});

test('without a relay no peer connection is made', () => {
  for (const settings of [null, { turn: null }]) {
    const { window, calls } = frame(settings);
    assert.throws(() => new window.RTCPeerConnection({}), /gave no relay/);
    assert.equal(calls.peers.length, 0);
  }
});

test('direct calls keep their media direct, but ask no STUN server elsewhere', async () => {
  const { window, calls } = frame({ media: 'direct', turn: null });
  const sfuTurn = { urls: ['turns:turn.sfu.example.net:443'], username: 'u', credential: 'c' };
  const peer = new window.RTCPeerConnection({
    iceServers: [
      { urls: ['stun:stun.example.net:19302', 'stun:stun1.example.net:19302'] },
      { urls: 'stun:stun.example.com:3478' },
      sfuTurn,
    ],
    bundlePolicy: 'max-bundle',
  });
  peer.setConfiguration({ iceServers: [{ urls: 'stun:stun.example.net:19302' }] });
  new window.RTCPeerConnection();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.peers)), [
    { iceServers: [sfuTurn], bundlePolicy: 'max-bundle' },
    {},
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.configured)), [{ iceServers: [] }]);
  // Its requests and signaling still go through the server.
  await window.fetch('https://jwt.example.net/sfu/get', { method: 'POST', body: '{}' });
  assert.equal(calls.fetch[0].url, relayed('https://jwt.example.net/sfu/get'));
});
