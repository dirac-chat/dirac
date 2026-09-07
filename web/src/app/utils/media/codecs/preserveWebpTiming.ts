/* eslint-disable no-bitwise */
import { preservedFrameDuration } from '../packMediaPolicy';

// wasm-webp's encoder can guess the final frame's duration. Write the exact
// source durations after encoding, only when its frame sequence is unchanged.
export const preserveWebpTiming = (bytes: Uint8Array, durations: number[]): Uint8Array => {
  const output = new Uint8Array(bytes);
  const view = new DataView(output.buffer);
  const offsets: number[] = [];
  let offset = 12;
  while (offset + 8 <= output.length) {
    const size = view.getUint32(offset + 4, true);
    if (offset + 8 + size > output.length) throw new Error('Invalid encoded animation');
    if (String.fromCharCode(...output.subarray(offset, offset + 4)) === 'ANMF') {
      if (size < 16) throw new Error('Invalid encoded animation frame');
      offsets.push(offset + 8 + 12);
    }
    offset += 8 + size + (size % 2);
  }
  if (offsets.length !== durations.length)
    throw new Error('Encoder changed the animation frame sequence');
  offsets.forEach((position, index) => {
    const duration = preservedFrameDuration(durations[index]);
    output[position] = duration & 255;
    output[position + 1] = (duration >> 8) & 255;
    output[position + 2] = (duration >> 16) & 255;
  });
  return output;
};
