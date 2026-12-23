import assert from 'node:assert/strict';
import test, { TestContext } from 'node:test';
import { encryptAttachment } from 'browser-encrypt-attachment';
import { BackendError } from '../../backend/client';
import type { MediaClient } from './media/mediaClient';
import {
  MediaTooLargeError,
  creatorsSupported,
  decryptFile,
  downloadDecryptedMedia,
  downloadEncryptedMedia,
  downloadMedia,
  downloadMediaWithProgress,
  getImageInfo,
  getMxIdLocalPart,
  getMxIdServer,
  getVideoInfo,
  isRoomAlias,
  isRoomId,
  isSameOrigin,
  isServerName,
  isUserId,
  knockRestrictedSupported,
  knockSupported,
  mxcUrlToHttp,
  rateLimitedActions,
  restrictedSupported,
  tokenForSameOrigin,
} from './matrix';

const FILE = 'https://matrix.example.org/_matrix/client/v1/media/download/example.org/file';

test('a server name is a DNS name or an IP address, with or without a port', () => {
  [
    'example.org',
    'chat.example.org',
    'example.org:8448',
    'EXAMPLE.ORG',
    'localhost',
    'localhost:8448',
    '192.0.2.1',
    '[2001:db8::1]:8448',
    'example.o',
  ].forEach((name) => assert.equal(isServerName(name), true, name));
  ['', '*.example.org', 'a b', '192.0.2.1:0', '[2001:db8]'].forEach((name) =>
    assert.equal(isServerName(name), false, name)
  );
});

test('an ID is taken apart into its name and its server', () => {
  const ids: [string, string | undefined, string | undefined][] = [
    ['@ann:example.org', 'ann', 'example.org'],
    ['#hall:example.org', 'hall', 'example.org'],
    // Everything after the first colon is the server, its port included.
    ['@ann:example.org:8448', 'ann', 'example.org:8448'],
    ['@ann:[2001:db8::1]:8448', 'ann', '[2001:db8::1]:8448'],
    ['@a.b_c=d-e/f:example.org', 'a.b_c=d-e/f', 'example.org'],
    ['ann:example.org', undefined, undefined],
    ['@ann', undefined, undefined],
    ['@ann:', undefined, undefined],
    ['@:example.org', undefined, undefined],
    ['@an n:example.org', undefined, undefined],
    ['@ann:example.org ', undefined, undefined],
    [' @ann:example.org', undefined, undefined],
    ['', undefined, undefined],
  ];
  ids.forEach(([id, name, server]) => {
    assert.equal(getMxIdLocalPart(id), name, id);
    assert.equal(getMxIdServer(id), server, id);
  });
});

test('a user, an address and a room are told apart by their first character', () => {
  assert.equal(isUserId('@ann:example.org'), true);
  assert.equal(isUserId('#hall:example.org'), false);
  assert.equal(isUserId('@ann'), false);
  assert.equal(isRoomAlias('#hall:example.org'), true);
  assert.equal(isRoomAlias('@ann:example.org'), false);
  assert.equal(isRoomAlias('#hall'), false);
  assert.equal(isRoomId('!hall:example.org'), true);
  // Newer rooms have no server in their ID.
  assert.equal(isRoomId('!n4bQgYhMfWWaLqgxVrQFao'), true);
  assert.equal(isRoomId('#hall:example.org'), false);
  assert.equal(isRoomId(''), false);
});

test('a picture and a video are described by their size, type and length', () => {
  const blob = new Blob(['12345'], { type: 'image/png' });
  assert.deepEqual(getImageInfo({ width: 640, height: 480 } as HTMLImageElement, blob), {
    w: 640,
    h: 480,
    mimetype: 'image/png',
    size: 5,
  });

  const film = new Blob(['123'], { type: 'video/mp4' });
  const video = { videoWidth: 1280, videoHeight: 720, duration: 12.3456 } as HTMLVideoElement;
  assert.deepEqual(getVideoInfo(video, film), {
    w: 1280,
    h: 720,
    mimetype: 'video/mp4',
    size: 3,
    // Whole milliseconds.
    duration: 12345,
  });
  const unknown = getVideoInfo({ ...video, duration: NaN } as HTMLVideoElement, film);
  assert.equal(unknown.duration, undefined);
});

