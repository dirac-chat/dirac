#!/usr/bin/env node
/*
 * Synthetic-data seeder and activity generator for performance testing.
 *
 * Usage (run from the web/ directory so node_modules resolve):
 *   export PERF_CLIENT_MODULE=/path/to/seeder-client/lib/index.js
 *   PERF_SESSIONS=path/to/sessions.json PERF_HS=https://matrix.example node perf/seed.mjs seed
 *   PERF_SESSIONS=... node perf/seed.mjs activity --room dm-peer1 --interval 8
 *   PERF_SESSIONS=... node perf/seed.mjs burst --room group-7 --count 50
 *   PERF_SESSIONS=... node perf/seed.mjs status
 *
 * sessions.json maps "<user>/<session-name>" -> { userId, deviceId, accessToken }.
 * Room ids are written next to it in perf-rooms.json. Nothing here logs message text.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// browser-encrypt-attachment reaches for window.crypto
// web_time (rust wasm) and browser-encrypt-attachment both look for window.*
globalThis.window = globalThis;

// The seeder authenticates as synthetic peers on the test homeserver.
const clientModule = process.env.PERF_CLIENT_MODULE;
if (!clientModule) {
  console.error('PERF_CLIENT_MODULE must name the JS entry point of a separate Matrix client installation');
  process.exit(1);
}
const sdk = await import(pathToFileURL(path.resolve(clientModule)).href);
if (sdk.logger?.setLevel) sdk.logger.setLevel('silent');
const { encryptAttachment } = await import('browser-encrypt-attachment');
const UPNG = (await import('upng-js')).default;
const { encode: blurhashEncode } = await import('blurhash');

const HS = process.env.PERF_HS || 'https://matrix.example.org';
const SESSIONS_PATH = process.env.PERF_SESSIONS;
if (!SESSIONS_PATH) {
  console.error('PERF_SESSIONS is required');
  process.exit(1);
}
const sessions = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
const ROOMS_PATH = path.join(path.dirname(SESSIONS_PATH), 'perf-rooms.json');
const rooms = fs.existsSync(ROOMS_PATH) ? JSON.parse(fs.readFileSync(ROOMS_PATH, 'utf8')) : {};
const saveRooms = () => fs.writeFileSync(ROOMS_PATH, JSON.stringify(rooms, null, 2));

// Quiet the SDK logger: it would otherwise print event details.
const quietLogger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error(...a) {
    const msg = String(a[0] ?? '');
    if (/rate|limit|M_LIMIT|timeout|ECONN/i.test(msg)) console.error('[sdk]', msg.slice(0, 120));
  },
  getChild() {
    return quietLogger;
  },
};

/* ---------- deterministic pseudo-random ---------- */
let seed = 20260902;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const between = (a, b) => a + Math.floor(rand() * (b - a + 1));

const WORDS = (
  'the quick brown fox jumps over lazy dog while thinking about lunch plans and weekend hikes ' +
  'because weather looks decent although forecast keeps changing every hour honestly not sure ' +
  'maybe we should just decide tomorrow morning anyway did you see that build failed again on ' +
  'windows runner minutes budget looks tight this month so linux only would be fine for now ' +
  'also reminder to rotate keys after review finishes thanks for setting up the test server ' +
  'coffee tea water juice pasta rice bread cheese apple banana orange grape melon lemon lime ' +
  'monday tuesday wednesday thursday friday saturday sunday morning evening night midnight noon ' +
  'timeline composer sidebar avatar receipt typing presence encryption index worker frame paint'
).split(' ');

const sentence = (n) => {
  const w = [];
  for (let i = 0; i < n; i += 1) w.push(pick(WORDS));
  w[0] = w[0][0].toUpperCase() + w[0].slice(1);
  return `${w.join(' ')}${pick(['.', '.', '.', '!', '?', ''])}`;
};

const EMOJI = ['👍', '😄', '🎉', '🤔', '❤️', '🔥', '👀', '😅'];

