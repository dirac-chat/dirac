// Asks an X11 window to close, as a window manager's close button does: a
// WM_DELETE_WINDOW client message to the window. The desktop suite runs
// without a window manager, and its xdotool can only destroy a window.
// Only the few requests that takes are here.

import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';

/** The MIT-MAGIC-COOKIE-1 for display `number` in the Xauthority file, if any. */
export const cookieFor = (number) => {
  const file = process.env.XAUTHORITY;
  if (!file) return undefined;
  let data;
  try {
    data = readFileSync(file);
  } catch {
    return undefined;
  }
  let at = 0;
  const field = () => {
    const length = data.readUInt16BE(at);
    const value = data.subarray(at + 2, at + 2 + length);
    at += 2 + length;
    return value;
  };
  while (at + 2 <= data.length) {
    at += 2; // the address family
    field(); // the address
    const display = field().toString();
    const name = field().toString();
    const value = field();
    if ((display === number || display === '') && name === 'MIT-MAGIC-COOKIE-1') return value;
  }
  return undefined;
};

export const padded = (bytes) => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);

/** Sends `windowId` (a number) WM_DELETE_WINDOW on the display `DISPLAY` names. */
export const askWindowToClose = async (windowId, display = process.env.DISPLAY) => {
  const number = /^:(\d+)/.exec(display ?? '')?.[1];
  if (number === undefined) throw new Error(`no local X display in DISPLAY=${display}`);
  const socket = createConnection(`/tmp/.X11-unix/X${number}`);
  let received = Buffer.alloc(0);
  let waiting;
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, /** @type {Buffer} */ (chunk)]);
    waiting?.();
  });
  const take = (length) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (received.length < length) return;
        waiting = undefined;
        const taken = received.subarray(0, length);
        received = received.subarray(length);
        resolve(taken);
      };
      waiting = check;
      socket.once('error', reject);
      check();
    });

  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const cookie = cookieFor(number);
    const authName = Buffer.from(cookie ? 'MIT-MAGIC-COOKIE-1' : '');
    const setup = Buffer.alloc(12);
    setup.write('l', 0);
    setup.writeUInt16LE(11, 2);
    setup.writeUInt16LE(0, 4);
    setup.writeUInt16LE(authName.length, 6);
    setup.writeUInt16LE(cookie?.length ?? 0, 8);
    socket.write(Buffer.concat([setup, padded(authName), padded(cookie ?? Buffer.alloc(0))]));
    const head = await take(8);
    await take(head.readUInt16LE(6) * 4);
    if (head[0] !== 1) throw new Error('the X server refused the connection');

    const internAtom = async (name) => {
      const text = padded(Buffer.from(name));
      const request = Buffer.alloc(8);
      request[0] = 16; // InternAtom
      request.writeUInt16LE(2 + text.length / 4, 2);
      request.writeUInt16LE(name.length, 4);
      socket.write(Buffer.concat([request, text]));
      const reply = await take(32);
      if (reply[0] !== 1) throw new Error(`InternAtom ${name} failed`);
      return reply.readUInt32LE(8);
    };
    const protocols = await internAtom('WM_PROTOCOLS');
    const deleteWindow = await internAtom('WM_DELETE_WINDOW');

    const request = Buffer.alloc(44);
    request[0] = 25; // SendEvent, delivered to the window's own client
    request.writeUInt16LE(11, 2);
    request.writeUInt32LE(windowId, 4);
    request[12] = 33; // ClientMessage
    request[13] = 32; // format
    request.writeUInt32LE(windowId, 16);
    request.writeUInt32LE(protocols, 20);
    request.writeUInt32LE(deleteWindow, 24);
    socket.write(request);

    // GetInputFocus: its reply says the server has handled the request above.
    const roundTrip = Buffer.alloc(4);
    roundTrip[0] = 43;
    roundTrip.writeUInt16LE(1, 2);
    socket.write(roundTrip);
    const reply = await take(32);
    if (reply[0] !== 1) throw new Error(`SendEvent to window ${windowId} failed`);
  } finally {
    socket.destroy();
  }
};
