// A disposable homeserver, with one Matrix peer and room per desktop job.
import { spawn, execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { directChat, friendsView } from '../../web/tests/support/dmReads.mjs';
import { device, eventually, png } from '../../web/tests/support/homeserver.mjs';
import { hasKey } from './lease.mjs';

const image = 'matrixdotorg/synapse@sha256:b425a347880b59350e76cee66da0a0aa68476b564c356952a9597f2e3fc2cfcc'; // 1.166.0
const serverName = 'desktop-smoke.test';
const random = () => randomBytes(24).toString('hex');
// In CI each job has a key of its own, whose SHA-256 is in this folder (lease.mjs). Run by
// hand, one key for all is written into the lease.
const keys = process.env.SMOKE_KEYS;
const lease = keys ? undefined : random();
const directory = process.argv[2];
const cloudflared = process.argv[3];
const lanes = (process.env.SMOKE_LANES ?? 'windows,macos').split(',');
const sfuPort = Number(process.env.SMOKE_SFU_PORT ?? 17880);
const container = `dirac-smoke-${random().slice(0, 12)}`;
const data = join(directory, 'synapse');
const registration = random();
const sfuSecret = random();
const rooms = new Map();
const asked = [];
let bridge;
let tunnel;
let upstream;
let publicUrl;
let stopping = false;

function docker(args) {
  return execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 }).toString().trim();
}

function stop() {
  if (stopping) return;
  stopping = true;
  // Their reading of the direct chat keeps the process up.
  rooms.forEach((lane) => lane.view.close());
  tunnel?.kill();
  bridge?.closeAllConnections();
  bridge?.close();
  try { docker(['rm', '-f', container]); } catch { /* The container may never have started. */ }
}

process.once('SIGINT', () => { stop(); process.exitCode = 1; });
process.once('SIGTERM', () => { stop(); process.exitCode = 1; });

function respond(response, status, data = {}) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  response.end(JSON.stringify(data));
}

const token = (subject, room) => {
  const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    iss: 'desktop-smoke', sub: subject, nbf: now - 5, exp: now + 300,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true },
  })}`;
  return `${payload}.${createHmac('sha256', sfuSecret).update(payload).digest('base64url')}`;
};

async function issueToken(request, response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16_384) return respond(response, 413);
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const room = data.room_id ?? data.room;
  const openid = data.openid_token;
  if (openid?.matrix_server_name !== serverName || typeof openid.access_token !== 'string') {
    return respond(response, 403);
  }
  // Exchange against this Synapse only. Never resolve a host named in a request.
  const lookup = new URL('/_matrix/federation/v1/openid/userinfo', upstream);
  lookup.searchParams.set('access_token', openid.access_token);
  const reply = await fetch(lookup, { signal: AbortSignal.timeout(8_000) });
  if (!reply.ok) return respond(response, 403);
  const { sub: user } = await reply.json();
  const lane = Array.from(rooms.values()).find((entry) => entry.room === room && entry.userId === user);
  if (!lane || (data.member?.claimed_user_id && data.member.claimed_user_id !== user)) {
    return respond(response, 403);
  }
  lane.rtcTokenIssued = true;
  respond(response, 200, {
    url: `ws://127.0.0.1:${sfuPort}`,
    jwt: token(`${user}:${data.member?.claimed_device_id ?? data.device_id}`, room),
  });
}