const makeBody = () => {
  const roll = rand();
  if (roll < 0.55) return sentence(between(2, 12));
  if (roll < 0.8) return `${sentence(between(8, 25))} ${sentence(between(4, 15))}`;
  if (roll < 0.86) return `${sentence(between(3, 8))} ${pick(EMOJI)}`;
  if (roll < 0.9) return `${sentence(5)} https://example.org/${between(1, 9999)}/${pick(WORDS)}`;
  if (roll < 0.94) {
    return `${sentence(6)}\n\n${sentence(10)}\n\n${sentence(7)}`;
  }
  if (roll < 0.97) return `**${sentence(3)}** ${sentence(8)} _${sentence(2)}_`;
  return `${sentence(4)}\n\`\`\`js\nconst x = ${between(1, 99)};\nconsole.log(x * ${between(2, 9)});\n\`\`\``;
};

const mdToHtml = (body) => {
  let html = body
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  html = html.replace(/```js\n([\s\S]*?)```/g, '<pre><code class="language-js">$1</code></pre>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/_(.+?)_/g, '<em>$1</em>');
  html = html.replace(/\n\n/g, '<br><br>');
  return html;
};

/* ---------- images ---------- */
const makePng = (big = false) => {
  const w = big ? between(1600, 3200) : between(320, 1280);
  const h = big ? between(1200, 2400) : between(240, 960);
  const rgba = new Uint8Array(w * h * 4);
  const r0 = between(20, 235);
  const g0 = between(20, 235);
  const b0 = between(20, 235);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const t = ((x * 7) ^ (y * 3)) & 63;
      rgba[i] = (r0 + t) & 255;
      rgba[i + 1] = (g0 + (x >> 3)) & 255;
      rgba[i + 2] = (b0 + (y >> 3)) & 255;
      rgba[i + 3] = 255;
    }
  }
  const png = UPNG.encode([rgba.buffer], w, h, 64);
  // blurhash from a downscaled sample
  const sw = 32;
  const sh = Math.max(1, Math.round((h / w) * 32));
  const sample = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      const sx = Math.floor((x / sw) * w);
      const sy = Math.floor((y / sh) * h);
      const si = (sy * w + sx) * 4;
      const di = (y * sw + x) * 4;
      sample[di] = rgba[si];
      sample[di + 1] = rgba[si + 1];
      sample[di + 2] = rgba[si + 2];
      sample[di + 3] = 255;
    }
  }
  const blurhash = blurhashEncode(sample, sw, sh, 4, 3);
  return { buffer: new Uint8Array(png), w, h, blurhash };
};

/* ---------- clients ---------- */
const clients = new Map();

const startClient = async (key) => {
  if (clients.has(key)) return clients.get(key);
  const s = sessions[key];
  if (!s) throw new Error(`no session ${key}`);
  const client = sdk.createClient({
    baseUrl: HS,
    accessToken: s.accessToken,
    userId: s.userId,
    deviceId: s.deviceId,
    timelineSupport: true,
    logger: quietLogger,
  });
  await client.initRustCrypto({ useIndexedDB: false });
  client.on(sdk.RoomMemberEvent.Membership, (_ev, member) => {
    if (member.userId === s.userId && member.membership === 'invite') {
      client.joinRoom(member.roomId).catch(() => undefined);
    }
  });
  await client.startClient({ initialSyncLimit: 1, lazyLoadMembers: true });
  await new Promise((resolve) => {
    const handler = (state) => {
      if (state === 'PREPARED') {
        client.removeListener(sdk.ClientEvent.Sync, handler);
        resolve();
      }
    };
    client.on(sdk.ClientEvent.Sync, handler);
  });
  clients.set(key, client);
  return client;
};

const stopAll = () => {
  for (const c of clients.values()) c.stopClient();
};

