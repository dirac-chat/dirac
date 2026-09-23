import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { HTTPError, MatrixClient, MatrixError } from 'matrix-js-sdk';
import type { IRtcTransport } from 'matrix-widget-api';
import {
  getHomeserverRtcTransports,
  getWellKnownRtcTransports,
  isRtcTransportsUnsupportedError,
  loadHomeserverLivekitSupport,
  peekHomeserverLivekitSupport,
  resolveRtcTransports,
  subscribeHomeserverLivekitSupport,
  TRANSIENT_ERROR_RETRY_MS,
} from './rtcTransports';
import { livekitSupport } from '../../hooks/useLivekitSupport';

const LIVEKIT: IRtcTransport = { type: 'livekit', livekit_service_url: 'https://sfu.test' };
const WELL_KNOWN_LIVEKIT: IRtcTransport = {
  type: 'livekit',
  livekit_service_url: 'https://wk-sfu.test',
};

const notFound = () =>
  new MatrixError({ errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' }, 404);
const serverError = () => new MatrixError({ errcode: 'M_UNKNOWN', error: 'boom' }, 502);

// Just enough of a MatrixClient for the transport cache: counts endpoint requests.
const fakeClient = (respond: () => Promise<IRtcTransport[]>) => {
  let calls = 0;
  const mx = {
    _unstable_getRTCTransports: () => {
      calls += 1;
      return respond();
    },
  } as unknown as MatrixClient;
  return { mx, calls: () => calls };
};

test('well-known rtc_foci entries map to transports', () => {
  assert.deepEqual(getWellKnownRtcTransports(undefined), []);
  assert.deepEqual(getWellKnownRtcTransports({ 'org.matrix.msc4143.rtc_foci': 'nope' }), []);
  assert.deepEqual(
    getWellKnownRtcTransports({
      'org.matrix.msc4143.rtc_foci': [
        { type: 'livekit', livekit_service_url: 'https://a.test' },
        { livekit_service_url: 'https://b.test' },
        { type: 'other', foo: 1 },
        null,
        'junk',
        {},
      ],
    }),
    [
      { type: 'livekit', livekit_service_url: 'https://a.test' },
      { type: 'livekit', livekit_service_url: 'https://b.test' },
      { type: 'other', foo: 1 },
    ]
  );
});

test('unsupported-endpoint errors are recognized', () => {
  assert.equal(isRtcTransportsUnsupportedError(notFound()), true);
  assert.equal(
    isRtcTransportsUnsupportedError(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404)),
    true
  );
  assert.equal(isRtcTransportsUnsupportedError(new MatrixError({}, 405)), true);
  // A proxy's HTML error page is not JSON, so js-sdk raises a plain HTTPError.
  assert.equal(isRtcTransportsUnsupportedError(new HTTPError('Not Found', 404)), true);
  assert.equal(isRtcTransportsUnsupportedError(new HTTPError('Not Implemented', 501)), true);
  assert.equal(isRtcTransportsUnsupportedError(new HTTPError('Bad Gateway', 502)), false);
  assert.equal(isRtcTransportsUnsupportedError(serverError()), false);
  assert.equal(isRtcTransportsUnsupportedError(new Error('network')), false);
});

test('resolveRtcTransports prefers the homeserver endpoint', async () => {
  const result = await resolveRtcTransports(async () => [LIVEKIT], [WELL_KNOWN_LIVEKIT]);
  assert.deepEqual(result, [LIVEKIT]);
});

test('resolveRtcTransports falls back to well-known when the endpoint is missing', async () => {
  const result = await resolveRtcTransports(async () => {
    throw notFound();
  }, [WELL_KNOWN_LIVEKIT]);
  assert.deepEqual(result, [WELL_KNOWN_LIVEKIT]);
});

test('resolveRtcTransports falls back to well-known on transient errors too', async () => {
  const result = await resolveRtcTransports(async () => {
    throw serverError();
  }, [WELL_KNOWN_LIVEKIT]);
  assert.deepEqual(result, [WELL_KNOWN_LIVEKIT]);
});

test('resolveRtcTransports adds well-known livekit when the endpoint lists none', async () => {
  assert.deepEqual(await resolveRtcTransports(async () => [], [WELL_KNOWN_LIVEKIT]), [
    WELL_KNOWN_LIVEKIT,
  ]);
  const other: IRtcTransport = { type: 'other' };
  assert.deepEqual(await resolveRtcTransports(async () => [other], [WELL_KNOWN_LIVEKIT]), [
    other,
    WELL_KNOWN_LIVEKIT,
  ]);
});

test('resolveRtcTransports rethrows without a fallback', async () => {
  const error = notFound();
  await assert.rejects(
    resolveRtcTransports(async () => {
      throw error;
    }, []),
    (e) => e === error
  );
  assert.deepEqual(await resolveRtcTransports(async () => [], []), []);
});

test('homeserver transports are requested once per client', async () => {
  const { mx, calls } = fakeClient(async () => [LIVEKIT]);
  const [a, b] = await Promise.all([
    getHomeserverRtcTransports(mx),
    getHomeserverRtcTransports(mx),
  ]);
  assert.deepEqual(a, [LIVEKIT]);
  assert.equal(a, b);
  await getHomeserverRtcTransports(mx);
  assert.equal(calls(), 1);
});

test('livekit support: well-known rtc_foci', () => {
  const base = { 'm.homeserver': { base_url: 'https://hs.test' } };
  assert.equal(livekitSupport(base), false);
  assert.equal(
    livekitSupport({
      ...base,
      'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: 'https://sfu.test' }],
    }),
    true
  );
  assert.equal(
    livekitSupport({ ...base, 'org.matrix.msc4143.rtc_foci': [{ type: 'other' }] } as never),
    false
  );
});

test('livekit support: homeserver /rtc/transports lists livekit', async () => {
  const { mx, calls } = fakeClient(async () => [{ type: 'other' }, LIVEKIT]);
  let notified = 0;
  const unsubscribe = subscribeHomeserverLivekitSupport(() => {
    notified += 1;
  });

  assert.equal(peekHomeserverLivekitSupport(mx), undefined);
  assert.equal(await loadHomeserverLivekitSupport(mx), true);
  assert.equal(peekHomeserverLivekitSupport(mx), true);
  assert.equal(notified, 1);

  assert.equal(await loadHomeserverLivekitSupport(mx), true);
  assert.equal(calls(), 1);
  assert.equal(notified, 1);
  unsubscribe();
});

test('livekit support: unsupported endpoint is cached as false', async () => {
  const { mx, calls } = fakeClient(async () => {
    throw notFound();
  });
  assert.equal(await loadHomeserverLivekitSupport(mx), false);
  assert.equal(peekHomeserverLivekitSupport(mx), false);
  assert.equal(await loadHomeserverLivekitSupport(mx), false);
  assert.equal(calls(), 1);
});

test('livekit support: transient errors are not cached as a verdict', async () => {
  const { mx } = fakeClient(async () => {
    throw serverError();
  });
  assert.equal(await loadHomeserverLivekitSupport(mx), false);
  assert.equal(peekHomeserverLivekitSupport(mx), undefined);
});

test('livekit support: transient errors are retried after the back-off while subscribed', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const flush = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  let fail = true;
  const { mx, calls } = fakeClient(async () => {
    if (fail) throw serverError();
    return [LIVEKIT];
  });
  let notified = 0;
  const unsubscribe = subscribeHomeserverLivekitSupport(() => {
    notified += 1;
  });
  try {
    assert.equal(await loadHomeserverLivekitSupport(mx), false);
    assert.equal(calls(), 1);

    fail = false;
    mock.timers.tick(TRANSIENT_ERROR_RETRY_MS - 1);
    await flush();
    // Other callers within the back-off reuse the failed request.
    assert.equal(await loadHomeserverLivekitSupport(mx), false);
    assert.equal(calls(), 1);
    assert.equal(notified, 0);

    mock.timers.tick(1);
    await flush();
    assert.equal(calls(), 2);
    assert.equal(peekHomeserverLivekitSupport(mx), true);
    assert.equal(notified, 1);
  } finally {
    unsubscribe();
    mock.timers.reset();
  }
});

test('livekit support: no retry is scheduled without subscribers', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { mx, calls } = fakeClient(async () => {
    throw serverError();
  });
  try {
    assert.equal(await loadHomeserverLivekitSupport(mx), false);
    mock.timers.tick(TRANSIENT_ERROR_RETRY_MS * 3);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(calls(), 1);
  } finally {
    mock.timers.reset();
  }
});
