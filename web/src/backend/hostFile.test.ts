import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_PART, HostFile, hostFileUrl, inPage, isHostFile, withType } from './hostFile';

const URL_OF = 'http://dirac-media.localhost/share/7d1e';

/** The backend's share route, over `bytes`, recording each range asked for. */
const serve = (bytes: Uint8Array) => {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), URL_OF);
    const range = new Headers(init?.headers).get('Range');
    asked.push(range ?? 'whole');
    const match = range && /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) return new Response(null, { status: 413 });
    const [start, end] = [Number(match[1]), Number(match[2])];
    // The backend answers no more than one part.
    const last = Math.min(end, start + HOST_PART - 1, bytes.length - 1);
    return new Response(bytes.slice(start, last + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${last}/${bytes.length}` },
    });
  }) as typeof fetch;
  return {
    asked,
    restore: () => {
      globalThis.fetch = original;
    },
  };
};

const pattern = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 7) % 251);

test('a shared file holds none of its bytes and reads them from the host a part at a time', async () => {
  const size = 2 * HOST_PART + 1000;
  const bytes = pattern(size);
  const host = serve(bytes);
  try {
    const file = new HostFile('7d1e', URL_OF, 'holiday.mp4', 'video/mp4', size);
    assert.ok(file instanceof File);
    assert.equal(file.size, size);
    assert.equal(file.name, 'holiday.mp4');
    assert.equal(file.type, 'video/mp4');
    // Nothing is read until something asks for the bytes.
    assert.deepEqual(host.asked, []);

    const read = new Uint8Array(await file.arrayBuffer());
    assert.deepEqual(read, bytes);
    // Never the whole file in one answer: parts no larger than the host gives.
    assert.deepEqual(host.asked, [
      `bytes=0-${HOST_PART - 1}`,
      `bytes=${HOST_PART}-${2 * HOST_PART - 1}`,
      `bytes=${2 * HOST_PART}-${size - 1}`,
    ]);
  } finally {
    host.restore();
  }
});

test('a slice of a shared file reads only its own range', async () => {
  const bytes = pattern(5000);
  const host = serve(bytes);
  try {
    const file = new HostFile('7d1e', URL_OF, 'scan.heic', 'image/heic', bytes.length);
    const head = file.slice(0, 64);
    assert.equal(head.size, 64);
    assert.deepEqual(new Uint8Array(await head.arrayBuffer()), bytes.slice(0, 64));
    const tail = file.slice(-100);
    assert.equal(tail.size, 100);
    assert.deepEqual(
      new Uint8Array(await tail.slice(10, 20).arrayBuffer()),
      bytes.slice(4910, 4920)
    );
    assert.deepEqual(host.asked, ['bytes=0-63', 'bytes=4910-4919']);
    // A slice is not the copy: it is not handed over by ID, nor shown by URL.
    assert.ok(isHostFile(head) && !head.whole);
    assert.equal(hostFileUrl(head), undefined);
    assert.equal(hostFileUrl(file), URL_OF);
    assert.equal(hostFileUrl(new Blob(['x'])), undefined);
  } finally {
    host.restore();
  }
});

test('a shared file streams, reads as text, and goes into the page only when asked', async () => {
  const bytes = new TextEncoder().encode('shared notes');
  const host = serve(bytes);
  try {
    const file = new HostFile('7d1e', URL_OF, 'notes.txt', 'text/plain', bytes.length);
    assert.equal(await file.text(), 'shared notes');
    assert.equal(await new Response(file.stream()).text(), 'shared notes');
    const held = await inPage(file);
    assert.ok(!isHostFile(held));
    assert.equal(await held.text(), 'shared notes');
    const plain = new Blob(['mine']);
    assert.equal(await inPage(plain), plain);

    const retyped = withType(file, 'application/octet-stream');
    assert.ok(isHostFile(retyped) && retyped.whole);
    assert.equal(retyped.type, 'application/octet-stream');
    assert.equal(retyped.size, bytes.length);
  } finally {
    host.restore();
  }
});

test('a shared file whose copy is gone says so', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('gone', { status: 404 })) as typeof fetch;
  try {
    const file = new HostFile('7d1e', URL_OF, 'holiday.mp4', 'video/mp4', 10);
    await assert.rejects(file.arrayBuffer(), /gone: share it again/);
  } finally {
    globalThis.fetch = original;
  }
});
