// A proxy in front of the test homeserver that can hold or refuse file
// uploads. Playwright's routing does not see what the backend's shared
// workers fetch, so the suites that need an upload to stay under way sign in
// through this instead.

import http from 'node:http';

/**
 * Starts the gate in front of `upstream`, on a free port of the loopback
 * address. It serves no well-known file, so that accounts signed in through
 * it stay on it.
 *
 * `gate.mode` decides what happens to the next uploads: `'pass'` (the
 * default), `'hold'` (they wait until the mode changes to `'pass'`, or are
 * dropped by `gate.drop()`), or a status code to answer them with.
 */
export const uploadGate = async (upstream) => {
  const held = [];
  const gate = {
    url: '',
    mode: 'pass',
    /** How many uploads reached the gate. */
    seen: 0,
    /** How many uploads it let through to the homeserver. */
    passed: 0,
    /** Lets every held upload through and passes the next ones. */
    release() {
      gate.mode = 'pass';
      held.splice(0).forEach((held_) => held_.forward());
    },
    /** Cuts the connections of every held upload. */
    drop() {
      held.splice(0).forEach((held_) => held_.outgoing.destroy());
    },
    /** How many uploads are being held now. */
    get holding() {
      return held.filter((held_) => !held_.outgoing.destroyed).length;
    },
  };

  const server = http.createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    if (target.pathname.startsWith('/.well-known/')) {
      outgoing.writeHead(404, { 'access-control-allow-origin': '*' });
      outgoing.end();
      return;
    }
    const forward = () => {
      if (outgoing.destroyed) return;
      const request = http.request(
        target,
        { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        }
      );
      request.on('error', () => outgoing.destroy());
      incoming.pipe(request);
    };
    const upload = incoming.method === 'POST' && /\/media\/.*\/upload/.test(target.pathname);
    if (!upload) {
      forward();
      return;
    }
    gate.seen += 1;
    if (gate.mode === 'hold') {
      held.push({
        forward: () => {
          gate.passed += 1;
          forward();
        },
        outgoing,
      });
      return;
    }
    if (typeof gate.mode === 'number') {
      incoming.resume();
      outgoing.writeHead(gate.mode, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      outgoing.end(JSON.stringify({ errcode: 'M_TOO_LARGE', error: 'refused by the test gate' }));
      return;
    }
    gate.passed += 1;
    forward();
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  gate.url = `http://127.0.0.1:${server.address().port}`;
  gate.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return gate;
};
