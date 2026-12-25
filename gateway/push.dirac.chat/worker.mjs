import { appleMessage, createAppleClient, isAppleApp, isAppleDevice } from './apns.mjs';
import { createFcmClient } from './fcm.mjs';

const path = '/_matrix/push/v1/notify';
const appIds = new Set(['chat.dirac', 'chat.dirac.dev']);
const maxRequestBytes = 64 * 1024;
// Up to two FCM sends per device and one OAuth request fit Workers Free's
// 50-subrequest limit even when every device needs a retry.
const maxDevices = 24;
const retryDelayMs = 1000;
const concurrentSends = 5;
const utf8 = new TextEncoder();
// The rate limiters' period in seconds (wrangler.jsonc), sent as Retry-After.
const ratePeriodSeconds = 60;

// Ask a Workers Rate Limiting binding. A missing binding or a failing call lets
// the request through: the limits protect the gateway, and push must not stop
// because a limiter is unavailable.
async function allowed(limiter, key) {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success !== false;
  } catch {
    return true;
  }
}

// Pushkeys are device tokens: the limiter only ever sees their hash.
async function pushkeyKey(pushkey) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(pushkey)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function tooMany() {
  return reply(429, {}, { 'retry-after': String(ratePeriodSeconds) });
}

function reply(status, body, headers = {}) {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}

async function readJson(request) {
  let size = 0;
  let json = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > maxRequestBytes) return { status: 413 };
    json += decoder.decode(chunk, { stream: true });
  }
  return { body: JSON.parse(json + decoder.decode()) };
}

