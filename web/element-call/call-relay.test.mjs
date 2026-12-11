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
  const calls = {
    fetch: [],
    open: [],
    beacon: [],
    sockets: [],
    peers: [],
    configured: [],
    instances: [],
    posted: [],
    timers: [],
  };
  class NativeSocket {
    constructor(...args) {
      calls.sockets.push(args);
    }
  }
  NativeSocket.OPEN = 1;
  class NativePeer {
    constructor(config) {
      calls.peers.push(config);
      calls.instances.push(this);
      this.closed = false;
    }

    setConfiguration(config) {
      calls.configured.push(config);
    }

    createDataChannel() {
      this.channel = true;
    }

    createOffer() {
      return Promise.resolve({ type: 'offer', sdp: '' });
    }

    setLocalDescription() {
      return Promise.resolve();
    }

    close() {
      this.closed = true;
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
    setTimeout: (run, ms) => calls.timers.push({ run, ms, cleared: false }),
    clearTimeout: (id) => {
      if (calls.timers[id - 1]) calls.timers[id - 1].cleared = true;
    },
    parent: {
      postMessage: (data, origin) => calls.posted.push({ data, origin }),
    },
  };
  window.window = window;
  vm.runInNewContext(SCRIPT, window);
  // With calls through the relay, the frame's first peer connection is the
  // probe of the relay; the tests below look at it apart.
  const probe =
    settings?.media !== 'direct' && settings?.turn ? calls.instances.shift() : undefined;
  const probeConfig = probe ? calls.peers.shift() : undefined;
  return { window, calls, NativePeer, probe, probeConfig };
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

test('the frame asks the relay for an address as it loads, and a call goes on once it answers', async () => {
  const { window, calls, probe, probeConfig } = frame();
  assert.ok(probe, 'no probe');
  assert.deepEqual(JSON.parse(JSON.stringify(probeConfig)), {
    iceServers: [TURN],
    iceTransportPolicy: 'relay',
  });
  assert.ok(probe.channel, 'the probe gathers nothing without a channel');
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 5000);
  probe.onicecandidate({
    candidate: { candidate: 'candidate:1 1 udp 41885439 203.0.113.5 50000 typ host' },
  });
  assert.equal(probe.closed, false, 'a candidate not from the relay counted');
  probe.onicecandidate({
    candidate: {
      candidate: 'candidate:2 1 udp 16777215 198.51.100.7 49152 typ relay raddr 0.0.0.0 rport 0',
    },
  });
  assert.equal(probe.closed, true);
  assert.equal(calls.timers[0].cleared, true);
  calls.timers[0].run();
  assert.deepEqual(calls.posted, []);
  new window.RTCPeerConnection();
  assert.equal(calls.peers.length, 1);
});

test('no address from the relay in time ends the call, and no peer connection is made after', () => {
  const { window, calls, probe } = frame();
  calls.timers[0].run();
  assert.equal(probe.closed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.posted)), [
    { data: { type: 'dirac-call-relay-unreachable', port: 3478 }, origin: OWN },
  ]);
  assert.throws(() => new window.RTCPeerConnection({}), /cannot be reached from this device/);
  assert.equal(calls.peers.length, 0);
  // Told once, however late the relay answers.
  probe.onicecandidate({
    candidate: { candidate: 'candidate:2 1 udp 1 198.51.100.7 1 typ relay' },
  });
  assert.equal(calls.posted.length, 1);
});

test('with direct calls, or calls off, nothing is probed', () => {
  for (const settings of [{ media: 'direct', turn: null }, null]) {
    const { calls } = frame(settings);
    assert.equal(calls.instances.length, 0);
    assert.equal(calls.timers.length, 0);
  }
});
