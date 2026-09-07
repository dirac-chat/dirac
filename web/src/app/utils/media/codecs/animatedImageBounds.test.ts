import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Run the actual parser out-of-process: an infinite synchronous loop would
// defeat node:test's own timeout and hang the entire regression suite.
test('malformed PNG and WebP lengths cannot move the inspector backwards', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import { inspectAnimatedImageBytes } from ${JSON.stringify(
      new URL('../animatedImage.ts', import.meta.url).href
    )};
    for (const length of [0xfffffff4, 0xfffffff8, 0x80000000, 0xffffffff, 0, 1, 8]) {
      const png = new Uint8Array(20);
      png.set([137,80,78,71,13,10,26,10]);
      new DataView(png.buffer).setUint32(8, length);
      png.set(new TextEncoder().encode('test'), 12);
      inspectAnimatedImageBytes(png);
      const webp = new Uint8Array(20);
      webp.set(new TextEncoder().encode('RIFF'), 0);
      webp.set(new TextEncoder().encode('WEBPtest'), 8);
      new DataView(webp.buffer).setUint32(16, length, true);
      inspectAnimatedImageBytes(webp);
    }
    console.log('returned');
  `,
    ],
    { encoding: 'utf8', timeout: 5000 }
  );
  assert.equal(result.error, undefined, `Inspector did not terminate: ${result.error}`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /returned/);
});
