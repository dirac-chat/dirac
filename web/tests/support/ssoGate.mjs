// Keeps Matrix requests on the test homeserver and supplies a local identity
// provider. The provider's one fixture token signs in a throwaway account.
// `holdLogin(user)`, when given, says how many milliseconds the answer to a
// login of `user` waits after the homeserver gave it, or a promise to await.
// The session exists on the homeserver while the app still waits for it.
// `holdSync(user)`, when given, says how many milliseconds each room list
// sync of a session a login of `user` made through the gate waits before it
// goes on: the account is signed in, and its rooms come only after that.
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * @param {string} upstream
 * @param {{ user: string, password: string }} account
 * @param {{
 *   holdLogin?: (user: string | undefined) => number | Promise<void> | undefined,
 *   holdSync?: (user: string | undefined) => number | undefined,
 * }} [options]
 */
export const ssoGate = async (upstream, account, { holdLogin, holdSync } = {}) => {
  const token = 'fixture-token';
  /** Milliseconds each sync waits, by the access token of its session. */
  const syncHolds = new Map();
  const server = http.createServer(async (incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    const headers = { 'access-control-allow-origin': '*' };
    try {
      if (target.pathname.startsWith('/.well-known/')) {
        outgoing.writeHead(404, headers).end();
        return;
      }
      if (/\/login\/sso\/redirect$/.test(target.pathname)) {
        const callback = new URL(target.searchParams.get('redirectUrl'));
        callback.searchParams.set('loginToken', token);
        const link = callback.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
        outgoing.writeHead(200, { 'content-type': 'text/html' });
        outgoing.end(`<!doctype html><title>Test provider</title><a href="${link}">Approve</a>`);
        return;
      }
      if (/\/_matrix\/client\/[^/]+\/login$/.test(target.pathname)) {
        if (incoming.method === 'GET') {
          outgoing.writeHead(200, { ...headers, 'content-type': 'application/json' });
          outgoing.end(
            JSON.stringify({
              flows: ['m.login.sso', 'm.login.password', 'm.login.token'].map((type) => ({ type })),
            })
          );
          return;
        }
        if (incoming.method === 'POST') {
          const chunks = [];
          // eslint-disable-next-line no-restricted-syntax
          for await (const chunk of incoming) chunks.push(chunk);
          const login = JSON.parse(Buffer.concat(chunks).toString());
          if (login.type === 'm.login.token') {
            if (login.token !== token) {
              outgoing.writeHead(403, headers).end();
              return;
            }
            login.type = 'm.login.password';
            login.identifier = { type: 'm.id.user', user: account.user };
            login.password = account.password;
            delete login.token;
          }
          const response = await fetch(target, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(login),
          });
          const answer = await response.text();
          const syncHold = holdSync?.(login.identifier?.user) ?? 0;
          if (response.ok && syncHold > 0) {
            syncHolds.set(JSON.parse(answer).access_token, syncHold);
          }
          const hold = holdLogin?.(login.identifier?.user) ?? 0;
          if (typeof hold === 'number') {
            if (hold > 0) await sleep(hold);
          } else {
            await hold;
          }
          outgoing.writeHead(response.status, { ...headers, 'content-type': 'application/json' });
          outgoing.end(answer);
          return;
        }
      }
      const bearer = /^Bearer (.+)$/.exec(incoming.headers.authorization ?? '')?.[1];
      const syncHold = bearer && /\/sync$/.test(target.pathname) ? syncHolds.get(bearer) : 0;
      if (syncHold && incoming.method === 'POST') {
        // Only the room list's sync waits: the encryption's goes on, so the
        // account signs in and verifies as usual and has no rooms yet.
        const chunks = [];
        // eslint-disable-next-line no-restricted-syntax
        for await (const chunk of incoming) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        // A sync whose page went away while it waited goes nowhere: nothing
        // is left open behind it.
        let gone = false;
        outgoing.once('close', () => {
          gone = true;
        });
        if (/"conn_id"\s*:\s*"room-list"/.test(body.toString())) await sleep(syncHold);
        if (gone) return;
        const request = http.request(
          target,
          {
            method: incoming.method,
            headers: { ...incoming.headers, host: target.host, 'content-length': body.length },
          },
          (response) => {
            outgoing.writeHead(response.statusCode, response.headers);
            response.pipe(outgoing);
          }
        );
        request.on('error', () => outgoing.destroy());
        outgoing.once('close', () => request.destroy());
        request.end(body);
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
  if (typeof address !== 'object') throw new Error('test provider did not open a port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};