function isText(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

async function prepareMessages(notification, now) {
  const { devices, event_id, room_id, counts, prio, wake } = notification ?? {};
  if (!Array.isArray(devices) || devices.length > maxDevices) return null;
  if (counts !== undefined && (!counts || typeof counts !== 'object' || Array.isArray(counts))) {
    return null;
  }
  // Matrix permits omission of zero-valued count fields.
  const unread = counts === undefined ? undefined : (counts.unread === undefined ? 0 : counts.unread);
  if (unread !== undefined && (!Number.isInteger(unread) || unread < 0 || unread > 2_147_483_647)) {
    return null;
  }
  if (room_id !== undefined && !isText(room_id, 1024)) return null;
  if (event_id !== undefined && (!room_id || !isText(event_id, 1024))) return null;
  // Not from a homeserver: a device of the account asks its phones to look for
  // its verification request, which no homeserver pushes. Nobody can tell here
  // who asks, and nobody has to: the phone shows a request only once its own
  // homeserver has handed it one.
  if (wake !== undefined && (wake !== 'verification' || room_id !== undefined || counts !== undefined)) {
    return null;
  }
  // A homeserver sends the count alone once it changed, as a read on another
  // device does. It does not say which room was read: the app looks.
  const countOnly = event_id === undefined && unread !== undefined;
  const shouldSend = event_id !== undefined || countOnly || wake !== undefined;
  const messages = [];
  const rejected = new Set();
  const validPushkeys = new Set();
  for (const device of devices) {
    const token = device?.pushkey;
    if (typeof token !== 'string') continue;
    const tag = device.data?.tag;
    const apple = isAppleApp(device.app_id);
    if (!(apple ? isAppleDevice(device) : appIds.has(device.app_id)) || !isText(tag, 256) ||
        !isText(token, 512) || utf8.encode(token).byteLength > 512) {
      rejected.add(token);
      continue;
    }
    validPushkeys.add(token);
    if (!shouldSend) continue;
    if (apple) {
      const push = { tag, room_id, event_id, unread, wake, low: prio === 'low' };
      const message = await appleMessage(device, push, Math.floor(now() / 1000));
      if (message) messages.push(message);
      continue;
    }

    // A future version can carry ciphertext under the same payload key.
    const payload = JSON.stringify({ tag, room_id, event_id, unread, wake });
    const data = { v: '1', payload };
    if (utf8.encode(payload).byteLength > 4_000) continue;
    messages.push({
      token,
      data,
      android: {
        // Only what shows something may wake the phone: Android lowers
        // the priority of apps whose high-priority messages show nothing. A
        // count waits until the phone is next awake, the latest of an account
        // in place of those before it; the app checks what is unread then.
        priority: countOnly || prio === 'low' ? 'normal' : 'high',
        restricted_package_name: device.app_id,
        ttl: wake ? '600s' : '86400s',
        ...(countOnly && { collapse_key: tag }),
      },
    });
  }
  // The response identifies a pushkey alone, which several registrations can share.
  for (const token of validPushkeys) rejected.delete(token);
  return { messages, rejected, wake: wake !== undefined };
}

export function createWorker({
  fetcher = (...args) => fetch(...args),
  now = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (event) => console.warn(event),
} = {}) {
  const fcm = createFcmClient(fetcher, now);
  const apns = createAppleClient(fetcher, now, log);
  return {
    async fetch(request, env) {
      if (new URL(request.url).pathname !== path) return reply(404, {});
      if (request.method !== 'POST') return reply(405, {}, { allow: 'POST' });
      // Each connecting address has its own budget, so one caller cannot use up another's.
      const address = request.headers.get('cf-connecting-ip') ?? 'unknown';
      if (!await allowed(env.ADDRESS_LIMITER, address)) {
        await request.body?.cancel();
        return tooMany();
      }
      if (Number(request.headers.get('content-length')) > maxRequestBytes) return reply(413, {});

      let prepared;
      try {
        const { body, status } = await readJson(request);
        if (status) return reply(status, {});
        prepared = await prepareMessages(body?.notification, now);
      } catch {
        return reply(400, {});
      }
      if (!prepared) return reply(400, {});
      const { rejected, wake } = prepared;
      let { messages } = prepared;
      if (!messages.length) return reply(200, { rejected: [...rejected] });

      // One device cannot be flooded through any number of addresses. Nothing
      // has been sent yet, so the homeserver's retry repeats no delivery.
      // A wake has far smaller budgets of its own, per caller and per device:
      // it is sent a few times for one new sign-in, and what is refused here
      // takes nothing from the device's messages.
      if (wake && !await allowed(env.WAKE_ADDRESS_LIMITER, address)) return tooMany();
      const limiter = wake ? env.WAKE_PUSHKEY_LIMITER : env.PUSHKEY_LIMITER;
      const pushkeys = [...new Set(messages.map(({ token }) => token))];
      const keys = await Promise.all(pushkeys.map(pushkeyKey));
      const verdicts = await Promise.all(keys.map((key) => allowed(limiter, key)));
      if (wake) {
        // Nobody retries a wake: a device that had its share is left out, and
        // whoever used that up keeps the account's others from nothing.
        const left = new Set(pushkeys.filter((_, index) => verdicts[index]));
        messages = messages.filter(({ token }) => left.has(token));
        if (!messages.length) return tooMany();
      } else if (verdicts.includes(false)) return tooMany();

      let access;
      if (messages.some(({ service }) => service !== 'apns')) {
        try {
          access = await fcm.getAccess(env.FCM_SERVICE_ACCOUNT_JSON);
        } catch {
          // There have been no sends, so a homeserver retry is safe.
          return reply(502, {});
        }
      }
      const send = (message) => (message.service === 'apns'
        ? apns.send(env.APNS_KEY_JSON, message)
        : fcm.send(access, message));

      let delivered = 0;
      let transientFailures = 0;
      for (let offset = 0; offset < messages.length; offset += concurrentSends) {
        const batch = messages.slice(offset, offset + concurrentSends);
        const outcomes = await Promise.all(batch.map(async (message) => {
          const outcome = await send(message);
          if (outcome !== 'transient') return outcome;
          await pause(retryDelayMs);
          return send(message);
        }));
        for (const [index, outcome] of outcomes.entries()) {
          if (outcome === 'delivered') delivered += 1;
          if (outcome === 'transient' || outcome === 'refused') transientFailures += 1;
          if (outcome === 'unregistered') rejected.add(batch[index].token);
        }
      }

      if (transientFailures) {
        if (delivered) log({ event: 'matrix_push_partial_delivery', delivered, transientFailures });
        // Matrix retries the whole request. An accepted event can be sent again,
        // and the app uses its event ID to recognize the same notification.
        return reply(502, {});
      }
      return reply(200, { rejected: [...rejected] });
    },
  };
}

export default createWorker();
