// A homeserver's media, for the suites that count what is transferred: how it
// answers for a thumbnail is up to the suite, and it tells how much it sent.

import http from 'node:http';

const PART = 16 * 1024;

/**
 * `files` by media ID: `{ original, thumbnail, still, stopAt }`. `thumbnail`
 * is what comes for `animated=true`, `still` for `animated=false`; each is the
 * original when it is not given. With `stopAt` an answer pauses after so many
 * bytes until `go()`.
 */
export const startBannerServer = async (files) => {
  const asked = [];
  let waiting = [];
  let free = false;
  const server = http.createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'OPTIONS') {
      response.end();
      return;
    }
    const { pathname, searchParams } = new URL(request.url, 'http://media');
    const id = pathname.split('/').at(-1);
    const file = files[id];
    if (!file) {
      response.writeHead(404).end('{}');
      return;
    }
    const original = pathname.includes('/download/');
    const moving = searchParams.get('animated') === 'true';
    const picture = moving ? file.thumbnail : file.still;
    const body = (original ? undefined : picture) ?? file.original;
    let kind = moving ? 'thumbnail' : 'still';
    if (original) kind = 'original';
    const one = { id, kind, sent: 0, size: body.length, ended: undefined };
    asked.push(one);
    if (file.length !== false) response.setHeader('Content-Length', body.length);
    response.setHeader('Content-Type', file.type ?? 'application/octet-stream');
    response.on('close', () => {
      one.ended = response.writableFinished ? 'whole' : 'cut off';
    });
    let paused = false;
    const send = () => {
      while (one.sent < body.length) {
        if (response.destroyed) return;
        if (!free && !paused && file.stopAt !== undefined && one.sent >= file.stopAt) {
          paused = true;
          waiting.push(send);
          return;
        }
        const part = body.subarray(one.sent, one.sent + PART);
        one.sent += part.length;
        if (!response.write(part)) {
          response.once('drain', send);
          return;
        }
      }
      response.end();
    };
    send();
  });
  await new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    asked,
    /** What was asked for of one file, in short: `['thumbnail', 'original']`. */
    kinds: (id) => asked.filter((one) => one.id === id).map(({ kind }) => kind),
    /** Answers that come to their `stopAt` wait again. */
    hold: () => {
      free = false;
    },
    /** Lets every answer go on that waits, and none wait any more. */
    go: () => {
      free = true;
      const now = waiting;
      waiting = [];
      now.forEach((send) => send());
    },
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};
