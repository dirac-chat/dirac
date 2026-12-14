import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSEMBLE_LIMIT,
  MEDIA_TOO_LARGE,
  MediaTooLargeError,
  fetchNative,
  isNativeMediaAddress,
  mayRetryOutsideWebview,
  fetchedByBackendOnFailure,
  nativeDecryptingSrc,
  mediaShownFor,
  nativeDecryptingThumbnailSrc,
  nativeMediaSrc,
  nativePlayableSrc,
  nativeFromPack,
  nativeKept,
  nativeWithin,
  readWithin,
  resumeNativePlayer,
  servedType,
} from './mediaClient';

type Internals = { convertFileSrc: (path: string, protocol: string) => string };
const globals = globalThis as unknown as { window?: { __TAURI_INTERNALS__?: Internals } };

/** Runs `body` as if in the app, whose webview gives the scheme as `form`. */
const inApp = (form: string, body: () => void) => {
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `${form.replace('SCHEME', protocol)}${path}`,
    },
  };
  try {
    body();
  } finally {
    globals.window = before;
  }
};

const mx = { getUserId: () => '@ann:example.org' };
const file = {
  url: 'mxc://example.org/sealed',
  key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: 'invented', ext: true },
  iv: 'AAAAAAAAAAAAAAAAAAAAAA',
  hashes: { sha256: 'invented' },
  v: 'v2',
};

const fileOf = (src: string) => {
  const encoded = new URL(src).searchParams.get('file') ?? '';
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
};

test('in a browser nothing is decrypted natively', () => {
  assert.equal(
    nativeDecryptingSrc('https://matrix.example.org/_matrix/client/v1/media/download/a/b', file),
    undefined
  );
});

['SCHEME://localhost/', 'http://SCHEME.localhost/'].forEach((base) => {
  test(`a download address of the backend decrypts (${base})`, () => {
    inApp(base, () => {
      const download = nativeMediaSrc(mx, file.url);
      assert.ok(download?.includes('/download/'), download);
      const src = nativeDecryptingSrc(download as string, file);
      assert.ok(src, 'decrypted natively');
      assert.ok(src.includes('/encrypted/example.org/sealed'), src);
      assert.deepEqual(fileOf(src), file);
      // The same address the video player gets.
      assert.equal(src, nativeMediaSrc(mx, file.url, file));
    });
  });
});

test("an address of the apps' backend names the message it is shown for, and keeps it decrypted", () => {
  inApp('SCHEME://localhost/', () => {
    const shownFor = { roomId: '!pictures:example.org', eventId: '$shown' };
    const download = mediaShownFor(nativeMediaSrc(mx, file.url) as string, shownFor);
    const params = new URL(download).searchParams;
    assert.equal(params.get('room'), shownFor.roomId);
    assert.equal(params.get('event'), shownFor.eventId);
    // Decrypted, it still names it, beside the key.
    const decrypted = new URL(nativeDecryptingSrc(download, file) as string);
    assert.equal(decrypted.searchParams.get('room'), shownFor.roomId);
    assert.equal(decrypted.searchParams.get('event'), shownFor.eventId);
    assert.deepEqual(fileOf(decrypted.href), file);
    // The room alone: what a room's own picture is shown for.
    const avatar = new URL(mediaShownFor(download, { roomId: shownFor.roomId })).searchParams;
    assert.equal(avatar.get('room'), shownFor.roomId);
    assert.equal(avatar.get('event'), null);
    // An address of the homeserver itself is left as it is.
    const homeserver = 'https://matrix.example.org/_matrix/client/v1/media/download/a/b';
    assert.equal(mediaShownFor(homeserver, shownFor), homeserver);
    assert.equal(mediaShownFor(download, undefined), download);
  });
});

