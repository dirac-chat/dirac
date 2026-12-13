// Records what an X display shows while an app starts: from the moment its
// window is mapped, the window's pixels about every frame, read back from the
// X server itself (GetImage). That is everything the user sees, the window
// and the webview inside it, before and after the page paints, which a
// WebDriver screenshot (the page only) cannot show. Then judges each frame
// against the theme the start should show, and writes frame strips.
//
// The desktop suite runs under Xvfb without a window manager, so the app's
// window is a child of the root window. Only the few requests that takes are
// here, in the X protocol's own encoding (as `x11.mjs`).

import { createConnection } from 'node:net';
import { crc32, deflateSync } from 'node:zlib';
import { cookieFor, padded } from './x11.mjs';

/** The root window's background while recording: any pixel of it inside the
 * window is one the app has not drawn yet. */
const UNDRAWN = { r: 0xff, g: 0x00, b: 0xff };

const connect = async (display) => {
  const number = /^:(\d+)/.exec(display ?? '')?.[1];
  if (number === undefined) throw new Error(`no local X display in DISPLAY=${display}`);
  const socket = createConnection(`/tmp/.X11-unix/X${number}`);
  /** @type {Buffer[]} */
  const chunks = [];
  let have = 0;
  /** @type {Error | undefined} */
  let failed;
  /** @type {(() => void) | undefined} */
  let wake;
  socket.on('data', (chunk) => {
    chunks.push(/** @type {Buffer} */ (chunk));
    have += chunk.length;
    wake?.();
  });
  socket.on('error', (error) => {
    failed = error;
    wake?.();
  });
  socket.on('close', () => {
    failed ??= new Error('the X server closed the connection');
    wake?.();
  });
  /** @param {number} length */
  const take = async (length) => {
    while (have < length) {
      if (failed) throw failed;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        wake = () => resolve(undefined);
      });
      wake = undefined;
    }
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, have);
    chunks.length = 0;
    const rest = all.subarray(length);
    if (rest.length > 0) chunks.push(rest);
    have = rest.length;
    return all.subarray(0, length);
  };
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  const cookie = cookieFor(number);
  const authName = Buffer.from(cookie ? 'MIT-MAGIC-COOKIE-1' : '');
  const setup = Buffer.alloc(12);
  setup.write('l', 0);
  setup.writeUInt16LE(11, 2);
  setup.writeUInt16LE(authName.length, 6);
  setup.writeUInt16LE(cookie?.length ?? 0, 8);
  socket.write(Buffer.concat([setup, padded(authName), padded(cookie ?? Buffer.alloc(0))]));
  const head = await take(8);
  const info = await take(head.readUInt16LE(6) * 4);
  if (head[0] !== 1) throw new Error('the X server refused the connection');
  // The connection setup's reply, after its first eight bytes.
  const vendorLength = info.readUInt16LE(16);
  const formatCount = info[21];
  if (info[22] !== 0) throw new Error('the X server sends images most significant byte first');
  let at = 32 + vendorLength + ((4 - (vendorLength % 4)) % 4);
  /** @type {Map<number, number>} */
  const bitsPerPixel = new Map();
  for (let i = 0; i < formatCount; i += 1) {
    bitsPerPixel.set(info[at], info[at + 1]);
    at += 8;
  }
  const root = info.readUInt32LE(at);
  const rootDepth = info[at + 38];
  if (bitsPerPixel.get(rootDepth) !== 32) {
    throw new Error(`the root window has ${bitsPerPixel.get(rootDepth)} bits per pixel, not 32`);
  }

  /** Reads the next reply; an error reply throws, events are skipped. */
  const reply = async (what) => {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const first = await take(32);
      if (first[0] === 0) throw new Error(`${what}: X error ${first[1]}`);
      if (first[0] === 1) {
        const extra = first.readUInt32LE(4) * 4;
        // eslint-disable-next-line no-await-in-loop
        return extra > 0 ? Buffer.concat([first, await take(extra)]) : Buffer.from(first);
      }
    }
  };
  /** @param {number} opcode @param {number} data @param {Buffer} body */
  const request = (opcode, data, body) => {
    const head = Buffer.alloc(4);
    head[0] = opcode;
    head[1] = data;
    head.writeUInt16LE(1 + body.length / 4, 2);
    socket.write(Buffer.concat([head, body]));
  };
  const words = (...values) => {
    const body = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => body.writeUInt32LE(value >>> 0, i * 4));
    return body;
  };
  // GetInputFocus: its reply says the server has handled what came before.
  const roundTrip = (what) => {
    request(43, 0, Buffer.alloc(0));
    return reply(what);
  };

  return {
    root,
    close: () => socket.destroy(),
    /** Fills the root window with `pixel`. */
    async paintRoot(pixel) {
      request(2, 0, words(root, 0x2, pixel)); // ChangeWindowAttributes: background-pixel
      request(61, 0, words(root, 0, 0)); // ClearArea: all of it
      await roundTrip('painting the root window');
    },
    /** The mapped windows on the root window, bottom to top, with their places. */
    async topLevels() {
      request(15, 0, words(root)); // QueryTree
      const tree = await reply('QueryTree');
      const count = tree.readUInt16LE(16);
      const found = [];
      for (let i = 0; i < count; i += 1) {
        const id = tree.readUInt32LE(32 + i * 4);
        request(3, 0, words(id)); // GetWindowAttributes
        request(14, 0, words(id)); // GetGeometry
        // eslint-disable-next-line no-await-in-loop
        const attributes = await reply('GetWindowAttributes').catch(() => undefined);
        // eslint-disable-next-line no-await-in-loop
        const geometry = await reply('GetGeometry').catch(() => undefined);
        if (!attributes || !geometry) continue;
        if (attributes[26] !== 2) continue; // not viewable
        found.push({
          id,
          x: geometry.readInt16LE(12),
          y: geometry.readInt16LE(14),
          width: geometry.readUInt16LE(16),
          height: geometry.readUInt16LE(18),
        });
      }
      return found;
    },
    /** The screen's pixels in a rectangle, as B, G, R, X bytes per pixel. */
    async image(x, y, width, height) {
      const body = Buffer.alloc(16);
      body.writeUInt32LE(root, 0);
      body.writeInt16LE(x, 4);
      body.writeInt16LE(y, 6);
      body.writeUInt16LE(width, 8);
      body.writeUInt16LE(height, 10);
      body.writeUInt32LE(0xffffffff, 12);
      request(73, 2, body); // GetImage, ZPixmap
      const answer = await reply('GetImage');
      return answer.subarray(32, 32 + width * height * 4);
    },
  };
};