test('an mxc address is resolved with everything asked for in its place', () => {
  const asked: unknown[][] = [];
  const mx: Pick<MediaClient, 'mxcUrlToHttp'> = {
    mxcUrlToHttp: (...args) => {
      asked.push(args);
      return 'https://matrix.example.org/made';
    },
  };
  assert.equal(
    mxcUrlToHttp(mx, 'mxc://example.org/a', true, 96, 48, 'crop', false, true),
    'https://matrix.example.org/made'
  );
  mxcUrlToHttp(mx, 'mxc://example.org/a', true);
  assert.deepEqual(asked, [
    ['mxc://example.org/a', 96, 48, 'crop', false, true, true],
    ['mxc://example.org/a', undefined, undefined, undefined, undefined, undefined, true],
  ]);
  assert.equal(mxcUrlToHttp({ mxcUrlToHttp: () => null }, 'not mxc'), null);
});

test('the access token goes to the homeserver only', () => {
  const home = 'https://matrix.example.org/base';
  assert.equal(isSameOrigin(FILE, home), true);
  assert.equal(tokenForSameOrigin(FILE, home, 'secret'), 'secret');
  assert.equal(tokenForSameOrigin(FILE, home, null), null);
  [
    'https://pictures.example.com/a.png',
    'http://matrix.example.org/a.png',
    'https://matrix.example.org:8448/a.png',
    'https://matrix.example.org.example.com/a.png',
    'https://matrix.example.org@example.com/a.png',
    '/a.png',
    '',
  ].forEach((src) => {
    assert.equal(isSameOrigin(src, home), false, src);
    assert.equal(tokenForSameOrigin(src, home, 'secret'), undefined, src);
  });
  assert.equal(isSameOrigin(FILE, ''), false);
});

/** Answers every download with `answer`, and keeps what was asked for. */
const serve = (t: TestContext, answer: () => Response) => {
  const asked: { src: string; init?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (src: string, init?: RequestInit) => {
    asked.push({ src, init });
    return answer();
  });
  return asked;
};
const tokenOf = (init?: RequestInit) => new Headers(init?.headers).get('Authorization');

test('a file is downloaded whole, with the token if there is one', async (t) => {
  const asked = serve(
    t,
    () => new Response('hello', { headers: { 'Content-Type': 'text/plain' } })
  );
  const { signal } = new AbortController();
  const blob = await downloadMedia(FILE, 'secret', signal);
  assert.equal(await blob.text(), 'hello');
  assert.equal(blob.type, 'text/plain');
  assert.equal(asked[0].src, FILE);
  assert.equal(tokenOf(asked[0].init), 'Bearer secret');
  assert.equal(asked[0].init?.signal, signal);

  await downloadMedia(FILE);
  await downloadMedia(FILE, null);
  assert.equal(tokenOf(asked[1].init), null);
  assert.equal(tokenOf(asked[2].init), null);
});

test('a download that is refused fails with its status', async (t) => {
  serve(t, () => new Response('no', { status: 404 }));
  await assert.rejects(downloadMedia(FILE), /404/);
  await assert.rejects(downloadMediaWithProgress(FILE), /404/);
  const decrypt = async () => new Blob();
  await assert.rejects(downloadEncryptedMedia(FILE, decrypt), /404/);
});

test('a file larger than asked for is refused as too large', async (t) => {
  serve(t, () => new Response('123456'));
  await assert.rejects(downloadMedia(FILE, null, undefined, 5), MediaTooLargeError);
  assert.equal((await downloadMedia(FILE, null, undefined, 6)).size, 6);
  await assert.rejects(
    downloadEncryptedMedia(FILE, async () => new Blob(), null, 5),
    MediaTooLargeError
  );
});

/** Gives the test a `window`, as the encryption library asks for one. */
const page = (t: TestContext, extra: object = {}) => {
  const globals = globalThis as unknown as { window?: unknown };
  const before = globals.window;
  t.after(() => {
    globals.window = before;
  });
  globals.window = { crypto, btoa, atob, ...extra };
};

const sealed = async (text: string) => {
  const { data, info } = await encryptAttachment(new TextEncoder().encode(text).buffer);
  return { data, info: { ...info, url: 'mxc://example.org/file' } };
};

