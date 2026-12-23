import assert from 'node:assert/strict';
import { TestContext, test } from 'node:test';
import { startOf } from './movingPicture';
import { BANNER_BYTES, BannerTooLargeError, lookIntoFile, readBanner } from './readBanner';

const MB = 1024 * 1024;
/** A GIF of two frames with `padding` bytes of comment between them. */
const movingGif = (padding: number) => {
  const frame = [0x2c, 0, 0, 0, 0, 3, 0, 1, 0, 0, 2, 2, 0x84, 0x51, 0];
  const comment = new Uint8Array(Math.ceil(padding / 256) * 256).fill(255);
  return new Uint8Array([
    ...Buffer.from('GIF89a'),
    ...[3, 0, 1, 0, 0x80, 0, 0, 255, 0, 0, 0, 0, 255],
    ...frame,
    ...[0x21, 0xfe],
    ...comment,
    0,
    ...frame,
    0x3b,
  ]);
};
const jpeg = (length: number) => {
  const bytes = new Uint8Array(length);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};

type Asked = { url: string; sent: number };
let asked: Asked[] = [];
let restore: (() => void) | undefined;
/** Stands in for `fetch`, and for the apps' `window`, until the test ends. */
const pretend = (context: TestContext, answer: typeof fetch, window?: unknown) => {
  asked = [];
  const page = globalThis as unknown as { window?: unknown };
  if (!restore) {
    const { fetch: realFetch } = globalThis;
    const realWindow = Object.getOwnPropertyDescriptor(page, 'window');
    restore = () => {
      globalThis.fetch = realFetch;
      if (realWindow) Object.defineProperty(page, 'window', realWindow);
      else delete page.window;
      restore = undefined;
    };
    context.after(() => restore?.());
  }
  globalThis.fetch = answer;
  if (window) page.window = window;
};

/** A homeserver that hands out `body` in parts and does not say how long it is. */
const homeserver = (context: TestContext, body: Uint8Array) =>
  pretend(context, async (url) => {
    const one: Asked = { url: String(url), sent: 0 };
    asked.push(one);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          const part = body.slice(one.sent, one.sent + 32 * 1024);
          one.sent += part.length;
          if (part.length) controller.enqueue(part);
          else controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    return new Response(stream);
  });
/** The apps' backend: it answers whole files, `within` a size, or their `head`. */
const backend = (context: TestContext, body: Uint8Array) =>
  pretend(
    context,
    async (url) => {
      const { searchParams } = new URL(String(url));
      const within = Number(searchParams.get('within') ?? Infinity);
      const head = searchParams.get('head');
      const answer = head === null ? body : body.slice(0, Number(head));
      const tooLarge = head === null && body.length > within;
      asked.push({ url: String(url), sent: tooLarge ? 0 : answer.length });
      return tooLarge ? new Response(null, { status: 413 }) : new Response(answer.slice());
    },
    {
      location: { origin: 'tauri://localhost' },
      __TAURI_INTERNALS__: { convertFileSrc: () => 'dirac-media://localhost/' },
    }
  );
const web = 'https://matrix.example/_matrix/client/v1/media/download/a.example/b';
const native = 'dirac-media://localhost/%40a%3Aa.example/download/a.example/b';

const reading = (whole: boolean) => {
  const frames: Blob[] = [];
  return {
    frames,
    token: null,
    signal: new AbortController().signal,
    whole,
    onFirst: (frame: Blob) => {
      frames.push(frame);
    },
  };
};
const isOneFrame = async (blob: Blob) => {
  const start = startOf(new Uint8Array(await blob.arrayBuffer()), true);
  assert.deepEqual([start.width, start.height, start.frames, start.moves], [3, 1, 1, false]);
};

test('in the browser a moving file shows its first frame and then all of it', async (context) => {
  homeserver(context, movingGif(3 * MB));
  const one = reading(true);
  const file = await readBanner(web, one);
  assert.equal(file.t, 'moving');
  assert.equal(one.frames.length, 1);
  await isOneFrame(one.frames[0]);
});