/**
 * A frame's pixels at every `step`-th row and column, as R, G, B bytes, and
 * how many of them are light, dark and not drawn yet.
 */
const takeFrame = (pixels, width, height, step) => {
  const columns = Math.floor(width / step);
  const rows = Math.floor(height / step);
  const rgb = Buffer.alloc(columns * rows * 3);
  let light = 0;
  let dark = 0;
  let undrawn = 0;
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const from = (row * step * width + column * step) * 4;
      const b = pixels[from];
      const g = pixels[from + 1];
      const r = pixels[from + 2];
      const to = (row * columns + column) * 3;
      rgb[to] = r;
      rgb[to + 1] = g;
      rgb[to + 2] = b;
      if (r === UNDRAWN.r && g === UNDRAWN.g && b === UNDRAWN.b) undrawn += 1;
      else if (0.2126 * r + 0.7152 * g + 0.0722 * b >= 128) light += 1;
      else dark += 1;
    }
  }
  return { width: columns, height: rows, rgb, light, dark, undrawn };
};

const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Starts recording, once no such window is left from before: waits for a
 * window at least `minWidth` by `minHeight` to be mapped (the app is started
 * after this returns), then reads it for `durationMs`. `done` resolves to the
 * frames, each with its time after the window was first seen.
 */
