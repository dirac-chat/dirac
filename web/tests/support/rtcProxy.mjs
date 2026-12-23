// A small proxy in front of a test homeserver that offers one JWT service as
// the homeserver's only call transport, for the suites that make calls: of
// the test homeservers only Synapse offers one itself, and its service turns
// the test accounts away. Everything else is passed on.

import http from 'node:http';
import net from 'node:net';

/**
 * Starts the proxy on `port` and resolves once it listens, to `close` and
 * `refuseTokens`. `focus` is the JWT service's address. With `frontJwt` the
 * proxy offers itself as the JWT service (under `/jwt`) and passes requests
 * on, so that `refuseTokens(n)` can turn down the next `n` token requests as
 * a flaky JWT service does, and `jwtRequests` lists the POSTs it passed on,
 * in order, as `{ path, device }` (the device the body names, as
 * `device_id` or `member.claimed_device_id`). With `sfuPath` too, the call's
 * media server is under that path of the proxy, as one shares an address
 * with other services (`/livekit/sfu`): the token answers name it there, and
 * `sfuRequests` lists the paths asked of it. `holdSync(true)` keeps new
 * sync requests open without forwarding them. The Android suite observes
 * their cancellation via `heldSyncCount()` and restart via `syncCount()`;
 * `heldSyncTimes()` says when a held request last came and last ended, and
 * lists each one's times. `limitMembers(ms, retryAfterMs)` answers every
 * request for a room's member list with 429 for `ms`, and `delayMembers(ms)`
 * passes each on only after `ms`; `membersRequests` lists those requests, as `{ at, limited }`, and `toDevice` the to-device messages
 * sent, as `{ at, users }` (who they went to). `passed` lists every other
 * request it passed on but the syncs, as `{ at, method, path, status, took }`,
 * the last two once it was answered.
 */
