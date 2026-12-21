// A proxy in front of the test homeserver that can fail the encryption sync
// at one position for good, as Continuwuity's sliding sync does at times
// after a join: every request at that position is answered with a server
// error, and requests at any other position, or none, pass.

import http from 'node:http';

/** The sliding sync endpoint. */
const SYNC = /\/org\.matrix\.simplified_msc3575\/sync$/;

/**
 * Starts the gate in front of `upstream`, on a free port of the loopback
 * address. It serves no well-known file, so that accounts signed in through
 * it stay on it. Meant for one account. An optional `refuseRequest` can
 * answer a particular request with a 503 and the message it returns, or with
 * the status and error it returns, or drop its connection (`'drop'`).
 * `waitForRequest` can hold a selected request before it reaches the server,
 * and `waitForEncryptionAnswer` an answer of the encryption sync, which
 * carries the message keys, before it reaches the app.
 *
 * @param {string} upstream
 * @param {{
 *   refuseRequest?: (method: string | undefined, url: URL) =>
 *     string | { status: number, errcode: string, error: string } | undefined,
 *   waitForRequest?: (method: string | undefined, url: URL) => Promise<void> | undefined,
 *   waitForRoomSync?: () => Promise<void> | undefined,
 *   waitForEncryptionAnswer?: (body: any) => Promise<void> | undefined,
 *   mapRoomSync?: (body: any) => any,
 * }} [options]
 */
export const syncGate = async (
  upstream,
  { refuseRequest, waitForRequest, waitForRoomSync, waitForEncryptionAnswer, mapRoomSync } = {}
) => {
  /** Encryption sync requests on their way, with their position. */
  const inFlight = new Set();
  const gate = {
    url: '',
    /** The position the gate fails, once `stall` was called. */
    stuckAt: /** @type {string | null | undefined} */ (undefined),
    /** Requests it failed at that position. */
    refused: 0,
    /** Encryption sync requests without a position since `stall`. */
    fresh: 0,
    /**
     * Fails the encryption sync at its current position from now on: the
     * request on its way is answered with the error at once, and so is every
     * later one at that position.
     */
    stall() {
      // The newest request on its way carries the client's position: an
      // older one still open is one it gave up.
      const newest = [...inFlight].pop();
      gate.stuckAt = newest ? newest.pos : gate.nextPos;
      inFlight.forEach((entry) => entry.fail());
    },
    /** Lets every request through again. */
    release() {
      gate.stuckAt = undefined;
    },
    /** The position the last answer gave the encryption sync. */
    nextPos: /** @type {string | null} */ (null),
  };

  const refuse = (outgoing) => {
    gate.refused += 1;
    outgoing.writeHead(500, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    });
    outgoing.end(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'Internal server error' }));
  };

  const server = http.createServer(async (incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    if (target.pathname.startsWith('/.well-known/')) {
      outgoing.writeHead(404, { 'access-control-allow-origin': '*' });
      outgoing.end();
      return;
    }
    const refusal =
      incoming.method === 'OPTIONS' ? undefined : refuseRequest?.(incoming.method, target);
    if (refusal === 'drop') {
      incoming.socket.destroy();
      return;
    }
    if (refusal) {
      const { status, ...said } =
        typeof refusal === 'string'
          ? { status: 503, errcode: 'M_UNKNOWN', error: refusal }
          : refusal;
      outgoing.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      outgoing.end(JSON.stringify(said));
      incoming.resume();
      return;
    }
    const wait = waitForRequest?.(incoming.method, target);
    if (wait) await wait;
    if (outgoing.destroyed) return;
    // Everything but the sliding sync passes as it comes, uploads and their
    // abandonment included.
    if (!(incoming.method === 'POST' && SYNC.test(target.pathname))) {
      const request = http.request(
        target,
        { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        }
      );
      request.on('error', () => outgoing.destroy());
      outgoing.on('close', () => {
        if (!outgoing.writableFinished) request.destroy();
      });
      incoming.pipe(request);
      return;
    }
    const chunks = [];
    incoming.on('data', (chunk) => chunks.push(chunk));
    incoming.on('end', async () => {
      const body = Buffer.concat(chunks);
      let encryption = false;
      try {
        encryption = JSON.parse(body.toString()).conn_id === 'encryption';
      } catch {
        encryption = false;
      }
      if (!encryption) await waitForRoomSync?.();
      if (outgoing.destroyed) return;
      const pos = target.searchParams.get('pos');
      if (encryption) {
        if (gate.stuckAt && pos === null) gate.fresh += 1;
        if (gate.stuckAt !== undefined && pos === gate.stuckAt) {
          refuse(outgoing);
          return;
        }
      }
      /** @type {{ pos: string | null, fail: () => void } | undefined} */
      let entry;
      const request = http.request(
        target,
        {
          method: incoming.method,
          headers: {
            ...incoming.headers,
            host: target.host,
            ...(!encryption && mapRoomSync ? { 'accept-encoding': 'identity' } : {}),
          },
        },
        (response) => {
          if (outgoing.headersSent) return;
          if (!encryption && !mapRoomSync) {
            outgoing.writeHead(response.statusCode, response.headers);
            response.pipe(outgoing);
            return;
          }
          // Keeps the position the answer gives, which the next request
          // carries.
          const answer = [];
          response.on('data', (chunk) => answer.push(chunk));
          response.on('end', async () => {
            if (outgoing.headersSent) return;
            let text = Buffer.concat(answer);
            if (response.statusCode === 200) {
              try {
                const body = JSON.parse(text.toString());
                if (encryption) {
                  await waitForEncryptionAnswer?.(body);
                  if (outgoing.headersSent || outgoing.destroyed) return;
                  gate.nextPos = body.pos ?? gate.nextPos;
                } else text = Buffer.from(JSON.stringify(mapRoomSync?.(body) ?? body));
              } catch {
                // Not an answer to keep a position from.
              }
            }
            // Answered: no longer on its way. Until its connection closed, a
            // stall took its old position, while the client went on from the
            // one this answer gives, which then never failed (2026-12-20).
            if (entry) inFlight.delete(entry);
            const headers = { ...response.headers, 'content-length': text.length };
            delete headers['transfer-encoding'];
            if (!encryption) delete headers['content-encoding'];
            outgoing.writeHead(response.statusCode, headers);
            outgoing.end(text);
          });
        }
      );
      request.on('error', () => outgoing.destroy());
      outgoing.on('close', () => {
        if (!outgoing.writableFinished) request.destroy();
      });
      if (encryption) {
        entry = {
          pos,
          fail: () => {
            inFlight.delete(entry);
            request.destroy();
            if (!outgoing.headersSent) refuse(outgoing);
          },
        };
        const added = entry;
        inFlight.add(added);
        outgoing.on('close', () => inFlight.delete(added));
      }
      request.end(body);
    });
  });
  await /** @type {Promise<void>} */ (
    new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    })
  );
  gate.url = `http://127.0.0.1:${
    /** @type {import('node:net').AddressInfo} */ (server.address()).port
  }`;
  gate.close = () => {
    server.closeAllConnections();
    server.close();
  };
  /** Cuts off requests already on their way. Pair with refuseRequest. */
  gate.disconnect = () => server.closeAllConnections();
  return gate;
};
