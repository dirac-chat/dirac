import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';

/**
 * A homeserver at a phone's distance: passes every request on after half of
 * `delay` milliseconds and its answer back after the other half, and keeps
 * when each came and went. With `tls` (a certificate for `localhost` and its
 * key) it speaks HTTP/2 over TLS, as a homeserver on the internet does.
 * `cutConnections` leaves the connections there are open but dead, as a
 * phone's are after it slept or changed networks: nothing sent over them
 * arrives or is answered, while a new connection works. `hold` answers
 * nothing for that many milliseconds, as a homeserver under load.
 *
 * @param {{
 *   homeserver: string,
 *   delay?: number,
 *   tls?: { cert: Buffer, key: Buffer },
 * }} options
 */
export const startSlowProxy = ({ homeserver, delay = 60, tls }) =>
  new Promise((resolve, reject) => {
    const upstream = new URL(homeserver);
    const requests = [];
    /** @type {Set<{ outside: net.Socket, inside: net.Socket }>} */
    const links = new Set();
    let own = '';
    let heldUntil = 0;
    const later = (run) => setTimeout(run, Math.max(delay / 2, heldUntil - Date.now()));
    const answer = (request, response) => {
      const entry = { at: Date.now(), method: request.method, path: request.url ?? '/' };
      requests.push(entry);
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        later(() => {
          const onward = http.request(
            {
              host: upstream.hostname,
              port: upstream.port,
              method: request.method,
              path: request.url,
              headers: {
                ...Object.fromEntries(
                  Object.entries(request.headers).filter(([name]) => !name.startsWith(':'))
                ),
                host: upstream.host,
              },
            },
            (reply) => {
              const parts = [];
              reply.on('data', (chunk) => parts.push(chunk));
              reply.on('end', () => {
                let body = Buffer.concat(parts);
                const headers = { ...reply.headers };
                // HTTP/2 has none of these.
                ['transfer-encoding', 'connection', 'keep-alive'].forEach((name) => {
                  delete headers[name];
                });
                // Discovery and the login answer name the homeserver's own
                // address: the app must stay with this one.
                if (/\/\.well-known\/matrix\/client|\/login$/.test(entry.path.split('?')[0])) {
                  try {
                    const json = JSON.parse(body.toString());
                    if (json['m.homeserver']) json['m.homeserver'] = { base_url: own };
                    if (json.well_known) json.well_known['m.homeserver'] = { base_url: own };
                    body = Buffer.from(JSON.stringify(json));
                  } catch {
                    // Not JSON: passed on as it is.
                  }
                }
                headers['content-length'] = String(body.length);
                entry.status = reply.statusCode;
                entry.size = body.length;
                later(() => {
                  entry.done = Date.now();
                  response.writeHead(reply.statusCode, headers).end(body);
                });
              });
            }
          );
          response.on('close', () => onward.destroy());
          onward.on('error', () => {
            if (!response.headersSent) response.writeHead(502);
            response.end();
          });
          onward.end(Buffer.concat(chunks));
        });
      });
    };
    const server = tls
      ? http2.createSecureServer({ ...tls, allowHTTP1: true }, answer)
      : http.createServer(answer);
    // A phone's connections live on between two pushes.
    if ('keepAliveTimeout' in server) server.keepAliveTimeout = 600_000;
    server.on('error', reject);
    // The connections themselves end here, so that one can go dead below
    // TLS and HTTP/2: not even a ping is answered then.
    const front = net.createServer((outside) => {
      const address = server.address();
      const inside = net.connect(
        typeof address === 'object' && address ? address.port : 0,
        '127.0.0.1'
      );
      const link = { outside, inside };
      links.add(link);
      [outside, inside].forEach((socket) => socket.on('error', () => {}));
      outside.on('close', () => {
        links.delete(link);
        inside.destroy();
      });
      inside.on('close', () => {
        if (links.has(link)) outside.destroy();
      });
      outside.pipe(inside);
      inside.pipe(outside);
    });
    front.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      front.listen(0, '127.0.0.1', () => {
        const address = front.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        own = tls ? `https://localhost:${port}` : `http://127.0.0.1:${port}`;
        resolve({
          port,
          url: own,
          requests,
          hold: (ms) => {
            heldUntil = Date.now() + ms;
          },
          cutConnections: () => {
            const cut = links.size;
            links.forEach((link) => {
              const { outside, inside } = link;
              links.delete(link);
              outside.unpipe(inside);
              inside.unpipe(outside);
              // What still comes is taken and lost.
              outside.resume();
              inside.destroy();
            });
            return cut;
          },
          close: () => {
            front.close();
            server.close();
            links.forEach(({ outside }) => outside.destroy());
          },
        });
      });
    });
  });
