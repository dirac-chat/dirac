// Pictures for the suites, drawn from numbers: a suite says which color
// stands where, and finds it again in what the app shows or uploads.

import { encodePng } from './x11Frames.mjs';

/** A PNG in which `colorAt(x, y)`, both from 0 to 1, gives each pixel's `[red, green, blue]`. */
export const drawnPicture = (width, height, colorAt) => {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels.set(colorAt((x + 0.5) / width, (y + 0.5) / height), (y * width + x) * 3);
    }
  }
  return encodePng(width, height, pixels);
};