test('thumbnails, other addresses and other files stay as they are', () => {
  inApp('SCHEME://localhost/', () => {
    const thumbnail =
      'dirac-media://localhost/%40ann%3Aexample.org/thumbnail/example.org/sealed?width=96&height=96';
    assert.equal(nativeDecryptingSrc(thumbnail, file), undefined);
    assert.equal(
      nativeDecryptingSrc(
        'https://matrix.example.org/_matrix/media/v3/download/example.org/sealed',
        file
      ),
      undefined
    );
    const other = nativeMediaSrc(mx, 'mxc://example.org/another') as string;
    assert.equal(nativeDecryptingSrc(other, file), undefined, 'the key belongs to another file');
  });
});

test('a thumbnail address of an encrypted picture asks the backend for one made of it', () => {
  assert.equal(
    nativeDecryptingThumbnailSrc(
      'https://matrix.example.org/_matrix/client/v1/media/thumbnail/example.org/sealed?width=600',
      file
    ),
    undefined,
    'not in a browser'
  );
  inApp('SCHEME://localhost/', () => {
    const thumbnail =
      'dirac-media://localhost/%40ann%3Aexample.org/thumbnail/example.org/sealed?width=600&height=800&method=scale';
    const src = nativeDecryptingThumbnailSrc(thumbnail, file);
    assert.ok(src, 'asked natively');
    const asked = new URL(src);
    assert.ok(asked.pathname.includes('/encrypted/example.org/sealed'), src);
    assert.equal(asked.searchParams.get('width'), '600');
    assert.equal(asked.searchParams.get('height'), '800');
    assert.deepEqual(fileOf(src), file);
    // A download address is not a thumbnail's, and a key is its own file's.
    const download = nativeMediaSrc(mx, file.url) as string;
    assert.equal(nativeDecryptingThumbnailSrc(download, file), undefined);
    const another =
      'dirac-media://localhost/%40ann%3Aexample.org/thumbnail/example.org/another?width=600&height=800';
    assert.equal(nativeDecryptingThumbnailSrc(another, file), undefined);
  });
});

test('a made thumbnail is labeled with the type it was answered with', () => {
  assert.equal(servedType('image/heic', 'image/jpeg', true), 'image/jpeg');
  assert.equal(servedType('image/webp', 'image/png', true), 'image/png');
  // The whole picture answered for it, as the server read it.
  assert.equal(servedType('image/png', 'image/png', true), 'image/png');
  assert.equal(servedType('image/png', 'application/octet-stream', true), 'image/png');
  assert.equal(servedType('image/png', '', true), 'image/png');
  // A file keeps what its event says.
  assert.equal(servedType('image/heic', 'image/jpeg', false), 'image/heic');
});

/** Runs `body` with `fetch` answering from `answers`, in order. */
const answering = async (
  answers: Array<[number, Record<string, string>?]>,
  body: () => Promise<void>
) => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    const [status, headers] = answers.shift() ?? [500];
    return new Response(status === 200 ? 'the file' : null, { status, headers });
  }) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = realFetch;
  }
  return asked;
};

test('a file the backend is still fetching is asked for again', async () => {
  let src = '';
  inApp('SCHEME://localhost/', () => {
    src = nativeMediaSrc(mx, 'mxc://example.org/large') as string;
  });
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: { convertFileSrc: (path, protocol) => `${protocol}://localhost/${path}` },
  };
  try {
    const asked = await answering(
      [[503, { 'Retry-After': '0.01' }], [503, { 'Retry-After': '0.01' }], [200]],
      async () => {
        const response = await fetchNative(src);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), 'the file');
      }
    );
    assert.equal(asked.length, 3);

    // Other refusals, and a 503 without a time to wait, are answered at once.
    const once = await answering([[503]], async () => {
      assert.equal((await fetchNative(src)).status, 503);
    });
    assert.equal(once.length, 1);
    const notFound = await answering([[404, { 'Retry-After': '0.01' }]], async () => {
      assert.equal((await fetchNative(src)).status, 404);
    });
    assert.equal(notFound.length, 1);
  } finally {
    globals.window = before;
  }
  // The homeserver's own 503 is not retried here.
  const homeserver = await answering([[503, { 'Retry-After': '0.01' }], [200]], async () => {
    const response = await fetchNative('https://matrix.example.org/_matrix/media/v3/download/a/b');
    assert.equal(response.status, 503);
  });
  assert.equal(homeserver.length, 1);
});

