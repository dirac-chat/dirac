// The files of the media suites, written here so that their sizes, lengths and
// faults are known, and a homeserver that has them, answers late, refuses or
// loses them.

import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { encodePng } from './png.mjs';

const HOMESERVER = 'https://matrix.example.org';
const HARBOR = '!harbor:example.org';
const ADA = '@ada:example.org';

/** A picture of `width` by `height`, dark on the left and light on the right. */
export const picture = (width, height, [red, green, blue] = [40, 120, 200]) =>
  encodePng(width, height, (x) =>
    x < width / 2 ? [red, green, blue] : [255 - red, 255 - green, 255 - blue]
  );

/** A tone of `seconds`, as an uncompressed WAV file. */
export const sound = (seconds, rate = 8000) => {
  const count = Math.round(seconds * rate);
  const file = Buffer.alloc(44 + count);
  file.write('RIFF', 0);
  file.writeUInt32LE(36 + count, 4);
  file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(rate, 28);
  file.writeUInt16LE(1, 32);
  file.writeUInt16LE(8, 34);
  file.write('data', 36);
  file.writeUInt32LE(count, 40);
  for (let at = 0; at < count; at += 1) file[44 + at] = 128 + Math.round(20 * Math.sin(at / 3));
  return file;
};

/**
 * What the page's browser records in `seconds`: a film of a moving square, or
 * only its tone. As every recording of a browser, the file does not say how
 * long it is.
 *
 * @param {import('playwright-core').Page} page
 */
export const recording = async (
  page,
  { width = 320, height = 180, seconds = 1, onlySound = false } = {}
) => {
  const encoded = await page.evaluate(
    async ({ w, h, ms, tone }) => {
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const heard = audio.createMediaStreamDestination();
      oscillator.connect(heard);
      oscillator.start();
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const context = canvas.getContext('2d');
      let at = 0;
      const draw = () => {
        context.fillStyle = '#246';
        context.fillRect(0, 0, w, h);
        context.fillStyle = '#fc4';
        context.fillRect(at % w, h / 3, h / 3, h / 3);
        at += 6;
      };
      draw();
      const timer = setInterval(draw, 40);
      const tracks = [
        ...heard.stream.getAudioTracks(),
        ...(tone ? [] : canvas.captureStream(25).getVideoTracks()),
      ];
      const recorder = new MediaRecorder(new MediaStream(tracks), {
        mimeType: tone ? 'audio/webm' : 'video/webm;codecs=vp8,opus',
      });
      const parts = [];
      recorder.ondataavailable = ({ data }) => parts.push(data);
      const ended = new Promise((resolve) => {
        recorder.onstop = resolve;
      });
      recorder.start();
      await new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
      recorder.stop();
      await ended;
      clearInterval(timer);
      await audio.close();
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
      let text = '';
      for (let from = 0; from < bytes.length; from += 0x8000) {
        text += String.fromCharCode(...bytes.subarray(from, from + 0x8000));
      }
      return btoa(text);
    },
    { w: width, h: height, ms: seconds * 1000, tone: onlySound }
  );
  return Buffer.from(encoded, 'base64');
};

/**
 * A PDF whose pages say their number, each `width` by `height` points.
 * `locked` asks for a password that nobody has, and `damaged` is the number of
 * a page that says nothing of itself.
 */
export const pdf = (
  pages,
  { width = 612, height = 792, locked = false, damaged = undefined } = {}
) => {
  const objects = [];
  const kids = Array.from({ length: pages }, (_, index) => `${4 + index * 2} 0 R`).join(' ');
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let index = 0; index < pages; index += 1) {
    const text =
      `0.1 0.2 0.4 rg ${width * 0.1} ${height * 0.8} ${width * 0.3} ${height * 0.05} re f ` +
      `BT /F1 ${width / 12} Tf ${width * 0.1} ${height * 0.5} Td (Page ${index + 1}) Tj ET`;
    objects.push(
      index + 1 === damaged
        ? '(nothing)'
        : `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
            `/Contents ${5 + index * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`
    );
    objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  if (locked) {
    const key = '00'.repeat(32);
    objects.push(`<< /Filter /Standard /V 1 /R 2 /O <${key}> /U <${key}> /P -4 >>`);
  }
  let file = '%PDF-1.4\n';
  const places = objects.map((object, index) => {
    const at = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const table = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  places.forEach((at) => {
    file += `${String(at).padStart(10, '0')} 00000 n \n`;
  });
  const lock = locked ? ` /Encrypt ${objects.length} 0 R /ID [<00> <00>]` : '';
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${lock} >>\n`;
  file += `startxref\n${table}\n%%EOF\n`;
  return Buffer.from(file, 'latin1');
};

/**
 * Gives the page what reads its PDFs, which the app has beside it and the
 * harness pages do not.
 *
 * @param {import('playwright-core').Page} page
 */
export const servePdfReader = async (page) => {
  const reader = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
  await page.route('**/pdf.worker.min.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: readFileSync(new URL('legacy/build/pdf.worker.min.mjs', reader)),
    })
  );
  await page.route('**/pdfjs/**', (route) => {
    const [, file] = new URL(route.request().url()).pathname.split('/pdfjs/');
    return route.fulfill({ body: readFileSync(new URL(file, reader)) });
  });
};