test('an encrypted file is decrypted under the type asked for', async (t) => {
  page(t);
  const { data, info } = await sealed('a secret');
  const blob = await decryptFile(data, 'image/png', info);
  assert.equal(blob.type, 'image/png');
  assert.equal(await blob.text(), 'a secret');

  const asked = serve(
    t,
    () => new Response(data, { headers: { 'Content-Type': 'application/octet-stream' } })
  );
  const downloaded = await downloadDecryptedMedia(FILE, 'image/png', info, 'secret');
  assert.equal(downloaded.type, 'image/png');
  assert.equal(await downloaded.text(), 'a secret');
  assert.equal(tokenOf(asked[0].init), 'Bearer secret');

  const handed = await downloadEncryptedMedia(FILE, async (buffer) => {
    assert.deepEqual(new Uint8Array(buffer), new Uint8Array(data));
    return new Blob(['mine']);
  });
  assert.equal(await handed.text(), 'mine');
});

test('an encrypted file that was changed on its way is refused', async (t) => {
  page(t);
  const { data, info } = await sealed('a secret');
  const changed = new Uint8Array(data.slice(0));
  // eslint-disable-next-line no-bitwise
  changed[0] ^= 1;
  await assert.rejects(decryptFile(changed.buffer, 'image/png', info));
});

test('in the apps the backend decrypts, and the page asks for it without the token', async (t) => {
  page(t, {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path: string, protocol: string) => `${protocol}://localhost/${path}`,
    },
  });
  let answer = () => new Response('decrypted', { headers: { 'Content-Type': 'image/jpeg' } });
  const asked = serve(t, () => answer());
  const { info } = await sealed('never read');
  const address = (kind: string) =>
    `dirac-media://localhost/%40ann%3Aexample.org/${kind}/example.org/file`;
  const file = await downloadDecryptedMedia(address('download'), 'image/png', info, 'secret');
  assert.equal(await file.text(), 'decrypted');
  assert.equal(file.type, 'image/png');
  assert.ok(asked[0].src.includes('/encrypted/'), asked[0].src);
  assert.equal(tokenOf(asked[0].init), null);
  // A thumbnail the backend made is of the type it made it in.
  const thumbnail = await downloadDecryptedMedia(
    `${address('thumbnail')}?width=96&height=96`,
    'image/png',
    info,
    'secret'
  );
  assert.equal(thumbnail.type, 'image/jpeg');
  // One too large is refused by its status.
  answer = () => new Response(null, { status: 413 });
  await assert.rejects(
    downloadDecryptedMedia(address('download'), 'image/png', info, null, 100),
    MediaTooLargeError
  );
  assert.equal(new URL(asked[2].src).searchParams.get('within'), '100');
});

const inParts = (parts: string[], headers: Record<string, string>) =>
  new Response(
    new ReadableStream({
      start(controller) {
        parts.forEach((part) => controller.enqueue(new TextEncoder().encode(part)));
        controller.close();
      },
    }),
    { headers }
  );

test('a download tells how far it is, from nothing to the whole', async () => {
  const progress: unknown[] = [];
  let given: RequestInit | undefined;
  const { signal } = new AbortController();
  const blob = await downloadMediaWithProgress(FILE, {
    accessToken: 'secret',
    signal,
    onProgress: (step) => progress.push(step),
    fetchImpl: async (src, init) => {
      assert.equal(src, FILE);
      given = init;
      return inParts(['abc', 'de'], { 'Content-Length': '5', 'Content-Type': 'text/plain' });
    },
  });
  assert.equal(await blob.text(), 'abcde');
  assert.equal(blob.type, 'text/plain');
  assert.equal(tokenOf(given), 'Bearer secret');
  assert.equal(given?.signal, signal);
  assert.deepEqual(progress, [
    { received: 0, total: 5 },
    { received: 3, total: 5 },
    { received: 5, total: 5 },
  ]);
});

test('a download of unknown size says so', async () => {
  const totals: unknown[] = [];
  const blob = await downloadMediaWithProgress(FILE, {
    onProgress: ({ total }) => totals.push(total),
    fetchImpl: async () => inParts(['abc'], {}),
  });
  assert.equal(blob.size, 3);
  assert.equal(blob.type, '');
  assert.deepEqual(totals, [undefined, undefined]);
});

