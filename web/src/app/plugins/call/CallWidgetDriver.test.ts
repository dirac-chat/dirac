import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixClient, MatrixError } from 'matrix-js-sdk';
import type { IRtcTransport } from 'matrix-widget-api';
import { CallWidgetDriver, toSafeAvatarBlob } from './CallWidgetDriver';

const SERVER_LIVEKIT: IRtcTransport = {
  type: 'livekit',
  livekit_service_url: 'https://hs-sfu.test',
};
const DISCOVERY_LIVEKIT = { type: 'livekit', livekit_service_url: 'https://discovery-sfu.test' };
const CLIENT_LIVEKIT = { type: 'livekit', livekit_service_url: 'https://client-sfu.test' };

type FakeClientOptions = {
  transports?: () => Promise<IRtcTransport[]>;
  clientWellKnown?: Record<string, unknown>;
};

// A fresh client per test, since `/rtc/transports` results are cached per client.
const fakeClient = ({ transports, clientWellKnown }: FakeClientOptions = {}) =>
  ({
    getSafeUserId: () => '@alice:test',
    getDeviceId: () => 'ALICEDEVICE',
    getAccessToken: () => 'token',
    getClientWellKnown: () => clientWellKnown,
    _unstable_getRTCTransports: transports ?? (async () => []),
    mxcUrlToHttp: (
      mxc: string,
      width?: number,
      height?: number,
      resizeMethod?: string,
      allowDirectLinks?: boolean,
      allowRedirects?: boolean,
      useAuthentication?: boolean
    ) =>
      `https://hs.test/thumbnail/${mxc.slice(
        6
      )}?w=${width}&h=${height}&m=${resizeMethod}&auth=${useAuthentication}`,
  } as unknown as MatrixClient);

const foci = (...entries: unknown[]) => ({ 'org.matrix.msc4143.rtc_foci': entries });
const notFound = () => new MatrixError({ errcode: 'M_UNRECOGNIZED' }, 404);

test('getRtcTransports prefers the homeserver list', async () => {
  const mx = fakeClient({ transports: async () => [SERVER_LIVEKIT] });
  const driver = new CallWidgetDriver(mx, '!r:test', () => foci(DISCOVERY_LIVEKIT));
  assert.deepEqual(await driver.getRtcTransports(), { rtc_transports: [SERVER_LIVEKIT] });
});

test('getRtcTransports falls back to the latest auto-discovery rtc_foci', async () => {
  const mx = fakeClient({
    transports: async () => {
      throw notFound();
    },
    clientWellKnown: foci(CLIENT_LIVEKIT),
  });
  let discovery: Record<string, unknown> = { 'm.homeserver': { base_url: 'https://hs.test' } };
  const driver = new CallWidgetDriver(mx, '!r:test', () => discovery);
  // Auto-discovery finished after the call started.
  discovery = { ...discovery, ...foci(DISCOVERY_LIVEKIT) };
  assert.deepEqual(await driver.getRtcTransports(), { rtc_transports: [DISCOVERY_LIVEKIT] });
});

test('getRtcTransports treats auto-discovery without rtc_foci as absent', async () => {
  const mx = fakeClient({
    transports: async () => {
      throw notFound();
    },
    clientWellKnown: foci(CLIENT_LIVEKIT),
  });
  const driver = new CallWidgetDriver(mx, '!r:test', () => ({
    'm.homeserver': { base_url: 'https://hs.test' },
  }));
  assert.deepEqual(await driver.getRtcTransports(), { rtc_transports: [CLIENT_LIVEKIT] });
});

test('getRtcTransports rethrows the endpoint error without any fallback', async () => {
  const error = notFound();
  const mx = fakeClient({
    transports: async () => {
      throw error;
    },
  });
  const driver = new CallWidgetDriver(mx, '!r:test', () => undefined);
  await assert.rejects(driver.getRtcTransports(), (e) => e === error);
  assert.deepEqual(driver.processError(error), {
    matrix_api_error: error.asWidgetApiErrorData(),
  });
});

test('avatar blobs: only raster images are passed on, re-typed', async () => {
  const png = toSafeAvatarBlob(new Blob(['png'], { type: 'image/PNG; charset=binary' }));
  assert.equal(png.type, 'image/png');
  assert.equal(await png.text(), 'png');

  ['text/html', 'image/svg+xml', 'application/octet-stream', ''].forEach((type) => {
    assert.throws(() => toSafeAvatarBlob(new Blob(['<svg/>'], { type })), type);
  });
  assert.throws(() =>
    toSafeAvatarBlob(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: 'image/jpeg' }))
  );
});

test('downloadFile fetches an authenticated thumbnail and rejects non-images', async () => {
  const requests: { url: string; auth?: string }[] = [];
  let responseType = 'image/webp';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
    return new Response(new Blob(['body'], { type: responseType }));
  }) as typeof fetch;
  try {
    const driver = new CallWidgetDriver(fakeClient(), '!r:test');
    const { file } = await driver.downloadFile('mxc://hs.test/avatar');
    assert.ok(file instanceof Blob);
    assert.equal((file as Blob).type, 'image/webp');
    assert.deepEqual(requests, [
      {
        url: 'https://hs.test/thumbnail/hs.test/avatar?w=400&h=400&m=scale&auth=true',
        auth: 'Bearer token',
      },
    ]);

    responseType = 'text/html';
    await assert.rejects(driver.downloadFile('mxc://hs.test/evil'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('downloadFile gives up on oversized avatars without reading them whole', async () => {
  const originalFetch = globalThis.fetch;
  let pulls = 0;
  let declaredLength: string | undefined;
  globalThis.fetch = (async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
      },
      { highWaterMark: 0 }
    );
    const headers: Record<string, string> = { 'Content-Type': 'image/png' };
    if (declaredLength) headers['Content-Length'] = declaredLength;
    return new Response(body, { headers });
  }) as typeof fetch;
  try {
    const driver = new CallWidgetDriver(fakeClient(), '!r:test');

    declaredLength = String(3 * 1024 * 1024);
    await assert.rejects(driver.downloadFile('mxc://hs.test/big'), /too large/);
    assert.equal(pulls, 0);

    // No (or an understated) Content-Length: stop once past the cap of 2 MiB.
    declaredLength = undefined;
    await assert.rejects(driver.downloadFile('mxc://hs.test/endless'), /too large/);
    assert.equal(pulls, 33);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sending a MatrixRTC membership with content is reported as connected', async () => {
  let connected = 0;
  const mx = Object.assign(fakeClient(), {
    sendStateEvent: async () => ({ event_id: '$state' }),
    sendEvent: async () => ({ event_id: '$event' }),
  }) as unknown as MatrixClient;
  const driver = new CallWidgetDriver(mx, '!r:test', undefined, () => {
    connected += 1;
  });
  const member = 'org.matrix.msc3401.call.member';

  // A leave (empty content) and unrelated events are not.
  await driver.sendEvent(member, {}, '_@alice:test_ALICEDEVICE_m.call');
  await driver.sendEvent('io.element.call.reaction', { key: '👍' });
  assert.equal(connected, 0);

  await driver.sendEvent(member, { application: 'm.call' }, '_@alice:test_ALICEDEVICE_m.call');
  assert.equal(connected, 1);
});
