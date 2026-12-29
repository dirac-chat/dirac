// A proxy in front of a homeserver that misbehaves the way a slow,
// rate-limiting homeserver does, for suites that check how the app takes it:
// answers late, refuses with 429 or 502, cuts the connection, or refuses a
// valid access token now and then. It can also act as an authentication
// service that delegates to MAS does: access tokens that run out after a few
// seconds, and an access token that stops working the moment its refresh
// token is used.
//
// `proxy.faults` is read for every request and can be changed while a suite
// runs:
//   delayMs: [min, max]    every matching answer is held this long (random)
//   delayShare             the share of matching requests that are held (1)
//   tooManyShare           the share answered 429 M_LIMIT_EXCEEDED
//   overloadShare          the share answered 429 M_UNKNOWN "Server is
//                          unavailable", as an overloaded proxy in front of a
//                          homeserver answers
//   forbiddenShare         the share answered 403 M_FORBIDDEN, a refusal for
//                          good
//   badGatewayShare        the share answered 502
//   brokenShare            the share answered 500 M_UNKNOWN, as a homeserver
//                          that fails at the request itself does
//   lostAnswerShare        the share the homeserver takes and answers, whose
//                          answer never arrives: the connection is cut
//   unavailableShare       the share answered 503, as a proxy whose
//                          homeserver is down answers, with the CORS header
//                          a browser needs to read it (without it, a
//                          browser sees a failed connection)
//   turnedAwayShare        the share answered 503 as by a proxy that takes no
//                          requests for a homeserver that is busy: also the
//                          browser's own question whether it may ask
//                          (`OPTIONS`), and without the header a browser needs
//                          to read it
//   retryAfter             the seconds an `unavailableShare` or
//                          `turnedAwayShare` asks to wait (none)
//   resetShare             the share whose connection is cut
//   unknownTokenShare      the share of requests with a token answered 401
//   truncateShare          the share of answers (200 only) cut short to
//                          `truncateTo` bytes (40) but ended cleanly, with a
//                          Content-Length to match, as a proxy that passes
//                          an upstream cut on as the end of the file does
//   repeatShare            the share of the room list's syncs that is answered
//                          at once with the position it was asked with and
//                          nothing new, as Synapse does for an open
//                          invitation while an older write is not done
//   paths                  a RegExp the request path must match (all)
//   spareRefresh           leave the refresh request alone (true)
// `proxy.tokens` emulates MAS: `{ lifetimeMs, revokeOnRefresh }`. A token is
// refused (401 M_UNKNOWN_TOKEN, "Token is not active") once it is older than
// `lifetimeMs`, counted from the answer that handed it out, or once the
// refresh token handed out with it was used. Tokens the proxy did not see
// handed out are left alone. `proxy.drop()` cuts every connection open now,
// as a homeserver that goes down does. `proxy.revoke()` makes every token handed out
// so far stop working at once, whatever `proxy.tokens` says. `proxy.renewable()`
// tells whether a refresh token was handed out, so that a session can be renewed.
//
// With `askRefresh`, every login asks the homeserver for a refresh token, as
// a homeserver that always hands one out (MAS does) would give it.
//
// It serves no well-known file unless `wellKnown` is set, so that an account
// signed in through it stays on it.
//
// `proxy.log` lists `{ at, method, path, status, ms, fault, token }` for
// every request (no query strings, `token` is a short tag of the token).
//
// Run alone: `node faultProxy.mjs <upstream> <port> [faults.json]`; the file
// is read again whenever it changes, and the log goes to standard output.
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync, watchFile } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const json = (outgoing, status, body, extra = {}) => {
  if (outgoing.headersSent || outgoing.destroyed) return;
  outgoing.writeHead(status, {
    'access-control-allow-origin': '*',
    'content-type': 'application/json',
    ...extra,
  });
  outgoing.end(JSON.stringify(body));
};

const tag = (token) =>
  token ? createHash('sha256').update(token).digest('hex').slice(0, 6) : undefined;

