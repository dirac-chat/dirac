// Dirac's script in Element Call's frame (web/element-call/legacy-jwt.js), as
// a packaged app serves it: the desktop and Android suites check that the
// frame loads it before Element Call's module and that it offers a token
// request to an older call service, which has `/sfu/get` only, there. The
// service is a small one of the suite's own: it answers nothing at
// `/get_token` (a bare 404, without cross-origin headers, as an older
// service does) and gives a made-up token at `/sfu/get`.

import http from 'node:http';

export const FRAME_TOKEN = 'frame-check-token';

/**
 * Starts the service on 127.0.0.1:`port` (a free one by default) under `/svc`
 * and resolves once it listens, to `url`, `port`, `close` and `requests`:
 * each request in order, as `{ method, path, body }` (`body` for a POST,
 * parsed).
 */
export const startOldService = (port = 0) =>
  new Promise((resolve, reject) => {
    const requests = [];
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    const server = http.createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://x').pathname;
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        let body;
        if (request.method === 'POST') {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
        }
        requests.push({ method: request.method, path, body });
        if (path !== '/svc/sfu/get') {
          response.writeHead(404);
          response.end('404 page not found');
          return;
        }
        if (request.method === 'OPTIONS') {
          response.writeHead(204, cors);
          response.end();
          return;
        }
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ url: 'wss://sfu.example.invalid', jwt: FRAME_TOKEN }));
      });
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = typeof address === 'object' && address ? address.port : port;
      resolve({
        url: `http://127.0.0.1:${bound}/svc`,
        port: bound,
        requests,
        close: () => server.close(),
      });
    });
  });

/**
 * Runs in a page, given Element Call's frame window, or an element of its
 * document (as a Playwright locator passes it), and the service's address:
 * the frame's scripts in order, whether its `fetch` is wrapped, and what a
 * token request of the frame's own room, account and device at the
 * service's `/get_token` gave. Self-contained: the suites send its source.
 */
export async function probeFrame(inFrame, service) {
  const win = inFrame.ownerDocument ? inFrame.ownerDocument.defaultView : inFrame;
  const query = new win.URLSearchParams(win.location.search);
  const room = query.get('roomId');
  const user = query.get('userId');
  const device = query.get('deviceId');
  const scripts = Array.from(win.document.querySelectorAll('script[src]'), (script) =>
    script.getAttribute('src')
  );
  const wrapped = !Function.prototype.toString.call(win.fetch).includes('[native code]');
  const answer = await win
    .fetch(`${service}/get_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room_id: room,
        slot_id: 'm.call#ROOM',
        openid_token: {
          access_token: 'frame-check',
          token_type: 'Bearer',
          matrix_server_name: 'example.invalid',
          expires_in: 3600,
        },
        member: { id: 'frame-check', claimed_user_id: user, claimed_device_id: device },
      }),
    })
    .then(
      async (response) => (response.ok ? response.json() : { status: response.status }),
      (error) => ({ failed: String(error) })
    );
  return { scripts, wrapped, answer, room, device };
}

/** Checks what `probeFrame` found and what the service was asked. */
export const checkFrame = (assert, found, requests) => {
  assert.equal(found.scripts[0], './legacy-jwt.js', `the frame's scripts: ${found.scripts}`);
  assert.ok(found.scripts.length > 1, `the frame's scripts: ${found.scripts}`);
  assert.equal(found.wrapped, true, "the frame's fetch is Dirac's");
  assert.deepEqual(found.answer, { url: 'wss://sfu.example.invalid', jwt: FRAME_TOKEN });
  // The browser checks `/get_token` first (a preflight the service does not
  // answer, so no POST follows there), then the token goes to `/sfu/get` once.
  const legacy = requests.filter((each) => each.method === 'POST' && each.path === '/svc/sfu/get');
  assert.equal(legacy.length, 1, 'one POST at /sfu/get');
  const first = requests.findIndex((each) => each.path === '/svc/get_token');
  assert.ok(first >= 0 && first < requests.indexOf(legacy[0]), 'asked at /get_token first');
  assert.deepEqual(legacy[0].body, {
    room: found.room,
    openid_token: {
      access_token: 'frame-check',
      token_type: 'Bearer',
      matrix_server_name: 'example.invalid',
      expires_in: 3600,
    },
    device_id: found.device,
  });
};