export const startRtcProxy = ({ homeserver, focus, port, frontJwt = false, sfuPath = '' }) =>
  new Promise((resolve, reject) => {
    const upstream = new URL(homeserver);
    const jwt = focus ? new URL(focus) : undefined;
    let boundPort = port;
    const transports = () => [
      {
        type: 'livekit',
        livekit_service_url: frontJwt ? `http://127.0.0.1:${boundPort}/jwt` : focus,
      },
    ];
    let refusals = 0;
    const jwtRequests = [];
    const sfuRequests = [];
    /** @type {URL | undefined} */
    let sfu;
    /** A token answer, with the media server it names under `sfuPath`. */
    const underPath = (body) => {
      let answered;
      try {
        answered = JSON.parse(body.toString('utf8'));
      } catch {
        return body;
      }
      if (typeof answered.url !== 'string') return body;
      sfu = new URL(answered.url);
      return Buffer.from(
        JSON.stringify({ ...answered, url: `ws://127.0.0.1:${boundPort}${sfuPath}` })
      );
    };
    let holdSync = false;
    const heldSync = new Set();
    let syncRequests = 0;
    let heldSyncCame = 0;
    let heldSyncEnded = 0;
    const heldSyncLog = [];
    let membersLimit = { until: 0, retryAfterMs: 0 };
    let membersDelay = 0;
    const membersRequests = [];
    const toDevice = [];
    const passed = [];
    const server = http.createServer(async (request, response) => {
      const path = request.url ?? '/';
      const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      };
      const answer = (body) => {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      // Sign-in must keep the proxy address. Without a test focus, the
      // homeserver still supplies the rest of the discovery document.
      if (path.startsWith('/.well-known/matrix/client')) {
        const discovery = focus
          ? undefined
          : await fetch(new URL('/.well-known/matrix/client', upstream), {
              signal: AbortSignal.timeout(10_000),
            })
              .then((reply) => (reply.ok ? reply.json() : undefined))
              .catch(() => undefined);
        answer({
          ...discovery,
          'm.homeserver': {
            ...discovery?.['m.homeserver'],
            base_url: `http://127.0.0.1:${boundPort}`,
          },
          ...(focus ? { 'org.matrix.msc4143.rtc_foci': transports() } : {}),
        });
        return;
      }
      if (focus && path.startsWith('/_matrix/client/v1/rtc/transports')) {
        answer({ rtc_transports: transports() });
        return;
      }
      if (jwt && frontJwt && (path === '/jwt' || path.startsWith('/jwt/'))) {
        if (request.method === 'POST' && refusals > 0) {
          refusals -= 1;
          response.writeHead(401, { ...cors, 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ errcode: 'M_UNAUTHORIZED', error: 'refused by the test' }));
          return;
        }
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        await new Promise((done) => {
          request.on('end', done);
        });
        const body = Buffer.concat(chunks);
        if (request.method === 'POST') {
          let device;
          try {
            const read = JSON.parse(body.toString('utf8'));
            device = read.device_id ?? read.member?.claimed_device_id;
          } catch {
            device = undefined;
          }
          jwtRequests.push({ path: path.slice('/jwt'.length), device });
        }
        const forJwt = http.request(
          {
            host: jwt.hostname,
            port: jwt.port,
            method: request.method,
            path: path.slice('/jwt'.length) || '/',
            headers: { ...request.headers, host: jwt.host },
          },
          (reply) => {
            // The service answers for cross-origin requests itself.
            if (!sfuPath) {
              response.writeHead(reply.statusCode ?? 502, reply.headers);
              reply.pipe(response);
              return;
            }
            const answered = [];
            reply.on('data', (chunk) => answered.push(chunk));
            reply.on('end', () => {
              const named = underPath(Buffer.concat(answered));
              const headers = { ...reply.headers, 'content-length': String(named.length) };
              delete headers['transfer-encoding'];
              response.writeHead(reply.statusCode ?? 502, headers);
              response.end(named);
            });
          }
        );
        forJwt.on('error', () => {
          response.writeHead(502, cors);
          response.end();
        });
        forJwt.end(body);
        return;
      }
      if (sfu && path.startsWith(`${sfuPath}/`)) {
        sfuRequests.push(path.split('?')[0]);
        const forSfu = http.request(
          {
            host: sfu.hostname,
            port: sfu.port,
            method: request.method,
            path: path.slice(sfuPath.length),
            headers: { ...request.headers, host: sfu.host },
          },
          (reply) => {
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(response);
          }
        );
        forSfu.on('error', () => {
          response.writeHead(502, cors);
          response.end();
        });
        request.pipe(forSfu);
        return;
      }
      if (focus && path.startsWith('/_matrix/client/unstable/org.matrix.msc4143/rtc/transports')) {
        answer({ rtc_transports: transports() });
        return;
      }
      if (request.method === 'POST' && path.split('?')[0].endsWith('/sync')) {
        syncRequests += 1;
        if (holdSync) {
          request.resume();
          heldSync.add(response);
          heldSyncCame = Date.now();
          heldSyncLog.push({ came: heldSyncCame });
          const logged = heldSyncLog[heldSyncLog.length - 1];
          response.once('close', () => {
            heldSync.delete(response);
            heldSyncEnded = Date.now();
            logged.ended = heldSyncEnded;
          });
          return;
        }
      }
      if (request.method === 'GET' && /\/rooms\/[^/]+\/members(\?|$)/.test(path)) {
        const at = Date.now();
        const limited = at < membersLimit.until;
        membersRequests.push({ at, limited });
        if (limited) {
          response.writeHead(429, { ...cors, 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              errcode: 'M_LIMIT_EXCEEDED',
              error: 'refused by the test',
              retry_after_ms: membersLimit.retryAfterMs,
            })
          );
          return;
        }
        if (membersDelay > 0) {
          await new Promise((done) => {
            setTimeout(done, membersDelay);
          });
        }
      }
      if (request.method === 'PUT' && path.includes('/sendToDevice/')) {
        const at = Date.now();
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
          const { messages = {} } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          toDevice.push({ at, users: Object.keys(messages) });
        });
      }
      const [pathOnly] = path.split('?');
      const logged = { at: Date.now(), method: request.method, path: pathOnly };
      if (request.method !== 'OPTIONS' && !pathOnly.endsWith('/sync')) passed.push(logged);
      const forward = http.request(
        {
          host: upstream.hostname,
          port: upstream.port,
          method: request.method,
          path,
          headers: { ...request.headers, host: upstream.host },
        },
        (reply) => {
          Object.assign(logged, { status: reply.statusCode, took: Date.now() - logged.at });
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        }
      );
      response.once('close', () => {
        // A canceled long poll must release the homeserver's sync connection
        // before the app can start another poll on it.
        if (!response.writableFinished) forward.destroy();
      });
      forward.on('error', () => {
        if (response.destroyed) return;
        response.writeHead(502);
        response.end();
      });
      request.pipe(forward);
    });
    // The media server's signaling, a WebSocket.
    const signaling = new Set();
    server.on('upgrade', (request, socket, head) => {
      const path = request.url ?? '/';
      if (!sfu || !path.startsWith(`${sfuPath}/`)) {
        socket.destroy();
        return;
      }
      sfuRequests.push(path.split('?')[0]);
      const forSfu = net.connect(Number(sfu.port), sfu.hostname, () => {
        const headers = { ...request.headers, host: sfu?.host };
        const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
        forSfu.write(`GET ${path.slice(sfuPath.length)} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
        forSfu.write(head);
        socket.pipe(forSfu).pipe(socket);
      });
      signaling.add(socket);
      socket.on('close', () => {
        signaling.delete(socket);
        forSfu.destroy();
      });
      socket.on('error', () => forSfu.destroy());
      forSfu.on('error', () => socket.destroy());
      forSfu.on('close', () => socket.destroy());
    });
    server.on('error', reject);
    // Closing ends the connections still open too: an app keeps a sync
    // request open, and the suite would never exit.
    const close = () => {
      server.close();
      server.closeAllConnections();
      signaling.forEach((socket) => socket.destroy());
    };
    const refuseTokens = (count) => {
      refusals = count;
    };
    const limitMembers = (ms, retryAfterMs) => {
      membersLimit = { until: Date.now() + ms, retryAfterMs };
    };
    /** How many of the refusals asked for are still to come. */
    const refusalsLeft = () => refusals;
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        close();
        reject(new Error('the proxy did not bind a TCP port'));
        return;
      }
      boundPort = address.port;
      resolve({
        port: boundPort,
        close,
        refuseTokens,
        refusalsLeft,
        jwtRequests,
        sfuRequests,
        limitMembers,
        delayMembers: (ms) => {
          membersDelay = ms;
        },
        membersRequests,
        toDevice,
        passed,
        holdSync: (hold) => {
          holdSync = hold;
        },
        heldSyncCount: () => heldSync.size,
        heldSyncTimes: () => ({ came: heldSyncCame, ended: heldSyncEnded, log: heldSyncLog }),
        syncCount: () => syncRequests,
      });
    });
  });