const bearer = (headers) => {
  const value = headers.authorization;
  return value?.startsWith('Bearer ') ? value.slice(7) : undefined;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {string} upstream
 * @param {{ port?: number, faults?: object, tokens?: object, onLog?: (entry: object) => void, wellKnown?: boolean, askRefresh?: boolean }} [options]
 */
export const faultProxy = async (
  upstream,
  { port = 0, faults = {}, tokens, onLog, wellKnown = false, askRefresh = false } = {}
) => {
  const proxy = {
    faults,
    tokens,
    log: /** @type {object[]} */ ([]),
    url: '',
    close: () => undefined,
    revoke: () => undefined,
    drop: () => undefined,
    renewable: () => false,
  };
  // access token -> { issued, refreshToken }, refresh token -> access token
  const issued = new Map();
  const byRefresh = new Map();
  const revoked = new Set();
  proxy.renewable = () => byRefresh.size > 0;
  const agent = new http.Agent({ keepAlive: true });

  const record = (entry) => {
    proxy.log.push(entry);
    onLog?.(entry);
  };

  const learn = (body, at) => {
    if (!body?.access_token) return;
    issued.set(body.access_token, { issued: at, refreshToken: body.refresh_token });
    if (body.refresh_token) byRefresh.set(body.refresh_token, body.access_token);
  };

  const refused = (token, now) => {
    if (!token) return false;
    if (revoked.has(token)) return true;
    if (!proxy.tokens) return false;
    const known = issued.get(token);
    if (!known) return false;
    return proxy.tokens.lifetimeMs !== undefined && now - known.issued > proxy.tokens.lifetimeMs;
  };

  const server = http.createServer(async (incoming, outgoing) => {
    const started = Date.now();
    const target = new URL(incoming.url, upstream);
    const path = target.pathname;
    const token = bearer(incoming.headers);
    const entry = {
      at: new Date(started).toISOString(),
      method: incoming.method,
      path,
      token: tag(token),
    };
    const done = (status, fault) => record({ ...entry, status, fault, ms: Date.now() - started });
    if (!wellKnown && path.startsWith('/.well-known/')) {
      json(outgoing, 404, { errcode: 'M_NOT_FOUND', error: 'Not served by the fault proxy' });
      return done(404, 'well-known');
    }
    const f = proxy.faults ?? {};
    const isRefresh = /\/_matrix\/client\/[^/]+\/refresh$/.test(path);
    const preflight = incoming.method === 'OPTIONS';
    const named =
      (!f.paths || new RegExp(f.paths).test(path)) && !(isRefresh && f.spareRefresh !== false);
    const matches = !preflight && named;
    const asked = f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {};
    const roll = (share) => matches && share > 0 && Math.random() < share;

    if (roll(f.delayShare ?? 1) && f.delayMs) {
      const [min, max] = f.delayMs;
      await sleep(min + Math.random() * (max - min));
      if (outgoing.destroyed) return done(0, 'gone');
    }
    if (roll(f.resetShare)) {
      incoming.socket.destroy();
      return done(0, 'reset');
    }
    if (roll(f.tooManyShare)) {
      json(
        outgoing,
        429,
        { errcode: 'M_LIMIT_EXCEEDED', error: 'Too Many Requests', retry_after_ms: 500 },
        { 'retry-after': '1' }
      );
      return done(429, 'limit');
    }
    if (roll(f.overloadShare)) {
      json(outgoing, 429, { errcode: 'M_UNKNOWN', error: 'Server is unavailable' });
      return done(429, 'overload');
    }
    if (roll(f.forbiddenShare)) {
      json(outgoing, 403, { errcode: 'M_FORBIDDEN', error: 'You may not send this here' });
      return done(403, 'forbidden');
    }
    if (named && f.turnedAwayShare > 0 && Math.random() < f.turnedAwayShare) {
      if (!outgoing.headersSent) {
        outgoing.writeHead(503, { 'content-type': 'text/plain', ...asked });
        outgoing.end('no available server');
      }
      return done(503, 'turned-away');
    }
    if (roll(f.unavailableShare)) {
      if (!outgoing.headersSent) {
        outgoing.writeHead(503, {
          'content-type': 'text/plain',
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'retry-after',
          ...asked,
        });
        outgoing.end('no available server');
      }
      return done(503, 'unavailable');
    }
    if (roll(f.badGatewayShare)) {
      if (!outgoing.headersSent) {
        outgoing.writeHead(502, { 'content-type': 'text/html' });
        outgoing.end('<html><body>502 Bad Gateway</body></html>');
      }
      return done(502, 'bad-gateway');
    }
    if (roll(f.brokenShare)) {
      json(outgoing, 500, { errcode: 'M_UNKNOWN', error: 'Internal server error' });
      return done(500, 'broken');
    }
    if (token && (roll(f.unknownTokenShare) || (!preflight && refused(token, started)))) {
      json(outgoing, 401, {
        errcode: 'M_UNKNOWN_TOKEN',
        error: 'Token is not active',
        soft_logout: false,
      });
      return done(
        401,
        revoked.has(token) ? 'revoked' : refused(token, started) ? 'expired' : 'spurious'
      );
    }

    // The refresh token in a refresh request, to revoke its access token
    // once the refresh goes through.
    const chunks = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk);
    } catch {
      // The page went away with the request half sent.
      return done(0, 'gone');
    }
    let body = Buffer.concat(chunks);
    const pos = target.searchParams.get('pos');
    if (pos && /_msc3575\/sync$/.test(path) && roll(f.repeatShare)) {
      if (JSON.parse(body.toString()).conn_id === 'room-list') {
        json(outgoing, 200, { pos, lists: {}, rooms: {} });
        return done(200, 'repeated');
      }
    }
    const headers = { ...incoming.headers, host: target.host };
    if (askRefresh && !preflight && /\/_matrix\/client\/[^/]+\/login$/.test(path)) {
      try {
        const login = JSON.parse(body.toString());
        if (login.type) {
          body = Buffer.from(JSON.stringify({ ...login, refresh_token: true }));
          headers['content-length'] = String(body.length);
        }
      } catch {
        // Not JSON: passed on as it is.
      }
    }
    let usedRefresh;
    if (isRefresh && !preflight) {
      try {
        usedRefresh = JSON.parse(body.toString()).refresh_token;
      } catch {
        // Not JSON: passed on as it is.
      }
    }
    const learns = !preflight && (isRefresh || /\/_matrix\/client\/[^/]+\/login$/.test(path));
    const truncates = roll(f.truncateShare);
    const losesAnswer = roll(f.lostAnswerShare);

    const request = http.request(
      target,
      { agent, method: incoming.method, headers },
      (response) => {
        if (losesAnswer) {
          response.resume();
          response.on('end', () => {
            incoming.socket.destroy();
            done(0, 'lost-answer');
          });
          return;
        }
        if (truncates && response.statusCode === 200) {
          const parts = [];
          response.on('data', (part) => parts.push(part));
          response.on('end', () => {
            const cut = Buffer.concat(parts).subarray(0, f.truncateTo ?? 40);
            const headers = { ...response.headers, 'content-length': String(cut.length) };
            delete headers['transfer-encoding'];
            outgoing.writeHead(200, headers);
            outgoing.end(cut);
            done(200, 'truncated');
          });
          return;
        }
        if (!learns || response.statusCode !== 200) {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
          response.on('end', () => done(response.statusCode));
          return;
        }
        const parts = [];
        response.on('data', (part) => parts.push(part));
        response.on('end', () => {
          const answer = Buffer.concat(parts);
          try {
            const parsed = JSON.parse(answer.toString());
            if (usedRefresh && proxy.tokens?.revokeOnRefresh) {
              const old = byRefresh.get(usedRefresh);
              if (old) revoked.add(old);
            }
            learn(parsed, Date.now());
          } catch {
            // Not JSON: nothing to learn.
          }
          outgoing.writeHead(response.statusCode, response.headers);
          outgoing.end(answer);
          done(response.statusCode, isRefresh ? 'refresh' : undefined);
        });
      }
    );
    request.on('error', () => {
      outgoing.destroy();
      done(0, 'upstream-error');
    });
    outgoing.on('close', () => request.destroy());
    request.end(body);
  });
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  proxy.drop = () => sockets.forEach((socket) => socket.destroy());
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fault proxy has no TCP address');
  proxy.url = `http://127.0.0.1:${address.port}`;
  proxy.revoke = () => {
    for (const token of issued.keys()) revoked.add(token);
  };
  proxy.close = () => {
    server.closeAllConnections();
    server.close();
    agent.destroy();
  };
  return proxy;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [upstream, port, file] = process.argv.slice(2);
  const read = () => (file ? JSON.parse(readFileSync(file, 'utf8')) : {});
  const config = read();
  const proxy = await faultProxy(upstream, {
    port: Number(port),
    faults: config.faults ?? {},
    tokens: config.tokens,
    wellKnown: config.wellKnown,
    onLog: (entry) => console.log(JSON.stringify(entry)),
  });
  if (file)
    watchFile(file, { interval: 500 }, () => {
      try {
        const next = read();
        proxy.faults = next.faults ?? {};
        proxy.tokens = next.tokens;
        console.log(JSON.stringify({ config: next }));
      } catch (error) {
        console.log(JSON.stringify({ configError: String(error) }));
      }
    });
  console.log(JSON.stringify({ listening: proxy.url, upstream }));
}
