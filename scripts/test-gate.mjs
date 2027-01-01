// The one way in to the test servers from outside this machine (ios-calls-stand.mjs), which may be the
// internet. It lets through what is on its list, as it was written, and answers 404 to all else: also
// to what would only become something on the list, or cease to be, once it is decoded or tidied up.

import http from 'node:http';

/**
 * How long a path may be, and an address with all that is asked: LiveKit's clients for telephones put
 * their whole offer into the address they join by.
 */
const LONGEST_PATH = 2_048;
const LONGEST = 16_384;
/** As much as a test sends in one request, and the time it may take for it. */
const LARGEST = 8 << 20;
const PATIENCE = 120_000;
/** What may be asked for as it stands here, and of which server. Everything may be asked about by OPTIONS. */
const EXACT = {
  '/_matrix/client/versions': ['homeserver', 'GET'],
  '/.well-known/matrix/client': ['homeserver', 'GET'],
  '/sfu/get': ['service', 'POST'],
  // The newer request, which has no answer there and is told so.
  '/get_token': ['service', 'POST'],
  '/rtc': ['media', 'GET'],
  '/rtc/validate': ['media', 'GET'],
  '/rtc/v1': ['media', 'GET'],
  '/rtc/v1/validate': ['media', 'GET'],
};
/**
 * What of Matrix's client API a client needs that is signed in already or has a password, by the first
 * part below the version: that alone, or with more after it. Nobody makes an account here, and nobody
 * changes a password.
 */
const CLIENT = {
  v1: { auth_metadata: 'GET', media: 'GET', mutual_rooms: 'GET', room_summary: 'GET', rooms: 'GET', rtc: 'GET' },
  v3: {
    account: 'GET',
    capabilities: 'GET',
    createRoom: 'POST',
    devices: 'GET PUT',
    directory: 'GET',
    join: 'POST',
    joined_rooms: 'GET',
    keys: 'GET POST',
    login: 'GET POST',
    logout: 'POST',
    notifications: 'GET',
    presence: 'GET PUT',
    profile: 'GET PUT DELETE',
    pushrules: 'GET PUT',
    refresh: 'POST',
    room_keys: 'GET POST PUT DELETE',
    rooms: 'GET POST PUT DELETE',
    sendToDevice: 'PUT',
    sync: 'GET',
    thirdparty: 'GET',
    user: 'GET POST PUT DELETE',
    voip: 'GET',
  },
  unstable: {
    'io.element.msc4195': 'POST',
    'org.matrix.msc2965': 'GET',
    'org.matrix.msc3814.v1': 'GET POST PUT DELETE',
    'org.matrix.msc4140': 'GET POST PUT',
    'org.matrix.msc4143': 'GET',
    'org.matrix.simplified_msc3575': 'POST',
    'uk.half-shot.msc2666': 'GET',
    'uk.tcpip.msc4133': 'GET PUT DELETE',
  },
};
const own = (all, name) => (Object.hasOwn(all, name) ? all[name] : undefined);

/**
 * Which server answers for `asked`, the address as it came, by `method`: `homeserver`, `service` or
 * `media`, or undefined.
 *
 * @param {string | undefined} method
 * @param {string | undefined} asked
 */
export const behindGate = (method, asked) => {
  if (!method || !asked || asked.length > LONGEST) return undefined;
  const [path] = asked.split('?', 1);
  if (path.length > LONGEST_PATH) return undefined;
  let tidy;
  try {
    tidy = new URL(asked, 'http://gate');
  } catch {
    return undefined;
  }
  if (tidy.origin !== 'http://gate' || tidy.pathname !== path || tidy.hash) return undefined;
  const may = (methods) => method === 'OPTIONS' || methods.split(' ').includes(method);
  const exact = own(EXACT, path);
  if (exact) return may(exact[1]) ? exact[0] : undefined;
  const [root, matrix, client, version = '', what = '', ...rest] = path.split('/');
  const methods = own(own(CLIENT, version) ?? {}, what);
  const known =
    root === '' &&
    matrix === '_matrix' &&
    client === 'client' &&
    methods !== undefined &&
    // What comes after it may be encoded, as the ID of a room is, but not an empty part, nor one that
    // is a way up or another path once it is decoded.
    rest.every((part, at) => (part !== '' || at === rest.length - 1) && !/%(2f|5c|2e|00|25)/i.test(part));
  return known && may(methods) ? 'homeserver' : undefined;
};

