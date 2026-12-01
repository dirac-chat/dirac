import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchNative,
  isNativeMediaAddress,
  mayRetryOutsideWebview,
  nativeDecryptingSrc,
  nativeMediaSrc,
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
});