const waitForMembers = async (client, roomId, userIds, timeoutMs = 180000) => {
  const start = Date.now();
  for (;;) {
    const room = client.getRoom(roomId);
    const joined = new Set(room?.getJoinedMembers().map((m) => m.userId) ?? []);
    if (userIds.every((u) => joined.has(u))) return;
    if (Date.now() - start > timeoutMs) throw new Error(`members did not join ${roomId}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};

const ENCRYPTION_STATE = {
  type: 'm.room.encryption',
  state_key: '',
  content: { algorithm: 'm.megolm.v1.aes-sha2' },
};

const setDirect = async (client, peerId, roomId) => {
  const existing = client.getAccountData('m.direct')?.getContent() ?? {};
  const list = new Set(existing[peerId] ?? []);
  list.add(roomId);
  await client.setAccountData('m.direct', { ...existing, [peerId]: [...list] });
};

const createRoomWithRetry = async (owner, opts) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await owner.createRoom(opts);
    } catch (e) {
      const wait = e?.data?.retry_after_ms ?? e?.retryAfterMs;
      if (e?.httpStatus === 429 && attempt < 20) {
        await new Promise((r) => setTimeout(r, (wait ?? 5000) + 500));
        continue;
      }
      throw e;
    }
  }
};

const createRoom = async (owner, spec) => {
  const inviteIds = spec.members.map((k) => sessions[k].userId);
  await Promise.all(spec.members.map((k) => startClient(k)));
  const res = await createRoomWithRetry(owner, {
    visibility: 'private',
    preset: spec.direct ? 'trusted_private_chat' : 'private_chat',
    is_direct: !!spec.direct,
    invite: inviteIds,
    name: spec.direct ? undefined : spec.name,
    initial_state: spec.encrypted ? [ENCRYPTION_STATE] : [],
  });
  const { room_id: roomId } = res;
  if (spec.direct) {
    await setDirect(owner, inviteIds[0], roomId);
    const peerClient = await startClient(spec.members[0]);
    await waitForMembers(owner, roomId, inviteIds);
    await setDirect(peerClient, owner.getUserId(), roomId);
  } else {
    await waitForMembers(owner, roomId, inviteIds);
  }
  return roomId;
};

/* ---------- sending ---------- */
const sendText = async (client, roomId, body, opts = {}) => {
  const content = { msgtype: 'm.text', body };
  if (/[*_`]/.test(body)) {
    content.format = 'org.matrix.custom.html';
    content.formatted_body = mdToHtml(body);
  }
  if (opts.replyTo) {
    content['m.relates_to'] = { 'm.in_reply_to': { event_id: opts.replyTo } };
  }
  const r = await client.sendMessage(roomId, content);
  return r.event_id;
};

const sendImage = async (client, roomId, encrypted, big = false) => {
  const { buffer, w, h, blurhash } = makePng(big);
  const name = `photo-${between(1000, 9999)}.png`;
  const info = { mimetype: 'image/png', w, h, size: buffer.byteLength, 'xyz.amorgan.blurhash': blurhash };
  let content;
  if (encrypted) {
    const enc = await encryptAttachment(buffer.buffer);
    const up = await client.uploadContent(new Uint8Array(enc.data), {
      type: 'application/octet-stream',
      includeFilename: false,
    });
    content = { msgtype: 'm.image', body: name, info, file: { url: up.content_uri, ...enc.info } };
  } else {
    const up = await client.uploadContent(buffer, { type: 'image/png', name, includeFilename: false });
    content = { msgtype: 'm.image', body: name, info, url: up.content_uri };
  }
  const r = await client.sendMessage(roomId, content);
  return r.event_id;
};

const sendReaction = async (client, roomId, eventId) => {
  await client.sendEvent(roomId, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: pick(EMOJI) },
  });
};

const sendEdit = async (client, roomId, eventId) => {
  const body = makeBody();
  await client.sendMessage(roomId, {
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
  });
};

