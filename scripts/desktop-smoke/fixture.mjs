// A disposable homeserver, with one Matrix peer and room per desktop job.
import { spawn, execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { previewTitle, provisionMedia } from './media-fixture.mjs';
import { device, eventually } from '../../web/tests/support/homeserver.mjs';

const image = 'matrixdotorg/synapse@sha256:b425a347880b59350e76cee66da0a0aa68476b564c356952a9597f2e3fc2cfcc'; // 1.166.0
const serverName = 'desktop-smoke.test';
const random = () => randomBytes(24).toString('hex');
const lease = random();
const directory = process.argv[2];
const cloudflared = process.argv[3];
const lanes = (process.env.SMOKE_LANES ?? 'windows,macos').split(',');
const sfuPort = Number(process.env.SMOKE_SFU_PORT ?? 17880);
const container = `dirac-smoke-${random().slice(0, 12)}`;
const data = join(directory, 'synapse');
const registration = random();
const sfuSecret = random();
const rooms = new Map();
const sessions = new Map();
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
  const url = new URL(request.url, 'http://localhost');
  const path = url.pathname;
  const session = sessions.get(request.headers.authorization);
  if (path.endsWith('/media/preview_url') && session?.media?.previewUrl === url.searchParams.get('url')) {
    return respond(response, 200, {
      'og:title': previewTitle, 'og:description': 'A test link preview.', 'og:image': session.media.preview,
      'og:image:width': 64, 'og:image:height': 64, 'og:image:type': 'image/png',
    });
  }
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
  const match = /^\/lease\/([a-z]+)(\/done|\/pulse|\/restart-room)?$/.exec(path);
  if (match) {
    const lane = rooms.get(match[1]);
    if (request.headers.authorization !== `Bearer ${lease}` || !lane) return respond(response, 404);
    if (match[2] === '/done' && request.method === 'POST') {
      lane.done = true;
      return respond(response, 200);
    }
    if (match[2] === '/pulse' && request.method === 'POST') {
      const body = `Smoke sync ${random().slice(0, 12)}`;
      await lane.peer.send(lane.room, body);
      return respond(response, 200, { body });
    }
    if (match[2] === '/restart-room' && request.method === 'POST') {
      const roomName = `Smoke Restart ${random().slice(0, 8)}`;
      const room = await lane.owner.createRoom({ name: roomName, preset: 'private_chat' });
      return respond(response, 200, { room, roomName });
    }
    if (!match[2] && request.method === 'GET') {
      const { owner, peer, done, media, syncTimeouts, activeSync, ...details } = lane;
      const activePolls = Array.from(activeSync.values(), ({ started, timeout }) => ({
        timeout, ms: Date.now() - started,
      }));
      return respond(response, 200, {
        ...details, vault: media.vault, vaultName: media.vaultName,
        mediaIds: media.mediaIds, syncTimeouts: [...syncTimeouts], activePolls, sfuSecret, sfuPort,
      });
    }
  }
  // The registration endpoint, Synapse admin API and federation listener are
  // never available through the tunnel.
  if (!/^\/_matrix\/(client|media)\//.test(path) || /\/register(?:\/|$)/.test(path)) {
    return respond(response, 404);
  }
  const sync = session && path.endsWith('/sync');
  const started = Date.now();
  const timeout = Number(url.searchParams.get('timeout'));
  if (sync) {
    session.syncTimeouts.add(timeout);
    session.activeSync.set(request, { started, timeout });
  }
  const forward = http.request(`${upstream}${request.url}`, {
    method: request.method,
    headers: { ...request.headers, host: new URL(upstream).host },
  }, (reply) => {
    response.writeHead(reply.statusCode, { ...reply.headers, 'cache-control': 'no-store' });
    if (path.endsWith('/login') && request.method === 'POST' && reply.statusCode === 200) {
      const chunks = [];
      reply.on('data', (chunk) => chunks.push(chunk));
      reply.on('end', () => {
        try {
          const { user_id, access_token } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const lane = Array.from(rooms.values()).find((entry) => entry.userId === user_id);
          if (lane && typeof access_token === 'string') sessions.set(`Bearer ${access_token}`, lane);
        } catch { /* Leave the homeserver's response untouched. */ }
      });
    }
    if (session) {
      reply.on('end', () => {
        if (sync) {
          session.syncReplies.push({ status: reply.statusCode, timeout, ms: Date.now() - started });
          if (session.syncReplies.length > 30) session.syncReplies.shift();
        }
        if (reply.statusCode >= 400) {
          const kind = path.includes('/media/') ? 'media' : sync ? 'sync' : path.split('/').filter(Boolean).slice(3, 5)[0];
          const key = `${request.method} ${kind ?? 'other'} ${reply.statusCode}`;
          session.failures[key] = (session.failures[key] ?? 0) + 1;
        }
      });
    }
    reply.pipe(response);
  });
  forward.on('error', () => {
    if (!response.headersSent) respond(response, 502);
    else response.destroy();
  });
  response.once('close', () => {
    if (sync) session.activeSync.delete(request);
    forward.destroy();
  });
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
  const healthy = async (origin) => {
    let last = 'no response';
    await eventually(async () => {
      try {
        const reply = await fetch(`${origin}/_matrix/client/versions`, { signal: AbortSignal.timeout(5_000) });
        last = `HTTP ${reply.status}`;
        return reply.ok && (await reply.json()).versions?.includes('v1.12');
      } catch (error) {
        const code = error.cause?.code;
        last = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'network failure';
        return false;
      }
    }, { timeout: 65_000, every: 1_000 }).catch((error) => {
      console.log(`fixture health probe ended with ${last}`);
      throw error;
    });
  };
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
    const media = await provisionMedia(owner, peer, room, platform);
    rooms.set(platform, {
      account, owner, peer, room, roomName, media, userId: owner.userId,
      syncTimeouts: new Set(), activeSync: new Map(), syncReplies: [], failures: {},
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
      if (attempt === 5 || stopping) throw error;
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
