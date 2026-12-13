// A camera that films a QR code: Chromium's fake camera plays a file, and
// what is written there before the camera opens is what it sees.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WIDTH = 640;
const HEIGHT = 480;

/** The dark modules of a code a page shows, and the side of its square. */
export const shownCode = async (code) => {
  const [side, path] = await code.evaluate((svg) => [
    svg.viewBox.baseVal.width,
    svg.querySelector('path').getAttribute('d'),
  ]);
  const dark = [...path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(dark.length > 100, path);
  return { side, dark };
};

/**
 * The film, blank at first. `args` are for the Chromium that plays it;
 * `shoot` films dark squares at `dark` (module coordinates of a `side`
 * square), as a video of one frame.
 */
export const cameraFilm = () => {
  const file = join(mkdtempSync(join(tmpdir(), 'dirac-qr-')), 'camera.y4m');
  const shoot = ({ side, dark }) => {
    const scale = Math.floor(Math.min(WIDTH, HEIGHT) / (side + 4));
    const left = Math.floor((WIDTH - side * scale) / 2);
    const top = Math.floor((HEIGHT - side * scale) / 2);
    const luma = Buffer.alloc(WIDTH * HEIGHT, 235);
    dark.forEach(([x, y]) => {
      for (let row = 0; row < scale; row += 1) {
        const start = (top + y * scale + row) * WIDTH + left + x * scale;
        luma.fill(16, start, start + scale);
      }
    });
    const chroma = Buffer.alloc((WIDTH / 2) * (HEIGHT / 2), 128);
    writeFileSync(
      file,
      Buffer.concat([
        Buffer.from(`YUV4MPEG2 W${WIDTH} H${HEIGHT} F10:1 Ip A1:1 C420jpeg\nFRAME\n`),
        luma,
        chroma,
        chroma,
      ])
    );
  };
  shoot({ side: 1, dark: [] });
  return {
    shoot,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${file}`,
    ],
  };
};