test('the backend media scheme is never retried outside the webview', () => {
  const sealed = 'file=eyJrZXkiOiJpbnZlbnRlZCJ9';
  [
    `dirac-media://localhost/%40ann%3Aexample.org/encrypted/example.org/sealed?${sealed}`,
    `http://dirac-media.localhost/%40ann%3Aexample.org/encrypted/example.org/sealed?${sealed}`,
    `https://dirac-media.localhost/%40ann%3Aexample.org/download/example.org/plain`,
    'HTTP://DIRAC-MEDIA.LOCALHOST/x',
    'http://dirac-media.localhost./x',
    'http://dirac-media.localhost:8080/x',
    'http://someone@dirac-media.localhost/x',
    '  http://dirac-media.localhost/x',
  ].forEach((src) => {
    assert.ok(isNativeMediaAddress(src), src);
    assert.equal(mayRetryOutsideWebview(src), false, src);
  });
  // Ordinary addresses may still be retried; other schemes never.
  assert.ok(mayRetryOutsideWebview('https://matrix.example.org/_matrix/media/v3/download/a/b'));
  assert.ok(mayRetryOutsideWebview('http://dirac-media.localhost.example.org/x'));
  assert.equal(mayRetryOutsideWebview('blob:http://tauri.localhost/1234'), false);
  assert.equal(mayRetryOutsideWebview('data:text/plain,hi'), false);
  // Never in the Android app.
  assert.equal(
    mayRetryOutsideWebview('https://matrix.example.org/_matrix/media/v3/download/a/b', true),
    false
  );
  assert.ok(
    mayRetryOutsideWebview('https://matrix.example.org/_matrix/media/v3/download/a/b', false)
  );
});

test('a file too large to be answered whole is asked for in ranges', async () => {
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  const file = new Uint8Array(10_000).map((_, i) => i % 251);
  const realFetch = globalThis.fetch;
  const ranges: Array<string | null> = [];
  const answer = (part: number) =>
    (async (_input: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range');
      ranges.push(range);
      if (!range) return new Response('too large', { status: 413 });
      const start = Number(range.match(/^bytes=(\d+)-$/)?.[1]);
      const end = Math.min(start + part, file.length) - 1;
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${file.length}`,
          'Content-Type': 'video/mp4',
        },
      });
    }) as typeof fetch;
  try {
    const src = nativeMediaSrc(mx, 'mxc://example.org/huge') as string;
    globalThis.fetch = answer(3000);
    const whole = await fetchNative(src);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('Content-Type'), 'video/mp4');
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), file);
    assert.deepEqual(ranges, [null, 'bytes=0-', 'bytes=3000-', 'bytes=6000-', 'bytes=9000-']);

    // A range asked for by the caller is answered as it is.
    ranges.length = 0;
    const part = await fetchNative(src, { headers: { Range: 'bytes=0-0' } });
    assert.equal(part.status, 206);
    assert.equal(ranges.length, 1);

    // A refusal along the way is the answer.
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(null, { status: calls === 1 ? 413 : 404 });
    }) as typeof fetch;
    assert.equal((await fetchNative(src)).status, 404);

    // A file too large to put together in the page is refused: at once when
    // the backend says its size, after the first range otherwise.
    ranges.length = 0;
    globalThis.fetch = (async (_input: string, init?: RequestInit) => {
      ranges.push(new Headers(init?.headers).get('Range'));
      return new Response(null, {
        status: 413,
        headers: { 'Dirac-Size': String(ASSEMBLE_LIMIT + 1) },
      });
    }) as typeof fetch;
    assert.equal((await fetchNative(src)).status, MEDIA_TOO_LARGE);
    // Typed, so that the assertion does not narrow `ranges` to nulls only.
    assert.deepEqual(ranges, [null] as Array<string | null>);
    ranges.length = 0;
    globalThis.fetch = (async (_input: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('Range');
      ranges.push(range);
      if (!range) return new Response(null, { status: 413 });
      return new Response(new Uint8Array(10), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-9/${ASSEMBLE_LIMIT + 1}` },
      });
    }) as typeof fetch;
    assert.equal((await fetchNative(src)).status, MEDIA_TOO_LARGE);
    assert.deepEqual(ranges, [null, 'bytes=0-']);
  } finally {
    globalThis.fetch = realFetch;
    globals.window = before;
  }
});

