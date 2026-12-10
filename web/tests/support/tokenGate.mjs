// A proxy in front of a test homeserver that can make it refuse a session
// the way a homeserver ends one, for suites that watch the app react:
// `gate.mode` is 'pass' (the homeserver as it is), 'refuseToken' (every
// request with an access token is answered as for a device signed out
// elsewhere), 'refuseRefresh' (the access token has run out, and the
// refresh token is refused, as delegated authentication refuses one), or
// 'expireToken' (the access token has run out: a soft logout),
// 'profileUnavailable' (the profile endpoint fails while everything else works),
// or 'refuseRefreshOnce' (a valid refresh token is refused once).
// With `refreshTokens`, a login's answer carries a refresh token also where
// the homeserver hands out none (Synapse does, when asked); with
// `noRefreshTokens` it carries none, whatever the homeserver hands out.
// `gate.seen` lists every request's method and path, and `gate.times` when
// each came (milliseconds since the epoch).
import http from 'node:http';
import { once } from 'node:events';

const json = (outgoing, status, body) => {
  outgoing.writeHead(status, {
    'access-control-allow-origin': '*',
    'content-type': 'application/json',
  });
  outgoing.end(JSON.stringify(body));
};

const unknownToken = (softLogout) => ({
  errcode: 'M_UNKNOWN_TOKEN',
  error: softLogout ? 'Access token has expired' : 'Unknown access token',
  soft_logout: softLogout,
});

/**
 * @param {string} upstream
 * @param {{ refreshTokens?: boolean, noRefreshTokens?: boolean, renewable?: boolean }} [options]
 */
export const tokenGate = async (
  upstream,
  { refreshTokens = false, noRefreshTokens = false, renewable = false } = {}
) => {
  const gate = {
    mode: 'pass',
    seen: /** @type {string[]} */ ([]),
    times: /** @type {number[]} */ ([]),
    url: '',
    close: () => {},
  };
  // The fixture can renew the login even where the upstream does not issue
  // refresh tokens. The access token stays valid upstream throughout.
  let retainedAccess;
  let refreshRefused = false;
  const server = http.createServer(async (incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    gate.seen.push(`${incoming.method} ${target.pathname}`);
    gate.times.push(Date.now());
    try {
      if (target.pathname.startsWith('/.well-known/')) {
        outgoing.writeHead(404, { 'access-control-allow-origin': '*' }).end();
        return;
      }
      const authorized = !!incoming.headers.authorization;
      const refresh = /\/_matrix\/client\/[^/]+\/refresh$/.test(target.pathname);
      if (
        incoming.method !== 'OPTIONS' &&
        gate.mode === 'profileUnavailable' &&
        target.pathname.includes('/profile/')
      ) {
        json(outgoing, 503, { errcode: 'M_UNAVAILABLE', error: 'Profile unavailable' });
        return;
      }
      if (incoming.method !== 'OPTIONS' && gate.mode === 'refuseRefreshOnce') {
        if (refresh) {
          if (!refreshRefused) {
            refreshRefused = true;
            json(outgoing, 401, unknownToken(false));
          } else {
            gate.mode = 'pass';
            json(outgoing, 200, { access_token: retainedAccess });
          }
          return;
        }
        if (authorized) {
          json(outgoing, 401, unknownToken(true));
          return;
        }
      }
      if (incoming.method !== 'OPTIONS' && gate.mode === 'refuseToken' && (authorized || refresh)) {
        json(outgoing, 401, unknownToken(false));
        return;
      }
      if (incoming.method !== 'OPTIONS' && gate.mode === 'expireToken' && authorized) {
        json(outgoing, 401, unknownToken(true));
        return;
      }
      if (incoming.method !== 'OPTIONS' && gate.mode === 'refuseRefresh') {
        if (refresh) {
          json(outgoing, 401, unknownToken(false));
          return;
        }
        if (authorized) {
          // A token that ran out; asked about once the refresh failed, the
          // homeserver no longer knows it.
          const whoami = /\/account\/whoami$/.test(target.pathname);
          json(outgoing, 401, unknownToken(!whoami));
          return;
        }
      }
      if (
        incoming.method === 'POST' &&
        (/\/_matrix\/client\/[^/]+\/login$/.test(target.pathname) || refresh)
      ) {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        if (refresh && body.includes('gate-refresh-')) {
          // The gate's own refresh tokens, which the homeserver does not
          // know: refused, and the access token stays as it is.
          json(outgoing, 401, unknownToken(false));
          return;
        }
        const response = await fetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        const answer = await response.json();
        // The app stays on the gate, whatever the homeserver calls itself.
        delete answer.well_known;
        if (response.ok && renewable && !refresh) {
          retainedAccess = answer.access_token;
          answer.refresh_token = 'test-renewable-session';
          answer.expires_in_ms = 60 * 60_000;
        }
        if (response.ok && noRefreshTokens && !refresh) {
          // The access token stays good for as long as the homeserver said.
          delete answer.refresh_token;
          delete answer.expires_in_ms;
        }
        if (response.ok && refreshTokens && !refresh && !answer.refresh_token) {
          answer.refresh_token = `gate-refresh-${Date.now()}`;
          answer.expires_in_ms = 60 * 60_000;
        }
        json(outgoing, response.status, answer);
        return;
      }
      const request = http.request(
        target,
        { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        }
      );
      request.on('error', () => outgoing.destroy());
      outgoing.once('close', () => request.destroy());
      incoming.pipe(request);
    } catch (error) {
      outgoing.destroy(error);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  gate.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  gate.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return gate;
};
