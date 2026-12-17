import test from 'node:test';
import { inspectAnimatedImageBytes } from '../animatedImage';

test('malformed PNG and WebP lengths terminate without looping backwards', () => {
  for (const length of [0xfffffff4, 0xfffffff8, 0x80000000, 0xffffffff, 0, 1, 8]) {
    const png = new Uint8Array(20);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    new DataView(png.buffer).setUint32(8, length);
    png.set(new TextEncoder().encode('test'), 12);
    inspectAnimatedImageBytes(png);

    const webp = new Uint8Array(20);
    webp.set(new TextEncoder().encode('RIFF'), 0);
    webp.set(new TextEncoder().encode('WEBPtest'), 8);
    new DataView(webp.buffer).setUint32(16, length, true);
    inspectAnimatedImageBytes(webp);
  }
});
