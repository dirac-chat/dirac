// A call service (JWT service) of the older kind, for the suite of calls
// with one (`call-legacy.browser.mjs`): it answers `/sfu/get` only, under a
// mounted path, and any other route with a bare 404 without cross-origin
// headers, as such a service does, so that a browser cannot even read that
// answer. It checks the OpenID token with the homeserver and gives a LiveKit
// token for a room of its own, on the LiveKit the suite names.

import http from 'node:http';
import { createHmac } from 'node:crypto';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/** A LiveKit access token: HS256 over the claims, with the API key as issuer. */
export const livekitToken = (claims, key, secret) => {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ iss: key, ...claims })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
};

const readBody = (request) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });

/**
 * Starts the service on `port` and resolves once it listens, to `close`,
 * `url` (its address, with the mounted path) and `requests`: each request
 * it got, in order, as `{ method, path, device }` (`device` for an
 * `/sfu/get` POST it read).
 */
export const startLegacyJwt = ({ port, homeserver, livekit, key, secret, mount = '/legacy/jwt' }) =>
  new Promise((resolve, reject) => {
    const requests = [];
    const livekitHttp = livekit.replace(/^ws/, 'http');
    const server = http.createServer(async (request, response) => {
      const path = new URL(request.url ?? '/', 'http://x').pathname;
      if (path !== `${mount}/sfu/get`) {
        requests.push({ method: request.method, path });
        response.writeHead(404);
        response.end('404 page not found');
        return;
      }
      if (request.method === 'OPTIONS') {
        requests.push({ method: request.method, path });
        response.writeHead(204, CORS);
        response.end();
        return;
      }
      const refuse = (status, error) => {
        response.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ errcode: 'M_UNKNOWN', error }));
      };
      let body;
      try {
        body = JSON.parse(await readBody(request));
      } catch {
        refuse(400, 'not JSON');
        return;
      }
      requests.push({ method: request.method, path, device: body?.device_id });
      const { room, openid_token: openid, device_id: deviceId } = body ?? {};
      if (typeof room !== 'string' || typeof deviceId !== 'string' || !openid?.access_token) {
        refuse(400, 'missing room, device or OpenID token');
        return;
      }
      const userinfo = await fetch(
        `${homeserver}/_matrix/federation/v1/openid/userinfo?access_token=${encodeURIComponent(
          openid.access_token
        )}`
      ).catch(() => undefined);
      const user = userinfo?.ok ? (await userinfo.json()).sub : undefined;
      if (typeof user !== 'string') {
        refuse(401, 'the OpenID token was not accepted');
        return;
      }
      const name = `legacy-${room}`;
      const now = Math.floor(Date.now() / 1000);
      // The room is made first, in case the LiveKit makes none on its own.
      await fetch(`${livekitHttp}/twirp/livekit.RoomService/CreateRoom`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${livekitToken(
            { sub: 'legacy-jwt', nbf: now - 10, exp: now + 60, video: { roomCreate: true } },
            key,
            secret
          )}`,
        },
        body: JSON.stringify({ name }),
      }).catch(() => undefined);
      const identity = `${user}:${deviceId}`;
      const jwt = livekitToken(
        {
          sub: identity,
          name: identity,
          nbf: now - 10,
          exp: now + 3600,
          video: {
            room: name,
            roomJoin: true,
            canPublish: true,
            canSubscribe: true,
            canPublishData: true,
          },
        },
        key,
        secret
      );
      response.writeHead(200, { ...CORS, 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ url: livekit, jwt }));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${port}${mount}`,
        requests,
        close: () => server.close(),
      })
    );
  });