test('in the browser the transfer ends where it is decided', async (context) => {
  homeserver(context, movingGif(12 * MB));
  const large = reading(true);
  assert.equal((await readBanner(web, large)).t, 'given up');
  assert.equal(large.frames.length, 1, 'it has a still picture');
  assert.ok(asked[0].sent <= BANNER_BYTES + 64 * 1024, `${asked[0].sent}`);

  const calm = reading(false);
  assert.equal((await readBanner(web, calm)).t, 'given up');
  assert.equal(calm.frames.length, 1);
  assert.ok(asked[1].sent <= 64 * 1024, `${asked[1].sent}`);

  homeserver(context, jpeg(5 * MB));
  assert.equal(await lookIntoFile(web, reading(true)), undefined);
  assert.ok(asked[0].sent <= 64 * 1024, `${asked[0].sent}`);

  homeserver(context, jpeg(12 * MB));
  await assert.rejects(readBanner(web, reading(true)), BannerTooLargeError);
});

test('a picture of very many parts is read as fast as it comes', async (context) => {
  const text = Uint8Array.of(0, 0, 0, 0, ...Buffer.from('tEXt'), 1, 2, 3, 4);
  const parts = new Uint8Array(3 * MB);
  parts.set([137, 80, 78, 71, 13, 10, 26, 10]);
  for (let at = 8; at + 12 <= parts.length; at += 12) parts.set(text, at);
  homeserver(context, parts);
  const before = performance.now();
  const file = await readBanner(web, reading(true));
  assert.ok(performance.now() - before < 1500, `${performance.now() - before} ms`);
  assert.equal(file.t === 'still' && file.blob.size, parts.length);
});

test('a moving file whose first frame ends late still has it', async (context) => {
  // The first frame's data is most of the file, so that its end comes with the last part.
  const gif = movingGif(0);
  const frame = gif.indexOf(0x2c);
  const data = new Uint8Array(4096 * 256).fill(255);
  const body = Uint8Array.from([
    ...gif.subarray(0, frame + 11),
    ...data,
    ...gif.subarray(frame + 11),
  ]);
  homeserver(context, body);
  const one = reading(false);
  assert.equal((await readBanner(web, one)).t, 'given up');
  assert.equal(one.frames.length, 1);
  await isOneFrame(one.frames[0]);
});

test('the apps ask for the beginning of what is too large, and get its first frame', async (context) => {
  backend(context, movingGif(12 * MB));
  const large = reading(true);
  assert.equal((await readBanner(native, large)).t, 'given up');
  await isOneFrame(large.frames[0]);
  assert.deepEqual(
    asked.map(({ sent }) => sent),
    [0, 2 * MB]
  );
  const calm = reading(false);
  await readBanner(native, calm);
  await isOneFrame(calm.frames[0]);
  assert.match(asked[2].url, /within=2097152$/, 'less motion takes no more than a still one is');
});

test('the apps look at the beginning of a file before they ask for it', async (context) => {
  backend(context, jpeg(5 * MB));
  assert.equal(await lookIntoFile(native, reading(true)), undefined);
  assert.deepEqual(
    asked.map(({ url, sent }) => [new URL(url).search, sent]),
    [['?head=65536', 65536]]
  );
  const still = await readBanner(native, reading(false));
  assert.equal(still.t, 'still', 'a still one may be as large as a moving one');

  backend(context, movingGif(3 * MB));
  assert.equal((await lookIntoFile(native, reading(true)))?.t, 'moving');
  assert.equal(asked.length, 2);
});

test('the apps show the first frame of a file that is a while in coming', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const body = movingGif(3 * MB);
  backend(context, body);
  const answer = globalThis.fetch;
  let arrive = () => undefined as void;
  globalThis.fetch = async (url) => {
    if (String(url).includes('within=')) {
      await new Promise<void>((resolve) => {
        arrive = resolve;
      });
    }
    return answer(url);
  };
  const one = reading(true);
  const file = readBanner(native, one);
  await Promise.resolve();
  context.mock.timers.tick(1_900);
  assert.equal(asked.length, 0, 'one that comes soon is one request');
  context.mock.timers.tick(200);
  while (!one.frames.length) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  await isOneFrame(one.frames[0]);
  assert.deepEqual(
    asked.map(({ url }) => new URL(url).search),
    ['?head=524288']
  );
  arrive();
  assert.equal((await file).t, 'moving');
});

test('a refusal is told', async (context) => {
  pretend(context, async () => new Response('{}', { status: 404 }));
  await assert.rejects(readBanner(web, reading(true)), { status: 404 });
});
