import http from 'node:http';
import { pathToFileURL } from 'node:url';

const notifyPath = '/_matrix/push/v1/notify';
const maxBodyBytes = 64 * 1024;
const maxCaptures = 128;

function send(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

export function createFakePushGateway() {
  // Captures are for throwaway accounts and are discarded when the process exits.
  const captures = [];
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/captures' && request.method === 'GET') {
      const roomId = url.searchParams.get('room_id');
      const eventId = url.searchParams.get('event_id');
      return send(response, 200, captures.filter(({ notification }) =>
        (!roomId || notification.room_id === roomId) &&
        (!eventId || notification.event_id === eventId)));
    }
    if (url.pathname !== notifyPath) return send(response, 404, {});
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      return send(response, 405, {});
    }

    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > maxBodyBytes) return send(response, 413, {});
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(body?.notification?.devices)) return send(response, 400, {});
      if (captures.length === maxCaptures) captures.shift();
      captures.push(body);
      return send(response, 200, { rejected: [] });
    } catch {
      return send(response, 400, {});
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [host = '127.0.0.1', port = '8320'] = process.argv.slice(2);
  createFakePushGateway().listen(Number(port), host);
}