const fillRoom = async (roomId, spec) => {
  const senderKeys = spec.senders;
  const senders = await Promise.all(senderKeys.map((k) => startClient(k)));
  const recent = [];
  let sent = 0;
  let images = 0;
  const started = Date.now();
  const concurrency = 4;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= spec.count) return;
      const client = senders[i % senders.length];
      try {
        let eventId;
        if (rand() < spec.imageRatio) {
          eventId = await sendImage(client, roomId, spec.encrypted, !!spec.bigImages);
          images += 1;
        } else {
          const replyTo = rand() < 0.12 && recent.length ? pick(recent) : undefined;
          eventId = await sendText(client, roomId, makeBody(), { replyTo });
        }
        recent.push(eventId);
        if (recent.length > 30) recent.shift();
        if (rand() < 0.06) await sendReaction(pick(senders), roomId, eventId);
        if (rand() < 0.03) await sendEdit(client, roomId, eventId);
        sent += 1;
        if (sent % 100 === 0) {
          const rate = (sent / ((Date.now() - started) / 1000)).toFixed(1);
          console.log(`  ${spec.key}: ${sent}/${spec.count} (${images} images, ${rate}/s)`);
        }
      } catch (e) {
        console.error(`  send failed in ${spec.key}: ${String(e?.message ?? e).slice(0, 120)}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  // read receipts from every peer on the last event
  for (const client of senders) {
    const room = client.getRoom(roomId);
    const last = room?.getLiveTimeline().getEvents().at(-1);
    if (last && client.getUserId() !== sessions['seed'].userId) {
      await client.sendReadReceipt(last).catch(() => undefined);
    }
  }
  console.log(`  ${spec.key}: done, ${sent} events, ${images} images`);
};

/* ---------- room specs ---------- */
const PEERS = ['perf-peer-1/dev-a', 'perf-peer-2/dev-a', 'perf-peer-3/dev-a', 'perf-peer-4/dev-a', 'perf-peer-5/dev-a', 'perf-peer-6/dev-a'];
const SPECS = [
  {
    key: 'dm-peer1',
    direct: true,
    encrypted: true,
    members: ['perf-peer-1/dev-a'],
    senders: ['seed', 'perf-peer-1/dev-a', 'perf-peer-1/dev-b'],
    count: 3000,
    imageRatio: 0.02,
  },
  {
    key: 'dm-peer2-media',
    direct: true,
    encrypted: true,
    members: ['perf-peer-2/dev-a'],
    senders: ['seed', 'perf-peer-2/dev-a'],
    count: 600,
    imageRatio: 0.25,
  },
  {
    key: 'dm-peer3-small',
    direct: true,
    encrypted: true,
    members: ['perf-peer-3/dev-a'],
    senders: ['seed', 'perf-peer-3/dev-a'],
    count: 150,
    imageRatio: 0.03,
  },
  {
    key: 'group-7',
    name: 'Perf Group (encrypted)',
    encrypted: true,
    members: PEERS,
    senders: ['seed', ...PEERS, 'perf-peer-1/dev-b'],
    count: 3000,
    imageRatio: 0.03,
  },
  {
    key: 'group-small',
    name: 'Perf Small Group (encrypted)',
    encrypted: true,
    members: ['perf-peer-2/dev-a', 'perf-peer-3/dev-a', 'perf-peer-4/dev-a'],
    senders: ['seed', 'perf-peer-2/dev-a', 'perf-peer-3/dev-a', 'perf-peer-4/dev-a'],
    count: 400,
    imageRatio: 0.03,
  },
  {
    key: 'group-media-heavy',
    name: 'Perf Media Heavy (encrypted)',
    encrypted: true,
    members: ['perf-peer-2/dev-a', 'perf-peer-3/dev-a', 'perf-peer-4/dev-a'],
    senders: ['seed', 'perf-peer-2/dev-a', 'perf-peer-3/dev-a', 'perf-peer-4/dev-a'],
    count: 400,
    imageRatio: 0.5,
    bigImages: true,
  },
  {
    key: 'control-plain',
    name: 'Perf Control (unencrypted)',
    encrypted: false,
    members: PEERS,
    senders: ['seed', ...PEERS],
    count: 3000,
    imageRatio: 0.03,
  },
];

const PUBLIC_ROOMS = [];

/* ---------- commands ---------- */
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const cmdSeed = async () => {
  const only = flag('only');
  const owner = await startClient('seed');
  console.log('owner synced');
  for (const spec of SPECS) {
    if (only && spec.key !== only) continue;
    if (!rooms[spec.key]) {
      console.log(`creating ${spec.key}`);
      rooms[spec.key] = await createRoom(owner, spec);
      saveRooms();
    }
    const roomId = rooms[spec.key];
    if (rooms[`filled:${spec.key}`]) {
      console.log(`skipping ${spec.key} (already filled)`);
      continue;
    }
    console.log(`filling ${spec.key}`);
    await fillRoom(roomId, spec);
    rooms[`filled:${spec.key}`] = true;
    saveRooms();
  }
  if (!only) {
    for (const alias of PUBLIC_ROOMS) {
      try {
        const r = await owner.joinRoom(alias);
        rooms[`public:${alias}`] = r.roomId;
        saveRooms();
        console.log(`joined ${alias}`);
      } catch (e) {
        console.error(`join ${alias} failed: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    }
  }
  console.log('seed complete');
};