test('a download that comes in one piece tells its size once it is there', async () => {
  const progress: unknown[] = [];
  const whole = {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: null,
    blob: async () => new Blob(['abcd']),
  } as unknown as Response;
  const blob = await downloadMediaWithProgress(FILE, {
    onProgress: (step) => progress.push(step),
    fetchImpl: async () => whole,
  });
  assert.equal(blob.size, 4);
  assert.deepEqual(progress, [{ received: 4, total: 4 }]);
});

test('a download given up midway fails', async () => {
  const controller = new AbortController();
  await assert.rejects(
    downloadMediaWithProgress(FILE, {
      signal: controller.signal,
      onProgress: ({ received }) => {
        if (received > 0) controller.abort();
      },
      fetchImpl: async (_, init) =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new Uint8Array(3));
              init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason));
            },
          })
        ),
    }),
    { name: 'AbortError' }
  );
});

test('the features of a room follow from its version', () => {
  const since = (supported: (version: string) => boolean) =>
    Array.from({ length: 12 }, (_, i) => String(i + 1)).find(supported);
  assert.equal(since(knockSupported), '7');
  assert.equal(since(restrictedSupported), '8');
  assert.equal(since(knockRestrictedSupported), '10');
  assert.equal(since(creatorsSupported), '12');
  [knockSupported, restrictedSupported, knockRestrictedSupported, creatorsSupported].forEach(
    (supported) => {
      assert.equal(supported('1'), false);
      // One we do not know is taken for a newer one.
      ['12', '13', 'org.example.next'].forEach((version) => assert.equal(supported(version), true));
    }
  );
});

test('a batch goes in order, one at a time, and pauses only after a rate limit', async () => {
  const log: string[] = [];
  let limited = true;
  const failures = await rateLimitedActions(
    ['a', 'b', 'c'],
    async (item, index) => {
      log.push(`${item}${index}`);
      await Promise.resolve();
      if (item === 'b' && limited) {
        limited = false;
        throw new BackendError({
          code: 'matrix',
          message: 'slow down',
          matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429 },
        });
      }
      log.push(`${item} done`);
    },
    {
      sleep: async (ms) => {
        log.push(`wait ${ms}`);
      },
    }
  );
  assert.deepEqual(failures, []);
  // Three seconds where the homeserver names no time, then half as long again
  // between the items left.
  assert.deepEqual(log, [
    'a0',
    'a done',
    'b1',
    'wait 3000',
    'b1',
    'b done',
    'wait 4500',
    'c2',
    'c done',
  ]);
  assert.deepEqual(await rateLimitedActions([], assert.fail), []);
});

test('an address or an ID with a server in it is no server name', () => {
  [
    'https://example.org/x',
    'https://example.org',
    'example.org/x',
    '@me:example.org',
    '#hall:example.org',
    'me@example.org',
    'example.org:port',
    'example.org,example.com',
    'example..org',
  ].forEach((name) => assert.equal(isServerName(name), false, name));
  ['example.org.', 'xn--e1afmkfd.xn--p1ai', 'my-server.example.org'].forEach((name) =>
    assert.equal(isServerName(name), true, name)
  );
});

test('a video that cannot say how long it is says nothing', () => {
  const recorded = { videoWidth: 1, videoHeight: 1, duration: Infinity } as HTMLVideoElement;
  assert.equal(getVideoInfo(recorded, new Blob()).duration, undefined);
});

test('two addresses without an origin are not of the same one', () => {
  assert.equal(isSameOrigin('data:,a', 'data:,b'), false);
  assert.equal(tokenForSameOrigin('dirac-media://localhost/a', 'x-other://a', 'secret'), undefined);
});

test('hostile IDs take no longer than others of their length', () => {
  const size = 64 * 1024;
  const start = performance.now();
  ['a', '.', ':', '-', 'a.', 'a:', ' ', '[', '*'].forEach((part) => {
    const text = part.repeat(size);
    [text, `@${text}`, `@a:${text} `, `${text}!`].forEach((id) => {
      isServerName(id);
      isUserId(id);
      isRoomAlias(id);
      getMxIdServer(id);
      getMxIdLocalPart(id);
    });
  });
  assert.ok(performance.now() - start < 500);
});

test('a failure names the item, its place and what went wrong', async () => {
  const error = new Error('forbidden');
  const failures = await rateLimitedActions(['a', 'b'], async (item) => {
    if (item === 'b') throw error;
  });
  assert.deepEqual(failures, [{ item: 'b', index: 1, error }]);
});
