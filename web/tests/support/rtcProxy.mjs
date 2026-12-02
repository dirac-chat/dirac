// A small proxy in front of a test homeserver that offers one JWT service as
// the homeserver's only call transport, for the suites that make calls: none
// of the test homeservers offers one itself. Everything else is passed on.

import http from 'node:http';

/**
 * Starts the proxy on `port` and resolves once it listens, to something to
 * close it with. `focus` is the JWT service's address.
 */
export const startRtcProxy = ({ homeserver, focus, port }) =>
  new Promise((resolve, reject) => {
    const upstream = new URL(homeserver);
    const transports = [{ type: 'livekit', livekit_service_url: focus }];
    const server = http.createServer((request, response) => {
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
      // Sign-in reads the homeserver's address from here: it stays the
      // proxy's, and the old way of finding a JWT service finds ours too.
      if (path.startsWith('/.well-known/matrix/client')) {
        answer({
          'm.homeserver': { base_url: `http://127.0.0.1:${port}` },
          'org.matrix.msc4143.rtc_foci': transports,
        });
        return;
      }
      if (path.startsWith('/_matrix/client/v1/rtc/transports')) {
        answer({ transports });
        return;
      }
      if (path.startsWith('/_matrix/client/unstable/org.matrix.msc4143/rtc/transports')) {
        answer({ rtc_transports: transports });
        return;
      }
      const forward = http.request(
        {
          host: upstream.hostname,
          port: upstream.port,
          method: request.method,
          path,
          headers: { ...request.headers, host: upstream.host },
        },
        (reply) => {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        }
      );
      forward.on('error', () => {
        response.writeHead(502);
        response.end();
      });
      request.pipe(forward);
    });
    server.on('error', reject);
    // Closing ends the connections still open too: an app keeps a sync
    // request open, and the suite would never exit.
    const close = () => {
      server.close();
      server.closeAllConnections();
    };
    server.listen(port, '127.0.0.1', () => resolve({ close }));
  });