// Peer activity: typing, message, read receipt at an interval. Simulates a live conversation.
const cmdActivity = async () => {
  const key = flag('room', 'dm-peer1');
  const interval = Number(flag('interval', '8')) * 1000;
  const duration = Number(flag('duration', '600')) * 1000;
  const roomId = rooms[key];
  if (!roomId) throw new Error(`unknown room ${key}`);
  const spec = SPECS.find((s) => s.key === key);
  const peerKeys = spec.senders.filter((k) => k !== 'seed');
  const peers = await Promise.all(peerKeys.map((k) => startClient(k)));
  console.log(`activity in ${key} every ${interval / 1000}s for ${duration / 1000}s`);
  const end = Date.now() + duration;
  let n = 0;
  while (Date.now() < end) {
    const client = pick(peers);
    await client.sendTyping(roomId, true, 6000).catch(() => undefined);
    await new Promise((r) => setTimeout(r, between(1500, 4000)));
    await client.sendTyping(roomId, false, 0).catch(() => undefined);
    const eventId = await sendText(client, roomId, makeBody()).catch(() => undefined);
    n += 1;
    // another peer reads and sometimes reacts
    const reader = pick(peers);
    const last = reader.getRoom(roomId)?.getLiveTimeline().getEvents().at(-1);
    if (last) await reader.sendReadReceipt(last).catch(() => undefined);
    if (eventId && rand() < 0.3) await sendReaction(reader, roomId, eventId).catch(() => undefined);
    if (n % 10 === 0) console.log(`  ${n} activity rounds`);
    await new Promise((r) => setTimeout(r, interval));
  }
  console.log(`activity done: ${n} rounds`);
};

// Burst: many events arriving quickly (tests live-arrival cost).
const cmdBurst = async () => {
  const key = flag('room', 'group-7');
  const count = Number(flag('count', '50'));
  const roomId = rooms[key];
  const spec = SPECS.find((s) => s.key === key);
  // Default burst traffic is mostly text (imageRatio 0.05), which for a
  // small --count sends ~0-1 images regardless of the room's own spec. Pass
  // --images to burst at the room's own imageRatio instead (e.g. 0.5 for
  // group-media-heavy, so a 30-event burst is ~50% large encrypted images).
  const imageRatio = has('images') ? spec.imageRatio : 0.05;
  await fillRoom(roomId, { ...spec, count, imageRatio });
};

// Many small encrypted rooms, to make sidebar/room-list costs measurable.
const cmdManyRooms = async () => {
  const count = Number(flag('count', '60'));
  const owner = await startClient('seed');
  const peers = ['perf-peer-4/dev-a', 'perf-peer-5/dev-a', 'perf-peer-6/dev-a'];
  await Promise.all(peers.map((k) => startClient(k)));
  for (let i = 0; i < count; i += 1) {
    const key = `many-${String(i).padStart(3, '0')}`;
    if (rooms[key]) continue;
    const spec = { key, name: `Perf Room ${i}`, encrypted: true, members: peers.slice(0, 1 + (i % 3)), senders: ['seed', ...peers.slice(0, 1 + (i % 3))], count: 8 + (i % 5), imageRatio: 0 };
    rooms[key] = await createRoom(owner, spec);
    saveRooms();
    await fillRoom(rooms[key], spec);
    rooms[`filled:${key}`] = true;
    saveRooms();
    if (i % 10 === 9) console.log(`  many-rooms: ${i + 1}/${count}`);
  }
  console.log('many-rooms complete');
};

const cmdStatus = async () => {
  const owner = await startClient('seed');
  for (const [key, roomId] of Object.entries(rooms)) {
    const room = owner.getRoom(roomId);
    console.log(key, roomId, room ? `${room.getJoinedMemberCount()} members` : 'not joined');
  }
};

try {
  if (cmd === 'seed') await cmdSeed();
  else if (cmd === 'activity') await cmdActivity();
  else if (cmd === 'burst') await cmdBurst();
  else if (cmd === 'status') await cmdStatus();
  else if (cmd === 'many-rooms') await cmdManyRooms();
  else {
    console.error('commands: seed | activity | burst | status | many-rooms');
    process.exit(1);
  }
} catch (e) {
  console.error('failed:', String(e?.message ?? e).slice(0, 300));
  process.exitCode = 1;
} finally {
  stopAll();
  setTimeout(() => process.exit(process.exitCode ?? 0), 1000);
}