test('in the apps a linked picture the page cannot fetch is fetched by the backend', () => {
  // On the desktop too: one set of rules for linked pictures everywhere.
  assert.ok(fetchedByBackendOnFailure('https://pictures.example.org/cat.png'));
  assert.ok(fetchedByBackendOnFailure('http://pictures.example.org/cat.png'));
  assert.equal(fetchedByBackendOnFailure('blob:http://tauri.localhost/1234'), false);
  assert.equal(fetchedByBackendOnFailure('data:image/png;base64,AAAA'), false);
  assert.equal(
    fetchedByBackendOnFailure('http://dirac-media.localhost/%40a%3Ab/download/b/c'),
    false
  );
});

test('a video too large to hold for playing says so, and other failures do not', async () => {
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response('too large', {
        status: MEDIA_TOO_LARGE,
        headers: { 'Dirac-Size': String(300 * 1024 * 1024) },
      })) as typeof fetch;
    await assert.rejects(nativePlayableSrc(mx, file.url, file), MediaTooLargeError);
    globalThis.fetch = (async () => new Response('down', { status: 502 })) as typeof fetch;
    await assert.rejects(
      nativePlayableSrc(mx, file.url, file),
      (error: unknown) => !(error instanceof MediaTooLargeError)
    );
  } finally {
    globalThis.fetch = realFetch;
    globals.window = before;
  }
});

/** A player as far as `resumeNativePlayer` uses it. */
class Player extends EventTarget {
  currentSrc = '';

  currentTime = 12;

  paused: boolean;

  error: { code: number } | null = { code: 2 };

  loads = 0;

  plays = 0;

  constructor(public src: string, playing: boolean) {
    super();
    this.paused = !playing;
  }

  load() {
    this.loads += 1;
    this.currentTime = 0;
    this.error = null;
    // Starts on its own, as `autoplay` makes it.
    this.paused = false;
    queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
  }

  play() {
    this.plays += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }
}

test('a player whose file had to be fetched again plays on where it was', async () => {
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  const settle = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  try {
    const src = nativeMediaSrc(mx, 'mxc://example.org/film') as string;
    const playing = new Player(src, true);
    const asked = await answering([[503, { 'Retry-After': '0.01' }], [206]], async () => {
      assert.equal(await resumeNativePlayer(playing as unknown as HTMLMediaElement), true);
    });
    assert.equal(asked.length, 2);
    await settle();
    assert.equal(playing.loads, 1);
    assert.equal(playing.currentTime, 12);
    assert.equal(playing.paused, false);

    // One the user paused stays paused.
    const paused = new Player(src, false);
    await answering([[206]], async () => {
      assert.equal(await resumeNativePlayer(paused as unknown as HTMLMediaElement), true);
    });
    await settle();
    assert.equal(paused.currentTime, 12);
    assert.equal(paused.paused, true);

    // A file that cannot be had, another failure, or a file not the
    // backend's: the player fails as before.
    const gone = new Player(src, true);
    await answering([[404]], async () => {
      assert.equal(await resumeNativePlayer(gone as unknown as HTMLMediaElement), false);
    });
    assert.equal(gone.loads, 0);
    const broken = new Player(src, true);
    broken.error = { code: 3 };
    assert.equal(await resumeNativePlayer(broken as unknown as HTMLMediaElement), false);
    const elsewhere = new Player('blob:http://localhost/film', true);
    assert.equal(await resumeNativePlayer(elsewhere as unknown as HTMLMediaElement), false);
  } finally {
    globals.window = before;
  }
});

