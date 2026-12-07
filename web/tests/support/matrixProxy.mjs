import http from 'node:http';
import { once } from 'node:events';

export const holdRequests = () => {
  let release = () => undefined;
  const pending = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return { pending, release: () => release() };
};

/** Replaces selected answers, keeping the browser's worker connected to a real homeserver. */
export const matrixProxy = async (upstream, answer, beforeResponse = undefined) => {
  let proxyUrl;
  const agent = new http.Agent({ keepAlive: true });
  const server = http.createServer(async (incoming, outgoing) => {
    const url = new URL(incoming.url, upstream);
    let mock;
    try {
      // The session must keep using the proxy after discovery.
      mock =
        url.pathname === '/.well-known/matrix/client'
          ? { body: { 'm.homeserver': { base_url: proxyUrl } } }
          : await answer(incoming.method, url, incoming.headers);
    } catch (error) {
      outgoing.destroy(error);
      return;
    }
    if (outgoing.destroyed) return;
    if (mock) {
      outgoing.writeHead(mock.status ?? 200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      outgoing.end(JSON.stringify(mock.body));
      return;
    }

    const request = http.request(
      url,
      { agent, method: incoming.method, headers: { ...incoming.headers, host: url.host } },
      async (response) => {
        try {
          if (beforeResponse) await beforeResponse(incoming.method, url);
          if (outgoing.destroyed) return;
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        } catch (error) {
          outgoing.destroy(error);
        }
      }
    );
    request.on('error', () => outgoing.destroy());
    outgoing.on('close', () => request.destroy());
    incoming.pipe(request);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Matrix proxy has no TCP address');
  proxyUrl = `http://127.0.0.1:${address.port}`;
  return {
    url: proxyUrl,
    close: () => {
      server.close();
      server.closeAllConnections();
      agent.destroy();
    },
  };
};
