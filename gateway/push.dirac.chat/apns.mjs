// Apple's push service, for the iPhone and iPad app. It speaks only HTTP/2,
// which a deployed Worker's requests use where the server offers it; the
// local runtime (`wrangler dev`) does not.
const hosts = {
  production: 'https://api.push.apple.com',
  // Tokens of apps signed for development.
  sandbox: 'https://api.sandbox.push.apple.com',
};
// The app each pusher app ID stands for: its bundle ID.
const topics = new Map([
  ['chat.dirac.ios', 'chat.dirac'],
  ['chat.dirac.dev.ios', 'chat.dirac.dev'],
]);
// Apple takes up to 4 KiB.
const maxPayloadBytes = 4096;
// Apple refuses a token older than an hour, and a new one within 20 minutes.
const tokenSeconds = 30 * 60;
const timeoutMs = 10_000;
const day = 86_400;
const utf8 = new TextEncoder();

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function jwtPart(value) {
  return base64Url(utf8.encode(JSON.stringify(value)));
}

async function hash(...parts) {
  const digest = await crypto.subtle.digest('SHA-256', utf8.encode(parts.join('\n')));
  return base64Url(new Uint8Array(digest));
}

export function isAppleApp(appId) {
  return topics.has(appId);
}

const hostOf = (device) => hosts[device.data?.environment ?? 'production'];

/** Whether a device of the app can be pushed to at all: its token and environment. */
export function isAppleDevice(device) {
  return /^[0-9a-f]{64,400}$/i.test(device.pushkey) &&
    ['production', 'sandbox'].includes(device.data?.environment ?? 'production');
}

/**
 * What Apple gets for one device; undefined when it is too large. The text of
 * an alert is the app's own ("loc-key"), so nothing here has to know what a
 * message says. `now` is in seconds.
 */
export async function appleMessage(device, { tag, room_id, event_id, unread, wake, low }, now) {
  const { badge, sound } = device.data;
  // A homeserver counts for its own account alone. Where the app has more than
  // one, it asks for no number, and sets the sum itself when it runs.
  const number = unread === undefined || badge === false ? {} : { badge: unread };
  let kind;
  if (event_id !== undefined) {
    kind = {
      aps: {
        alert: { 'loc-key': 'New message or invitation' },
        ...(!low && sound !== false && { sound: 'default' }),
        ...number,
        'thread-id': room_id,
      },
      type: 'alert',
      priority: low ? '5' : '10',
      expiration: now + day,
      // The same event sent again, as a homeserver does after a failure,
      // replaces its notification.
      collapse: [tag, room_id, event_id],
    };
  } else {
    // A push that only sets the number counts as an alert, though it shows none.
    const silent = wake !== undefined || number.badge === undefined;
    let expiration = now + day;
    if (wake !== undefined) expiration = now + 600;
    // Apple keeps one push for a device that is offline, the latest: a changed
    // number must not take the place of a message. That all is read may.
    else if (unread > 0) expiration = 0;
    kind = {
      aps: number,
      type: silent ? 'background' : 'alert',
      priority: '5',
      expiration,
      collapse: [tag, wake ?? 'count'],
    };
  }
  const { aps, type, priority, expiration, collapse } = kind;
  // The app may run for a moment: it fetches what is new, and takes down what was read.
  const body = JSON.stringify({ aps: { ...aps, 'content-available': 1 }, v: 1, tag, room_id, event_id, unread, wake });
  if (utf8.encode(body).byteLength > maxPayloadBytes) return undefined;
  return {
    service: 'apns',
    token: device.pushkey,
    url: `${hostOf(device)}/3/device/${device.pushkey}`,
    headers: {
      'apns-topic': topics.get(device.app_id),
      'apns-push-type': type,
      'apns-priority': priority,
      'apns-expiration': String(expiration),
      'apns-collapse-id': await hash(...collapse),
    },
    body,
  };
}

// The registration can never work: the token is gone, or is not this app's or
// this environment's.
const dead = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'ExpiredToken']);

export function createAppleClient(fetcher, now, log) {
  let cached;

  async function providerToken(keyJson) {
    // Every instance of the Worker signs for the same half hour, so that no
    // token is newer than another by less than Apple allows.
    const issuedAt = Math.floor(now() / 1000 / tokenSeconds) * tokenSeconds;
    if (cached && cached.keyJson === keyJson && cached.issuedAt === issuedAt) return cached.token;
    const { key_id, team_id, private_key } = JSON.parse(keyJson);
    if (![key_id, team_id].every((id) => /^[A-Z0-9]{10}$/.test(id)) || typeof private_key !== 'string') {
      throw new Error('Invalid Apple key');
    }
    const pkcs8 = private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
    const key = await crypto.subtle.importKey(
      'pkcs8', Uint8Array.from(atob(pkcs8), (char) => char.charCodeAt(0)),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    );
    const input = `${jwtPart({ alg: 'ES256', kid: key_id })}.${jwtPart({ iss: team_id, iat: issuedAt })}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8.encode(input));
    cached = { keyJson, issuedAt, token: `${input}.${base64Url(new Uint8Array(signature))}` };
    return cached.token;
  }

  return {
    /** What became of one message: as of the FCM client's, or `refused`, which a second try would not change. */
    async send(keyJson, message) {
      let token;
      try {
        token = await providerToken(keyJson);
      } catch {
        log({ event: 'apns_refused', status: 0, reason: 'NoUsableKey' });
        return 'refused';
      }
      let response;
      try {
        response = await fetcher(message.url, {
          method: 'POST',
          headers: { ...message.headers, authorization: `bearer ${token}`, 'content-type': 'application/json' },
          body: message.body,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return 'transient';
      }
      if (response.ok) {
        await response.body?.cancel().catch(() => {});
        return 'delivered';
      }
      const { status } = response;
      const answer = await response.json().catch(() => null);
      const reason = typeof answer?.reason === 'string' && /^[A-Za-z]{1,40}$/.test(answer.reason)
        ? answer.reason : 'unknown';
      if (dead.has(reason) || status === 410) return 'unregistered';
      if (reason === 'ExpiredProviderToken') cached = undefined;
      if (reason === 'ExpiredProviderToken' || status === 429 || status >= 500) return 'transient';
      if (status === 413) return 'permanent';
      // Apple refuses the gateway, not the device: its key, its topic or how it
      // asks. The homeserver keeps the push until that is mended.
      log({ event: 'apns_refused', status, reason });
      return 'refused';
    },
  };
}
