import { createServer } from 'node:http';

// The smoke app discovers this fixed local address. Tier 1 leaves it closed.
export const macDiscovery = { host: '127.0.0.1', port: 17981 };
export const macDiscoveryUrl = `http://${macDiscovery.host}:${macDiscovery.port}`;

export function createMacDiscovery(fixtureUrl, onDiscovery) {
  const body = JSON.stringify({
    'm.homeserver': { base_url: fixtureUrl },
    'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: `${fixtureUrl}/sfu` }],
  });
  return createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/.well-known/matrix/client') {
      response.writeHead(404).end();
      return;
    }
    onDiscovery?.();
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    }).end(body);
  });
}