const unpadded = (bytes) => bytes.toString('base64').replace(/=+$/, '');

/** A file encrypted as a client encrypts an attachment, and the `file` that opens it. */
export const sealed = (bytes, url) => {
  const key = randomBytes(32);
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const hidden = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    bytes: hidden,
    file: {
      v: 'v2',
      url,
      key: {
        kty: 'oct',
        alg: 'A256CTR',
        ext: true,
        key_ops: ['encrypt', 'decrypt'],
        k: key.toString('base64url'),
      },
      iv: unpadded(iv),
      hashes: { sha256: unpadded(createHash('sha256').update(hidden).digest()) },
    },
  };
};

/**
 * The homeserver's media, by name. `asked` lists the names it was asked for,
 * thumbnails with their size. A file it does not have is a 404.
 *
 * @param {import('playwright-core').Page} page
 */
export const mediaServer = async (page) => {
  const files = new Map();
  const asked = [];
  const held = new Map();
  await page.route(`${HOMESERVER}/_matrix/client/v1/media/**`, async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const parts = pathname.split('/');
    const name = parts.at(-1);
    const thumbnail = parts.includes('thumbnail');
    asked.push(
      thumbnail ? `${name} ${searchParams.get('width')}x${searchParams.get('height')}` : name
    );
    await held.get(name)?.promise;
    const found = files.get(name);
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (found === 'lost') await route.abort('connectionfailed').catch(() => undefined);
    else if (!found || found.status) {
      await route
        .fulfill({
          status: found?.status ?? 404,
          headers,
          json: { errcode: found?.errcode ?? 'M_NOT_FOUND', error: 'Not here' },
        })
        .catch(() => undefined);
    } else {
      const body = (thumbnail && found.thumbnail) || found.bytes;
      await route
        .fulfill({ status: 200, headers, contentType: found.type, body })
        .catch(() => undefined);
    }
  });
  return {
    asked,
    /** Gives the file `name` from now on; `thumbnail` in place of reduced copies of it. */
    has: (name, bytes, type = 'image/png', thumbnail = undefined) =>
      files.set(name, { bytes, type, thumbnail }),
    /** Answers `name` with an error. */
    refuses: (name, status, errcode) => files.set(name, { status, errcode }),
    /** Loses the connection at every request for `name`. */
    loses: (name) => files.set(name, 'lost'),
    /** Leaves requests for `name` without an answer until the returned function is called. */
    holds: (name) => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      held.set(name, { promise });
      return () => {
        held.delete(name);
        release();
      };
    },
  };
};

/** The address of a file of the homeserver. */
export const mxc = (name) => `mxc://example.org/${name}`;

/** A message of Ada's in Harbor Plans with this content. */
export const message = (id, content, fields = {}) => ({
  id: `$${id}`,
  sender: ADA,
  body: { t: 'message', eventType: 'm.room.message', content },
  ...fields,
});

/** The content of a picture message for the file `name`. */
export const pictureContent = (name, info = {}, fields = {}) => ({
  msgtype: 'm.image',
  body: `${name}.png`,
  url: mxc(name),
  info: { mimetype: 'image/png', ...info },
  ...fields,
});

/** Puts messages into Harbor Plans, one after another. */
export const say = async (view, ...messages) => {
  for (const one of messages) {
    // eslint-disable-next-line no-await-in-loop
    await view.world('push', HARBOR, one);
  }
};

/** The row of a message in the timeline, by the ID given to `message`. */
export const rowOf = (view, id) => view.timeline.locator(`[data-message-id="$${id}"]`);