export const recordStart = async ({
  display = process.env.DISPLAY,
  durationMs = 3000,
  waitMs = 90_000,
  minWidth = 400,
  minHeight = 300,
  step = 4,
} = {}) => {
  const appWindows = async (server) =>
    (await server.topLevels()).filter((w) => w.width >= minWidth && w.height >= minHeight);
  const ready = async () => {
    const server = await connect(display);
    try {
      await server.paintRoot((UNDRAWN.r << 16) | (UNDRAWN.g << 8) | UNDRAWN.b);
      // The window of the app's last run can outlast its process's name in
      // the process list on a busy machine: it is not the start to record.
      const clearBy = Date.now() + waitMs;
      // eslint-disable-next-line no-await-in-loop
      while ((await appWindows(server)).length > 0) {
        if (Date.now() > clearBy) throw new Error(`a window was still mapped after ${waitMs} ms`);
        // eslint-disable-next-line no-await-in-loop
        await pause(20);
      }
      return server;
    } catch (error) {
      server.close();
      throw error;
    }
  };
  // Xvfb starts over when its last client leaves, as the app just may have,
  // and drops a connection made in that moment.
  const x = await ready().catch(async () => {
    await pause(1_000);
    return ready();
  });
  let stopped = false;
  const done = (async () => {
    try {
      const started = Date.now();
      let window;
      while (!window) {
        if (stopped) return undefined;
        if (Date.now() - started > waitMs) throw new Error(`no window was mapped in ${waitMs} ms`);
        // eslint-disable-next-line no-await-in-loop
        window = (await appWindows(x)).at(-1);
        // eslint-disable-next-line no-await-in-loop
        if (!window) await pause(2);
      }
      const mappedAt = Date.now();
      const frames = [];
      while (Date.now() - mappedAt < durationMs && !stopped) {
        const at = Date.now() - mappedAt;
        // eslint-disable-next-line no-await-in-loop
        const pixels = await x.image(window.x, window.y, window.width, window.height);
        frames.push({ t: at, ...takeFrame(pixels, window.width, window.height, step) });
      }
      return { mappedAfter: mappedAt - started, window, frames };
    } finally {
      x.close();
    }
  })();
  return {
    done,
    stop: () => {
      stopped = true;
    },
  };
};

/**
 * Each frame that is not in the theme `expected` ('dark' or 'light'): more
 * than `tolerance` of its drawn pixels on the other side of mid-gray. Text,
 * icons and controls stay well under that; a white or wrong-theme frame is
 * nearly all of it.
 */
export const wrongFrames = (recording, expected, tolerance = 0.25) =>
  recording.frames.filter((frame) => {
    const drawn = frame.light + frame.dark;
    if (drawn === 0) return false;
    return (expected === 'dark' ? frame.light : frame.dark) / drawn > tolerance;
  });

/** One line about a recording, for the suite's output. */
export const describeRecording = (recording, expected) => {
  const { frames } = recording;
  const wrong = wrongFrames(recording, expected);
  const undrawn = frames.filter((f) => f.undrawn > (f.light + f.dark + f.undrawn) / 2).length;
  const last = frames.at(-1)?.t ?? 0;
  const span = (list) => (list.length === 0 ? '' : ` (${list[0].t} to ${list.at(-1).t} ms)`);
  return (
    `${frames.length} frames over ${last} ms, window mapped ${recording.mappedAfter} ms after ` +
    `the start; ${wrong.length} not ${expected}${span(wrong)}, ${undrawn} not drawn yet`
  );
};

/** A PNG of `rgb`, `width` by `height` pixels, three bytes each. */
export const encodePng = (width, height, rgb) => {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    rgb.copy(raw, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/**
 * The frames on screen at 0, `everyMs`, 2 × `everyMs` ... ms after the window
 * was mapped, `count` of them, side by side in rows of `columns` on a
 * mid-gray ground, as a PNG. Also gives the time of each frame used.
 */
export const frameStrip = (recording, { everyMs = 100, count = 20, columns = 10 } = {}) => {
  const { frames } = recording;
  if (frames.length === 0) throw new Error('no frames');
  const picked = [];
  for (let i = 0; i < count; i += 1) {
    const at = i * everyMs;
    const shown = frames.filter((frame) => frame.t <= at).at(-1) ?? frames[0];
    picked.push(shown);
  }
  const { width, height } = frames[0];
  const gap = 6;
  const rows = Math.ceil(count / columns);
  const stripWidth = columns * width + (columns + 1) * gap;
  const stripHeight = rows * height + (rows + 1) * gap;
  const rgb = Buffer.alloc(stripWidth * stripHeight * 3, 0x80);
  picked.forEach((frame, i) => {
    const left = gap + (i % columns) * (width + gap);
    const top = gap + Math.floor(i / columns) * (height + gap);
    for (let row = 0; row < frame.height; row += 1) {
      frame.rgb.copy(
        rgb,
        ((top + row) * stripWidth + left) * 3,
        row * frame.width * 3,
        (row + 1) * frame.width * 3
      );
    }
  });
  return { png: encodePng(stripWidth, stripHeight, rgb), times: picked.map((frame) => frame.t) };
};
