// A proxy in front of a test homeserver that can make it refuse a session
// the way a homeserver ends one, for suites that watch the app react:
// `gate.mode` is 'pass' (the homeserver as it is), 'refuseToken' (every
// request with an access token is answered as for a device signed out
// elsewhere), 'refuseRefresh' (the access token has run out, and the
// refresh token is refused, as delegated authentication refuses one), or
// 'expireToken' (the access token has run out: a soft logout),
// 'profileUnavailable' (the profile endpoint fails while everything else works),
// 'refuseRefreshOnce' (a valid refresh token is refused once), or
// 'renew' (set by `gate.expire()`: every access token handed out so far has
// run out, and only what a renewal gives from then on is taken; with
// `gate.expireAfter`, a pattern, as soon as a request whose path it matches
// was answered).
// With `strictRefresh`, every login asks for a refresh token, as a
// homeserver that always hands one out gives it, and each is taken once: from the moment the
// homeserver carried a renewal out it is refused (counted in `gate.refused`),
// whether or not the answer arrived, as some homeservers have it.
// `gate.hold` keeps the answers to renewals back until it resolves;
// `gate.renewed` counts those carried out, and `gate.taken` the requests
// let through with the last token one gave.
// With `refreshTokens`, a login's answer carries a refresh token also where
// the homeserver hands out none (Synapse does, when asked); with
// `noRefreshTokens` it carries none, whatever the homeserver hands out.
// With `gate.takesNothing`, nothing sent to a room gets through, nor an
// upload: the gate answers as one whose homeserver is away.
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
 * @param {{ refreshTokens?: boolean, noRefreshTokens?: boolean, renewable?: boolean, strictRefresh?: boolean }} [options]
 */
export const tokenGate = async (
  upstream,
  { refreshTokens = false, noRefreshTokens = false, renewable = false, strictRefresh = false } = {}
) => {
  const gate = {
    mode: 'pass',
    seen: /** @type {string[]} */ ([]),
    times: /** @type {number[]} */ ([]),
    url: '',
    hold: /** @type {Promise<void> | undefined} */ (undefined),
    renewed: 0,
    refused: 0,
    taken: 0,
    expire: () => {},
    expireAfter: /** @type {RegExp | undefined} */ (undefined),
    takesNothing: false,
    close: () => {},
  };
  const spent = new Set();
  let fresh;
  gate.expire = () => {
    gate.mode = 'renew';
    gate.taken = 0;
    fresh = undefined;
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
      if (
        incoming.method !== 'OPTIONS' &&
        gate.takesNothing &&
        /\/(send\/m\.|redact\/|upload$)/.test(target.pathname)
      ) {
        json(outgoing, 502, {});
        return;
      }
      if (incoming.method !== 'OPTIONS' && gate.mode === 'expireToken' && authorized) {
        json(outgoing, 401, unknownToken(true));
        return;
      }
      if (
        incoming.method !== 'OPTIONS' &&
        gate.mode === 'renew' &&
        authorized &&
        incoming.headers.authorization !== `Bearer ${fresh}`
      ) {
        json(outgoing, 401, unknownToken(true));
        return;
      }
      if (gate.mode === 'renew' && authorized) gate.taken += 1;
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
        const asked = strictRefresh && !refresh;
        const sent = asked ? JSON.stringify({ ...JSON.parse(body), refresh_token: true }) : body;
        const spending = refresh && strictRefresh ? JSON.parse(body).refresh_token : undefined;
        if (spent.has(spending)) {
          gate.refused += 1;
          json(outgoing, 401, unknownToken(false));
          return;
        }
        const response = await fetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: sent,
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
        if (response.ok && refresh) {
          if (spending) spent.add(spending);
          fresh = answer.access_token;
          gate.renewed += 1;
          await gate.hold;
        }
        json(outgoing, response.status, answer);
        return;
      }
      const request = http.request(
        target,
        { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
        (response) => {
          if (gate.expireAfter?.test(target.pathname)) {
            gate.expireAfter = undefined;
            gate.expire();
          }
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