/**
 * What a request says of itself, but for what is between the two ends of one connection alone: node
 * throws where it is to pass on a `trailer` and nothing can come after.
 */
const passedOn = ({ headers: { trailer, te, expect, ...headers } }) => headers;

/**
 * @param {{ ports: Record<'homeserver' | 'service' | 'media', number>, open?: () => boolean,
 *   refused?: (asked: string) => void, origin?: string }} options
 *   `open` is whether it lets anything through yet; `refused` is told of each request that is not on
 *   the list while it is open. `origin` is its own address where nothing leads to it from outside:
 *   without TLS LiveKit's library for iOS writes that before the path, as a request may have it, and
 *   then it is taken off. Without `origin` such a request is refused.
 */
export const testGate = ({ ports, open = () => true, refused = () => {}, origin }) => {
  const pathOf = ({ url }) => (origin && url.startsWith(`${origin}/`) ? url.slice(origin.length) : url);
  const serverFor = (asked) => {
    if (!open()) return undefined;
    const { method } = asked;
    const url = pathOf(asked);
    const server = behindGate(method, url);
    if (!server) refused(`${method} ${url}`);
    return server;
  };
  const server = http.createServer(
    { maxHeaderSize: 32_768, headersTimeout: 20_000, requestTimeout: PATIENCE },
    (asked, answer) => {
      const shut = (status) => {
        if (!answer.headersSent) answer.writeHead(status, { connection: 'close' });
        answer.end();
      };
      const port = ports[serverFor(asked)];
      if (!port) return shut(404);
      if (Number(asked.headers['content-length'] ?? 0) > LARGEST) return shut(413);
      const { method } = asked;
      const headers = passedOn(asked);
      const path = pathOf(asked);
      const on = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (given) => {
        answer.writeHead(given.statusCode, given.headers);
        given.on('error', () => answer.destroy());
        given.pipe(answer);
      });
      on.on('error', () => (answer.headersSent ? answer.destroy() : shut(502)));
      asked.on('error', () => on.destroy());
      answer.on('error', () => on.destroy());
      answer.on('close', () => on.destroy());
      let came = 0;
      // One that does not say how much it sends is counted.
      asked.on('data', (part) => {
        came += part.length;
        if (came > LARGEST) {
          on.destroy();
          asked.destroy();
        }
      });
      return asked.pipe(on);
    }
  );
  // Only the media server is talked to over a socket that stays. Nothing of it reaches that server
  // but one request, until it has answered that it agrees: a second request would go past the list.
  server.on('upgrade', (asked, socket, head) => {
    socket.on('error', () => socket.destroy());
    const { method } = asked;
    const headers = passedOn(asked);
    const path = pathOf(asked);
    const agreed = serverFor(asked) === 'media' && headers.upgrade?.toLowerCase() === 'websocket';
    if (!agreed) return socket.destroy();
    const on = http.request({ host: '127.0.0.1', port: ports.media, method, path, headers, agent: false });
    on.on('upgrade', (given, inner, first) => {
      inner.on('error', () => socket.destroy());
      inner.on('close', () => socket.destroy());
      socket.on('close', () => inner.destroy());
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (let i = 0; i < given.rawHeaders.length; i += 2) {
        lines.push(`${given.rawHeaders[i]}: ${given.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      socket.write(first);
      inner.write(head);
      inner.pipe(socket);
      socket.pipe(inner);
    });
    on.on('response', (given) => {
      given.resume();
      socket.destroy();
    });
    on.on('error', () => socket.destroy());
    socket.on('close', () => on.destroy());
    return on.end();
  });
  server.on('clientError', (_, socket) => socket.destroy());
  server.on('connect', (_, socket) => socket.destroy());
  return server;
};
