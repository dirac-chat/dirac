#!/usr/bin/env node
// The real push gateway (gateway/push.dirac.chat) on this machine, for tests:
// homeservers post to it as to push.dirac.chat, and what it sends goes to a
// stand-in for Apple's push service that is as strict as Apple's documents
// say. `GET /captures` lists what Apple would have delivered, which a test
// hands to a simulator (`xcrun simctl push`). Nothing leaves the machine, and
// the keys are made anew each time.
//
//   node scripts/test-push-gateway.mjs [host] [port]

import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { createWorker } from '../gateway/push.dirac.chat/worker.mjs';

const KEY_ID = 'TESTKEY123';
const TEAM_ID = 'TESTTEAM12';
const maxCaptures = 512;

/** Why Apple would refuse a push, as `[status, reason]`; undefined when it takes it. */
export function refusal({ headers, body }, { publicKey, now, gone = new Set() }) {
  const [, token] = headers[':path'].match(/^\/3\/device\/([0-9a-f]+)$/i) ?? [];
  if (headers[':method'] !== 'POST') return [405, 'MethodNotAllowed'];
  if (!token) return [404, 'BadPath'];
  const [header, claims, signature] = (headers.authorization ?? '').replace(/^bearer /, '').split('.');
  if (!signature) return [403, 'MissingProviderToken'];
  const read = (part) => JSON.parse(Buffer.from(part, 'base64url'));
  if (read(header).alg !== 'ES256' || read(header).kid !== KEY_ID || read(claims).iss !== TEAM_ID ||
      !verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'))) return [403, 'InvalidProviderToken'];
  if (Math.abs(now / 1000 - read(claims).iat) > 3600) return [403, 'ExpiredProviderToken'];
  if (token.length < 64) return [400, 'BadDeviceToken'];
  if (gone.has(token)) return [410, 'Unregistered'];
  if (!['chat.dirac', 'chat.dirac.dev'].includes(headers['apns-topic'])) return [400, 'TopicDisallowed'];
  if (!['1', '5', '10'].includes(headers['apns-priority'])) return [400, 'BadPriority'];
  if (!/^\d+$/.test(headers['apns-expiration'])) return [400, 'BadExpirationDate'];
  if (Buffer.byteLength(headers['apns-collapse-id'] ?? '') > 64) return [400, 'BadCollapseId'];
  if (body.length > 4096) return [413, 'PayloadTooLarge'];
  const { aps } = JSON.parse(body);
  const shows = ['alert', 'badge', 'sound'].some((key) => key in aps);
  // Apple may drop these without a word; here they are refused.
  if (headers['apns-push-type'] !== (shows ? 'alert' : 'background')) return [400, 'InvalidPushType'];
  if (!shows && headers['apns-priority'] !== '5') return [400, 'BadPriority'];
  return undefined;
}

/** A stand-in for Apple's push service, over HTTP/2. */
function fakeApple({ publicKey, captures, gone }) {
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const body = Buffer.concat(chunks);
      const refused = refusal({ headers, body }, { publicKey, now: Date.now(), gone });
      if (refused) {
        stream.respond({ ':status': refused[0] });
        stream.end(JSON.stringify({ reason: refused[1] }));
        return;
      }
      if (captures.length === maxCaptures) captures.shift();
      captures.push({
        token: headers[':path'].split('/').pop(),
        environment: headers['x-test-host'].includes('sandbox') ? 'sandbox' : 'production',
        topic: headers['apns-topic'],
        type: headers['apns-push-type'],
        priority: Number(headers['apns-priority']),
        expiration: Number(headers['apns-expiration']),
        collapseId: headers['apns-collapse-id'],
        payload: JSON.parse(body),
      });
      stream.respond({ ':status': 200 });
      stream.end();
    });
  });
  return server;
}

/** `fetch` for the Worker: over HTTP/2 to the stand-in, wherever it is sent. */
function toFakeApple(session) {
  return (url, { method, headers, body }) => new Promise((resolve, reject) => {
    const { host, pathname } = new URL(url);
    const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    const stream = session.request({ ':method': method, ':path': pathname, 'x-test-host': host, ...lower });
    const chunks = [];
    let status;
    stream.on('response', (answer) => { status = answer[':status']; });
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(new Response(Buffer.concat(chunks), { status })));
    stream.end(body);
  });
}

/** Starts both. `gone` holds the tokens Apple calls unregistered. */
export async function startTestGateway({ host = '127.0.0.1', port = 0, gone = new Set() } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const captures = [];
  const apple = fakeApple({ publicKey, captures, gone }).listen(0, '127.0.0.1');
  await once(apple, 'listening');
  const session = http2.connect(`http://127.0.0.1:${apple.address().port}`);
  const env = {
    APNS_KEY_JSON: JSON.stringify({
      key_id: KEY_ID, team_id: TEAM_ID, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
  };
  const worker = createWorker({ fetcher: toFakeApple(session) });
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://gateway.test');
    let answer;
    if (url.pathname === '/captures') {
      const from = Number(url.searchParams.get('from') ?? 0);
      answer = Response.json(captures.slice(from));
    } else {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      answer = await worker.fetch(new Request(url, {
        method: request.method,
        headers: { 'cf-connecting-ip': createHash('sha256').update(request.socket.remoteAddress ?? '').digest('hex') },
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      }), env);
    }
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(Buffer.from(await answer.arrayBuffer()));
  }).listen(port, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    captures,
    async close() {
      session.close();
      await Promise.all([server, apple].map((each) => new Promise((resolve) => { each.close(resolve); })));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [host = '127.0.0.1', port = '8321'] = process.argv.slice(2);
  await startTestGateway({ host, port: Number(port) });
}