async function serve(request, response) {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/.well-known/matrix/client') {
    return respond(response, 200, {
      'm.homeserver': { base_url: publicUrl },
      'org.matrix.msc4143.rtc_foci': [{ type: 'livekit', livekit_service_url: `${publicUrl}/sfu` }],
    });
  }
  if (path === '/sfu/get_token' || path === '/sfu/sfu/get') {
    if (request.method === 'OPTIONS') return respond(response, 200);
    if (request.method === 'POST') return issueToken(request, response);
  }
  if (/^\/_matrix\/client\/(v1|unstable\/org\.matrix\.msc4143)\/rtc\/transports$/.test(path)) {
    return respond(response, 200, {
      rtc_transports: [{ type: 'livekit', livekit_service_url: `${publicUrl}/sfu` }],
    });
  }
  const match = /^\/lease\/([a-z]+)(\/done|\/direct|\/message|\/ring|\/hangup|\/note)?$/.exec(path);
  if (match) {
    const lane = rooms.get(match[1]);
    const { authorization } = request.headers;
    const known = keys ? hasKey(keys, match[1], authorization) : authorization === `Bearer ${lease}`;
    if (!known || !lane) return respond(response, 404);
    if (match[2] === '/direct' && request.method === 'POST') {
      // The peer writes into the direct chat and says when it sees that read.
      const eventId = await lane.chat.write();
      const sent = performance.now();
      const read = await lane.view.readOf(eventId);
      const took = Math.round(performance.now() - sent);
      if (read) return respond(response, 200, { read, took });
      // Whether the read never came, or only the peer was not told of it.
      const again = await friendsView(lane.chat);
      const late = await again.readOf(eventId, { timeout: 1_000 });
      await again.close();
      const since = (time) => time && Math.round(time - sent);
      const requests = asked
        .filter((entry) => (entry.answered ?? entry.dropped ?? Infinity) > sent - 1_000)
        .map(({ kind, at, answered, dropped, status }) =>
          ({ kind, at: since(at), answered: since(answered), dropped: since(dropped), status }));
      return respond(response, 200, { read, took, late, requests });
    }
    if (match[2] === '/note' && request.method === 'POST') {
      // Where a job is, in this job's log: the log of a runner that hangs is lost.
      let note = '';
      for await (const chunk of request) note = (note + chunk).slice(0, 2_000);
      console.log(`${new Date().toISOString()} ${match[1]}: ${JSON.stringify(note)}`);
      return respond(response, 200);
    }
    // A chat the app never opened: the peer writes or calls there.
    if (match[2] === '/message' && request.method === 'POST') {
      const text = `Meet at the trailhead ${random().slice(0, 6)}`;
      return respond(response, 200, { text, event: await lane.peer.send(lane.unopened, text) });
    }
    if ((match[2] === '/ring' || match[2] === '/hangup') && request.method === 'POST') {
      const key = `_${lane.peer.userId}_${lane.peer.deviceId}_m.call`;
      const { event_id: membership } = await lane.peer.setState(lane.unopened, 'org.matrix.msc3401.call.member', key,
        match[2] === '/hangup' ? {} : {
          application: 'm.call', call_id: '', scope: 'm.room', device_id: lane.peer.deviceId,
          membershipID: `${lane.peer.userId}:${lane.peer.deviceId}`, created_ts: Date.now(), expires: 14_400_000,
          focus_active: { type: 'livekit', focus_selection: 'multi_sfu' }, foci_preferred: [],
        });
      if (match[2] === '/ring') {
        await lane.peer.sendEvent(lane.unopened, 'org.matrix.msc4075.rtc.notification', {
          'm.mentions': { user_ids: [], room: true }, notification_type: 'ring',
          'm.relates_to': { rel_type: 'm.reference', event_id: membership }, sender_ts: Date.now(), lifetime: 90_000,
        });
      }
      return respond(response, 200);
    }
    if (match[2] && request.method === 'POST') {
      lane.done = true;
      return respond(response, 200);
    }
    if (!match[2] && request.method === 'GET') {
      const { peer, done, chat, view, ...details } = lane;
      return respond(response, 200, { ...details, sfuSecret, sfuPort });
    }
  }
  // The registration endpoint, Synapse admin API and federation listener are
  // never available through the tunnel.
  if (!/^\/_matrix\/(client|media)\//.test(path) || /\/register(?:\/|$)/.test(path)) {
    return respond(response, 404);
  }
  // What reaches the homeserver of the app's syncs and reads, for a read that
  // is missed: what was asked, when, and how long its answer took to leave.
  const kind = path.endsWith('/sync') ? 'sync' : /\/(read_markers|receipt\/.*)$/.test(path) ? 'read' : undefined;
  if (kind && request.method === 'POST') {
    const entry = { kind, at: performance.now() };
    asked.push(entry);
    if (asked.length > 200) asked.shift();
    response.once('finish', () => { entry.answered = performance.now(); entry.status = response.statusCode; });
    response.once('close', () => { if (!entry.answered) entry.dropped = performance.now(); });
  }
  const forward = http.request(`${upstream}${request.url}`, {
    method: request.method,
    headers: { ...request.headers, host: new URL(upstream).host },
  }, (reply) => {
    response.writeHead(reply.statusCode, { ...reply.headers, 'cache-control': 'no-store' });
    reply.pipe(response);
  });
  forward.on('error', () => {
    if (!response.headersSent) respond(response, 502);
    else response.destroy();
  });
  response.once('close', () => forward.destroy());
  request.pipe(forward);
}