test('a file nobody waits for any more is not asked for again', async () => {
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  try {
    const controller = new AbortController();
    const asked = await answering(
      [[503, { 'Retry-After': '0.05' }], [503, { 'Retry-After': '0.05' }], [206]],
      async () => {
        const playable = nativePlayableSrc(
          mx,
          'mxc://example.org/film',
          undefined,
          controller.signal
        );
        // The viewer closes while the backend still fetches.
        setTimeout(() => controller.abort(), 20);
        await assert.rejects(playable);
      }
    );
    assert.equal(asked.length, 1);
  } finally {
    globals.window = before;
  }
});

/** A body of `chunks` pieces of `size` bytes, counting how many were read. */
const streamed = (chunks: number, size: number, headers: Record<string, string> = {}) => {
  const pulled = { count: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled.count === chunks) {
        controller.close();
        return;
      }
      pulled.count += 1;
      controller.enqueue(new Uint8Array(size).fill(pulled.count));
    },
  });
  return { response: new Response(body, { headers }), pulled };
};

test('a preview is read no further than its limit, whatever the file says of its size', async () => {
  // Small enough: read whole.
  const small = streamed(3, 100, { 'Content-Type': 'image/png' });
  const blob = await readWithin(small.response, 300);
  assert.equal(blob.size, 300);
  assert.equal(blob.type, 'image/png');

  // No length given: reading stops past the limit.
  const unsaid = streamed(1000, 100);
  await assert.rejects(readWithin(unsaid.response, 300), MediaTooLargeError);
  assert.ok(unsaid.pulled.count < 10, `read ${unsaid.pulled.count} pieces`);

  // A length that says less than the file is: the same.
  const understated = streamed(1000, 100, { 'Content-Length': '200' });
  await assert.rejects(readWithin(understated.response, 300), MediaTooLargeError);
  assert.ok(understated.pulled.count < 10, `read ${understated.pulled.count} pieces`);

  // A length over the limit: nothing is read.
  const stated = streamed(1000, 100, { 'Content-Length': '100000' });
  await assert.rejects(readWithin(stated.response, 300), MediaTooLargeError);
  assert.ok(stated.pulled.count <= 1, `read ${stated.pulled.count} pieces`);
});

test("the apps' backend is asked to read no more of a preview than its limit", async () => {
  // In a browser the address stays as it is.
  assert.equal(nativeWithin('https://example.org/file', 8), 'https://example.org/file');
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  try {
    const src = nativeDecryptingSrc(
      nativeMediaSrc(mx, 'mxc://example.org/sealed') as string,
      file
    ) as string;
    const limited = nativeWithin(src, 8_388_608);
    const url = new URL(limited);
    assert.equal(url.searchParams.get('within'), '8388608');
    assert.equal(url.searchParams.get('file'), new URL(src).searchParams.get('file'));
    // A file larger than that is refused, and not asked for in ranges.
    const asked = await answering([[413, { 'Dirac-Size': '9000000' }]], async () => {
      const response = await fetchNative(limited);
      assert.equal(response.status, MEDIA_TOO_LARGE);
    });
    assert.equal(asked.length, 1);
  } finally {
    globals.window = before;
  }
});

test("only the apps' backend is asked for what it keeps, or for a pack's picture", () => {
  const web = 'https://example.org/file?width=64';
  assert.equal(nativeKept(web), undefined);
  assert.equal(nativeFromPack(web), web);
  const before = globals.window;
  globals.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path, protocol) => `http://${protocol}.localhost/${path}`,
    },
  };
  try {
    const src = nativeMediaSrc(mx, 'mxc://example.org/smile') as string;
    assert.equal(new URL(nativeKept(src) as string).searchParams.get('kept'), 'true');
    assert.equal(new URL(nativeFromPack(src)).searchParams.get('pack'), 'true');
    assert.equal(nativeKept(web), undefined);
  } finally {
    globals.window = before;
  }
});