async function startSynapse() {
  mkdirSync(data, { mode: 0o700, recursive: true });
  const mount = `${data}:/data`;
  const identity = ['-e', `UID=${process.getuid()}`, '-e', `GID=${process.getgid()}`];
  docker(['run', '--rm', '-v', mount, ...identity, '-e', `SYNAPSE_SERVER_NAME=${serverName}`,
    '-e', 'SYNAPSE_REPORT_STATS=no', image, 'generate']);
  writeFileSync(join(data, 'homeserver.yaml'), `server_name: ${serverName}
report_stats: false
listeners:
  - port: 8008
    tls: false
    type: http
    x_forwarded: true
    resources:
      - names: [client, federation]
database:
  name: sqlite3
  args:
    database: /data/homeserver.db
log_config: /data/${serverName}.log.config
signing_key_path: /data/${serverName}.signing.key
media_store_path: /data/media_store
registration_shared_secret: ${registration}
enable_registration: false
federation_domain_whitelist: []
suppress_key_server_warning: true
max_event_delay_duration: 24h
experimental_features:
  msc3266_enabled: true
  msc4222_enabled: true
  msc4354_enabled: true
  msc4143_enabled: true
rc_message: {per_second: 1000, burst_count: 10000}
rc_registration: {per_second: 100, burst_count: 1000}
rc_room_creation: {per_second: 100, burst_count: 1000}
rc_delayed_event_mgmt: {per_second: 100, burst_count: 1000}
rc_login:
  address: {per_second: 100, burst_count: 1000}
  account: {per_second: 100, burst_count: 1000}
  failed_attempts: {per_second: 100, burst_count: 1000}
rc_joins:
  local: {per_second: 100, burst_count: 1000}
  remote: {per_second: 100, burst_count: 1000}
rc_invites:
  per_room: {per_second: 100, burst_count: 1000}
  per_user: {per_second: 100, burst_count: 1000}
`);
  docker(['run', '-d', '--name', container, '--label', 'dirac.build=desktop-smoke',
    '--log-opt', 'max-size=5m', '-p', '127.0.0.1::8008', '-v', mount, ...identity, image]);
  upstream = `http://${docker(['port', container, '8008/tcp'])}`;
  const healthy = async (origin) => eventually(async () => {
    try {
      const reply = await fetch(`${origin}/_matrix/client/versions`, { signal: AbortSignal.timeout(5_000) });
      return reply.ok && (await reply.json()).versions?.includes('v1.12');
    } catch { return false; }
  }, { timeout: 65_000, every: 1_000 });
  await healthy(upstream);
  for (const platform of lanes) {
    const account = { user: `smoke_${platform}`, password: random() };
    const peerAccount = { user: `peer_${platform}`, password: random() };
    for (const { user, password } of [account, peerAccount]) {
      docker(['exec', container, 'register_new_matrix_user', '-c', '/data/homeserver.yaml',
        '--no-admin', '-u', user, '-p', password, 'http://127.0.0.1:8008']);
    }
    const owner = await device(upstream, account);
    const peer = await device(upstream, peerAccount);
    const roomName = `Desktop Smoke ${platform}`;
    const room = await owner.createRoom({ name: roomName, preset: 'private_chat', invite: [peer.userId] });
    await peer.join(room);
    await peer.put(`/profile/${encodeURIComponent(peer.userId)}/displayname`, { displayname: 'Frank Peer' });
    const avatar = await peer.upload(png(96, [192, 48, 224]));
    await peer.put(`/profile/${encodeURIComponent(peer.userId)}/avatar_url`, { avatar_url: avatar });
    const unopened = await owner.createRoom({
      preset: 'trusted_private_chat', is_direct: true, invite: [peer.userId],
    });
    await peer.join(unopened);
    const chat = await directChat(upstream, account, peerAccount);
    await owner.setAccountData('m.direct', { [peer.userId]: [chat.roomId, unopened] });
    rooms.set(platform, {
      unopened, chat, view: await friendsView(chat), direct: chat.roomId,
      account, peerAccount, peer, room, roomName, userId: owner.userId,
      outgoing: `desktop says ${random().slice(0, 12)}`, incoming: `peer says ${random().slice(0, 12)}`,
      replied: false, inCall: false, rtcTokenIssued: false, done: false,
    });
  }
  return healthy;
}

function startQuickTunnel(localUrl) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('quick tunnel address')), 60_000);
    tunnel = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', localUrl],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    tunnel.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    tunnel.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('quick tunnel exited'));
    });
    let buffer = '';
    tunnel.stderr.on('data', (chunk) => {
      buffer = (buffer + chunk).slice(-4096);
      const url = buffer.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve(url);
      }
    });
  });
}

async function startBridge(healthy) {
  bridge = http.createServer((request, response) => {
    serve(request, response).catch(() => {
      if (!response.headersSent) respond(response, 500);
      else response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    bridge.once('error', reject);
    bridge.listen(0, '127.0.0.1', resolve);
  });
  const localUrl = `http://127.0.0.1:${bridge.address().port}`;
  if (!cloudflared) {
    await healthy(localUrl);
    return localUrl;
  }

  // Keep the prepared Synapse while retrying the separate quick tunnel.
  for (let attempt = 1; ; attempt += 1) {
    let phase = 'start';
    try {
      const url = await startQuickTunnel(localUrl);
      phase = 'health probe';
      await healthy(url);
      return url;
    } catch (error) {
      tunnel?.kill();
      tunnel = undefined;
      console.log(`fixture quick tunnel attempt ${attempt} failed during ${phase}`);
      if (attempt === 3 || stopping) throw error;
      await delay(attempt * 5_000);
      if (stopping) throw error;
    }
  }
}

let checkpoint = 'start Synapse and provision accounts';
try {
  const healthy = await startSynapse();
  checkpoint = 'start and probe the fixture endpoint';
  publicUrl = await startBridge(healthy);
  writeFileSync(join(directory, 'lease.json'), JSON.stringify({ url: publicUrl, lease }), { mode: 0o600 });
  console.log('fixture ready');
  checkpoint = 'run Matrix peers';
  while (!stopping && !Array.from(rooms.values()).every((lane) => lane.done)) {
    if (tunnel?.exitCode !== null && tunnel) throw new Error('quick tunnel closed');
    for (const lane of rooms.values()) {
      if (lane.done) continue;
      if (!lane.replied && (await lane.peer.latest(lane.room, 20)).some((event) =>
        event.type === 'm.room.message' && event.sender === lane.userId && event.content?.body === lane.outgoing)) {
        await lane.peer.send(lane.room, lane.incoming);
        lane.replied = true;
        console.log('peer read the desktop message and replied');
      }
      const state = await lane.peer.get(`/rooms/${encodeURIComponent(lane.room)}/state`);
      lane.inCall = state.some((event) =>
        ['org.matrix.msc3401.call.member', 'org.matrix.msc4143.rtc.member'].includes(event.type) &&
        event.sender === lane.userId && Object.keys(event.content ?? {}).length > 0);
    }
    await delay(500);
  }
} catch {
  console.error(`fixture failed to ${checkpoint}`);
  // This tail can contain local paths and Matrix data. Use opt-in on a local rig only.
  if (process.env.SMOKE_DEBUG === '1') {
    try { console.error(docker(['logs', '--tail', '30', container])); } catch { /* No runtime log. */ }
  }
  process.exitCode = 1;
} finally {
  stop();
}
