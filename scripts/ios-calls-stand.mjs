#!/usr/bin/env node
// Everything a test of Dirac's own calls in an iOS simulator needs, on the Mac
// it runs on: a Synapse with open doors, a call service that gives tokens for
// a LiveKit server beside it, and that server. For throwaway machines
// (.github/workflows/ios-calls.yml): the accounts and keys are made anew each
// time and never leave them.
//
//   node scripts/ios-calls-stand.mjs <folder> -- <command> [arguments]
//
// starts all of it, runs the command with DIRAC_TEST_HOMESERVER and
// DIRAC_TEST_ACCOUNTS (three), and ends with what the command ended with. While
// the file FREEZE_FILE, which the command is told of, is there, the media
// server stands still; where it says `restart`, that server starts anew. With
// BAD_MEDIA=1 the first account reaches the media server through one that means
// harm (bad-media-server.mjs), which the file has `move` the room, also to
// `nowhere`, have all `rejoin`, or `unmute` what they published. With
// BAD_MEDIA=plain it calls the tracks unencrypted as well, and with
// BAD_MEDIA=disguised a microphone a screen, too. Told `late` it lets each offer of the app through
// 7.5 seconds later (LiveKit gives up after ten) and harms nothing else, until it is told `prompt`. How many it did it to is then
// in the file FREEZE_FILE.said; `republished` only asks how many tracks the app
// published once more.
// With LINE=1 the first account is sent to a port where the command itself has
// something that leads to the media server: LINE_PORTS names both.
// With PUBLIC_URL all three are also behind one port of this machine (GATE), for whatever leads from
// that address to it: an iPad is no part of this machine, and the app talks to it over https alone.
// With TUNNEL, which names Cloudflare's cloudflared, that address is a temporary one on the internet
// (quick-tunnel.mjs), for as long as this runs. Nothing prints it.
// The accounts are still made, and everything else asked, from here. Sound and pictures go to this
// machine's own addresses. The command finds the address in APP_HOMESERVER.
// WEB, a folder and a port with a comma between, has the web client in that folder served as well.
// MEDIA_LOG is where that server writes why it let somebody go.
// In the folder SHOTS it keeps what both servers wrote, and how busy the machine
// was, without a person, room, device, address, key or token (serverLog.mjs).
// With PACKETS=1 it has tcpdump write down when each packet of sound came to the media server and left
// it, into the file SOUND_LOG (soundPackets.mjs), which is kept in SHOTS, too; with PACKETS=pictures when
// each of a picture came. It needs to be root, or sudo without a password.
// LIVEKIT_SERVER is LiveKit's program, SYNAPSE_PYTHON a Python that has Synapse.

import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import {
  appendFileSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { loadavg, networkInterfaces } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { roomToken } from '../web/tests/support/mediaToken.mjs';
import { pictureFilter, soundFilter, soundPackets } from '../web/tests/support/soundPackets.mjs';
import { homeserverLine, mediaLine, newLines } from '../web/tests/support/serverLog.mjs';
import { badMediaServer } from './bad-media-server.mjs';
import { endsWithUs } from './ends-with.mjs';
import { known, quickTunnel } from './quick-tunnel.mjs';
import { testGate } from './test-gate.mjs';

const HOMESERVER = 24008;
const SERVICE = 24090;
const LIVEKIT = 24880;
const BAD_MEDIA = 24883;
const LINE = 24884;
const GATE = 24885;
const NAME = 'calls.test';

/**
 * The call service, which asks `homeserver` whose the OpenID token is and gives
 * a token for the media server. It answers the older of the two requests
 * alone, as `docs/calls.md` describes it. `livekit` is that server's address,
 * or gives the one for a user.
 */
export const callService = ({ homeserver, livekit, key, secret }) =>
  http.createServer(async (request, response) => {
    const answer = (status, data = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      response.end(JSON.stringify(data));
    };
    try {
      if (request.method === 'OPTIONS') return answer(200);
      if (request.url !== '/sfu/get' || request.method !== 'POST') return answer(404);
      let text = '';
      for await (const part of request) {
        text += part;
        if (text.length > 16_384) return answer(413);
      }
      const { room, openid_token: openid, device_id: device } = JSON.parse(text);
      const whose = new URL('/_matrix/federation/v1/openid/userinfo', homeserver);
      whose.searchParams.set('access_token', openid.access_token);
      const said = await fetch(whose, { signal: AbortSignal.timeout(8_000) });
      if (!said.ok) return answer(403);
      const { sub: user } = await said.json();
      const jwt = roomToken({ key, secret, identity: `${user}:${device}`, room });
      return answer(200, { url: typeof livekit === 'function' ? livekit(user) : livekit, jwt });
    } catch {
      return answer(400);
    }
  });

const answers = async (url, what, patience = 90_000) => {
  const end = Date.now() + patience;
  while (Date.now() < end) {
    if (await fetch(url).then((one) => one.ok, () => false)) return;
    await new Promise((next) => { setTimeout(next, 500); });
  }
  throw new Error(`${what} does not answer`);
};

/** What Synapse is told beyond what it writes itself: no limits, and where the calls go. */
const settings = (registration, homeserver, service) => `
listeners:
  - port: ${HOMESERVER}
    bind_addresses: ['127.0.0.1']
    type: http
    resources: [{names: [client, federation, openid]}]
registration_shared_secret: "${registration}"
public_baseurl: ${homeserver}/
serve_server_wellknown: false
trusted_key_servers: []
federation_domain_whitelist: []
rc_message: {per_second: 1000, burst_count: 1000}
rc_login: {address: {per_second: 1000, burst_count: 1000}, account: {per_second: 1000, burst_count: 1000}}
rc_joins: {local: {per_second: 1000, burst_count: 1000}}
rc_invites: {per_room: {per_second: 1000, burst_count: 1000}, per_user: {per_second: 1000, burst_count: 1000}}
rc_delayed_event_mgmt: {per_second: 1000, burst_count: 1000}
max_event_delay_duration: 24h
experimental_features: {msc3266_enabled: true, msc4222_enabled: true, msc4354_enabled: false}
matrix_rtc: {transports: [{type: livekit, livekit_service_url: "${service}"}]}
extra_well_known_client_content:
  org.matrix.msc4143.rtc_foci: [{type: livekit, livekit_service_url: "${service}"}]
`;

const account = async (registration) => {
  const at = `http://127.0.0.1:${HOMESERVER}/_synapse/admin/v1/register`;
  const user = `test-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const { nonce } = await (await fetch(at)).json();
  const mac = createHmac('sha1', registration)
    .update([nonce, user, password, 'notadmin'].join('\0'))
    .digest('hex');
  const made = await fetch(at, {
    method: 'POST',
    body: JSON.stringify({ nonce, username: user, password, admin: false, mac }),
  });
  if (!made.ok) throw new Error(`no account was made: ${made.status}`);
  const { access_token: token } = await made.json();
  await fetch(`http://127.0.0.1:${HOMESERVER}/_matrix/client/v3/logout`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: '{}',
  });
  return { user, password };
};

/**
 * Follows what a test writes into a file: a word of `acts`, which is done once and the file gone
 * then, or anything else, which has the media server stand still for as long as the file is there.
 * It looks at the file once each time: the next word can be there as soon as the last one is gone.
 *
 * @param {{ read: () => string | undefined, done: (said: unknown) => void,
 *   acts: Record<string, () => unknown>, freeze: (still: boolean) => void }} given
 */
export const orders = ({ read, done, acts, freeze }) => {
  let still = false;
  return () => {
    const word = read();
    if (!still && word !== undefined && Object.hasOwn(acts, word)) {
      done(acts[word]());
      return;
    }
    if ((word !== undefined) === still) return;
    still = !still;
    freeze(still);
  };
};

/** The six programs that take most of the processors, each with all of its processes, and how many. */
export const busiest = (text) => {
  const all = new Map();
  text.split('\n').forEach((line) => {
    const [, share, name] = line.match(/^\s*([\d.]+)\s+(\S.*?)\s*$/) ?? [];
    if (!name) return;
    const { sum, count } = all.get(name) ?? { sum: 0, count: 0 };
    all.set(name, { sum: sum + Number(share), count: count + 1 });
  });
  return [...all]
    .sort(([, one], [, other]) => other.sum - one.sum)
    .slice(0, 6)
    .map(([name, { sum, count }]) => `${name.replace(/[^\w. -]/g, '.')} ${sum.toFixed(0)}% (${count})`)
    .join(', ');
};

/**
 * Keeps in `to` what the servers in `data` write, as `serverLog.mjs` tells it, and how busy the
 * machine is. What it gives back is called again and again; `names` are the accounts so far.
 */
const keepLogs = (data, to, names) => {
  const sources = [
    ['livekit', 'livekit.log', mediaLine],
    // The one it writes itself, and what it says before it does.
    ['synapse', 'homeserver.log', homeserverLine],
    ['synapse', 'synapse.log', homeserverLine],
  ].map(([name, file, clean]) => ({ name, read: newLines(join(data, file)), clean }));
  const last = { livekit: [], synapse: [] };
  const write = (name, lines) => {
    if (!to || lines.length === 0) return;
    const called = basename(data).replace(/[^A-Za-z0-9]+/g, '-');
    appendFileSync(join(to, `${called}-${name}.log`), `${lines.join('\n')}\n`);
  };
  let looked = Date.now();
  let told = 0;
  let asked = 0;
  const look = () => {
    sources.forEach(({ name, read, clean }) => {
      const lines = read().map((line) => clean(line, names())).filter(Boolean);
      write(name, lines);
      last[name] = [...last[name], ...lines].slice(-15);
    });
    const now = Date.now();
    // It is called every second: later than that, this process stood still, too.
    const late = now - looked - 1_000;
    if (late > 1_000 || now - told >= 10_000) {
      const busy = loadavg().map((one) => one.toFixed(1)).join(' ');
      write('machine', [
        `${new Date(now).toISOString()} load ${busy}${late > 1_000 ? `, stood still for ${late} ms` : ''}`,
      ]);
      told = now;
    }
    if (to && now - asked >= 60_000) {
      asked = now;
      // What keeps it busy, by the programs' names alone.
      execFile('ps', ['-Aceo', 'pcpu=,comm='], (error, text) => {
        if (!error) write('machine', [`${new Date().toISOString()} busiest ${busiest(text)}`]);
      });
    }
    looked = now;
  };
  return { look, last };
};

/** Has tcpdump tell of the sound to and from `port` in the file `to`. Gives back what ends it. */
export const followSound = (port, to, filter = soundFilter) => {
  const root = process.getuid?.() === 0 ? [] : ['sudo', '-n'];
  const loopback = process.platform === 'darwin' ? 'lo0' : 'lo';
  const [program, ...args] = [
    ...root, 'tcpdump', '-i', loopback, '-n', '-U', '-s', '96', '-B', '16384', '-w', '-', filter(port),
  ];
  const dump = spawn(program, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  dump.on('error', (error) => console.error(`no packets are seen: ${error.code}`));
  let lines = [];
  dump.stdout.on('data', soundPackets(port, (line) => lines.push(line)));
  const write = setInterval(() => {
    if (lines.length > 0) appendFileSync(to, `${lines.join('\n')}\n`);
    lines = [];
  }, 200);
  return () => {
    clearInterval(write);
    // It is root's, and so not ours to end; and what was started here is sudo, which may pass
    // nothing on. Where sudo has become tcpdump itself, the second one reaches it.
    if (root.length > 0) {
      spawnSync('sudo', ['-n', 'pkill', '-P', String(dump.pid)]);
      spawnSync('sudo', ['-n', 'kill', String(dump.pid)]);
    } else dump.kill();
    // Whatever becomes of it, this process does not wait for it.
    setTimeout(() => {
      if (dump.exitCode === null && dump.signalCode === null) console.error('tcpdump did not end');
      dump.stdout.destroy();
      dump.unref();
    }, 3_000);
  };
};

const run = async ([folder, separator, ...command]) => {
  const { LIVEKIT_SERVER: livekit, SYNAPSE_PYTHON: python } = process.env;
  const running = [];
  if (!folder || separator !== '--' || command.length === 0 || !livekit || !python) {
    throw new Error('ios-calls-stand.mjs <folder> -- <command>, with LIVEKIT_SERVER and SYNAPSE_PYTHON');
  }
  // All that is started here ends with this process however it ends, as the tunnel does by itself.
  const bound = endsWithUs();
  let without = (text) => text;
  const stop = (why) => {
    running.forEach((one) => one.kill('SIGKILL'));
    console.error(`the test servers end: ${without(why)}`);
    process.exit(1);
  };
  ['SIGHUP', 'SIGINT', 'SIGTERM'].forEach((signal) => process.once(signal, () => stop(signal)));
  // Without what caused it, which could name the address.
  const fails = (error) => stop(error?.stack ?? String(error));
  process.on('uncaughtException', fails).on('unhandledRejection', fails);
  const { TUNNEL: program, PUBLIC_URL: given, WEB: web } = process.env;
  // It is there before anything leads to it, and lets nothing through until the accounts are made.
  let open = false;
  const refused = new Map();
  const way =
    program || given
      ? testGate({
          ports: { homeserver: HOMESERVER, service: SERVICE, media: LIVEKIT },
          open: () => open,
          origin: program ? undefined : given,
          refused: (asked) => {
            // Anybody may ask for anything over a tunnel: that is counted, and not repeated. Else it is
            // the app, and what it asks for shows whether the list lacks something; without an ID.
            const [what] = asked.match(/^[A-Z]+ (\/_matrix\/client\/\w+\/[\w.-]+|(\/[\w.-]+){1,3})/) ?? [];
            const long = asked.length > 2_000 ? `, ${Math.round(asked.length / 1_000)}000 characters` : '';
            // What is written in no way known is told by its form alone.
            const form = asked.slice(0, 60).replace(/[A-Za-z0-9]+/g, 'x');
            const name = program ? 'something' : `${what ?? form}${long}`;
            refused.set(name, (refused.get(name) ?? 0) + 1);
          },
        })
      : undefined;
  // How near they come to what the gate takes.
  let longest = 0;
  way?.on('upgrade', ({ url }) => { longest = Math.max(longest, url.length); });
  if (way) {
    await new Promise((done, failed) => {
      way.once('error', failed);
      way.listen(GATE, '127.0.0.1', done);
    });
  }
  const tunnel = program ? await quickTunnel({ program, port: GATE }) : undefined;
  const outside = tunnel?.address ?? given;
  // Whatever is printed from here on, by the test as well, is without it.
  if (tunnel) without = (text) => text.replaceAll(new URL(outside).hostname, '<address>');
  if (outside && new URL(outside).origin !== outside) throw new Error('PUBLIC_URL is an origin, without a path');
  const data = resolve(folder);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const [registration, secret] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
  const key = 'calls-test';
  const synapse = ['-m', 'synapse.app.homeserver', '-c', join(data, 'homeserver.yaml')];
  const written = spawnSync(
    python,
    [...synapse, '--generate-config', '--server-name', NAME, '--report-stats=no'],
    { cwd: data, stdio: ['ignore', 'ignore', 'inherit'] }
  );
  if (written.status !== 0) throw new Error('Synapse wrote no configuration');
  writeFileSync(join(data, 'calls.yaml'), settings(
    registration,
    outside ?? `http://127.0.0.1:${HOMESERVER}`,
    outside ?? `http://127.0.0.1:${SERVICE}`
  ), { mode: 0o600 });
  writeFileSync(
    join(data, 'livekit.yaml'),
    `port: ${LIVEKIT}\nbind_addresses: ["127.0.0.1"]\nkeys: {${key}: "${secret}"}\n` +
      `rtc: {tcp_port: ${LIVEKIT + 1}, udp_port: ${LIVEKIT + 2}, use_external_ip: false}\n`,
    { mode: 0o600 }
  );
  ['livekit', 'synapse', 'homeserver'].forEach((name) =>
    rmSync(join(data, `${name}.log`), { force: true }));
  const soundLog = join(
    process.env.SHOTS ?? data,
    `${basename(data).replace(/[^A-Za-z0-9]+/g, '-')}-sound.log`
  );
  rmSync(soundLog, { force: true });
  const endSound = process.env.PACKETS
    ? followSound(LIVEKIT + 2, soundLog, process.env.PACKETS === 'pictures' ? pictureFilter : soundFilter)
    : () => {};
  const start = (name, program, args) => {
    // A server that starts anew writes on.
    const log = openSync(join(data, `${name}.log`), 'a', 0o600);
    const env = { ...process.env, TZ: 'UTC' };
    const one = spawn(program, args, { cwd: data, env, stdio: ['ignore', log, log] });
    running.push(bound(one));
    return one;
  };
  const freeze = join(data, 'freeze');
  let closing = false;
  let watch;
  const { BAD_MEDIA: harmful } = process.env;
  const bad = harmful
    ? badMediaServer({
        port: LIVEKIT,
        // LiveKit's client waits ten seconds for it.
        hold: 6_000,
        plain: harmful === 'plain',
        disguised: harmful === 'disguised',
      })
    : undefined;
  const accounts = [];
  const logs = keepLogs(data, process.env.SHOTS, () => accounts.map(({ user }) => user));
  const keep = setInterval(logs.look, 1_000);
  let firstAt = bad ? BAD_MEDIA : LIVEKIT;
  if (process.env.LINE) firstAt = LINE;
  const service = callService({
    homeserver: `http://127.0.0.1:${HOMESERVER}`,
    livekit: (user) => outside?.replace(/^http/, 'ws') ??
      `ws://127.0.0.1:${user === `@${accounts[0]?.user}:${NAME}` ? firstAt : LIVEKIT}`,
    key,
    secret,
  });
  try {
    start('synapse', python, [...synapse, '-c', join(data, 'calls.yaml')]);
    if (web) {
      const [folder, port] = web.split(',');
      start('web', python, ['-m', 'http.server', port, '--bind', '127.0.0.1', '--directory', folder]);
      await answers(`http://127.0.0.1:${port}`, 'the web client');
    }
    const serve = () => start('livekit', livekit, ['--config', join(data, 'livekit.yaml')]);
    let media = serve();
    const harm = bad && {
      move: () => bad.move(),
      nowhere: () => {
        // What LiveKit publishes by itself is told of after all else.
        bad.hold(6_000, { known: true });
        return bad.move({ named: false });
      },
      rejoin: () => {
        bad.hold(6_000);
        return bad.rejoin();
      },
      unmute: () => bad.unmute('audio') + bad.unmute('video'),
      republished: () => bad.republished(),
      late: () => {
        bad.hold(0);
        bad.late(7_500);
        return 0;
      },
      // What the app publishes gets no answer, on its next connection or on any, until it is told
      // `prompt`.
      silentOnce: () => {
        bad.hold(0);
        bad.ignore(1, 1);
        return 0;
      },
      silent: () => {
        bad.hold(0);
        bad.ignore(1);
        return 0;
      },
      prompt: () => {
        bad.hold(0);
        bad.ignore(0);
        bad.late(0);
        return 0;
      },
    };
    const told = Object.entries(harm ?? {}).map(([word, act]) => [
      word,
      () => {
        const many = act();
        console.log(`the media server was told: ${word}, ${many}`);
        return many;
      },
    ]);
    const restart = () => {
      media.kill('SIGKILL');
      media = serve();
    };
    const follow = orders({
      read: () => {
        try {
          return readFileSync(freeze, 'utf8');
        } catch {
          return undefined;
        }
      },
      done: (said) => {
        if (said !== undefined) writeFileSync(`${freeze}.said`, String(said));
        rmSync(freeze);
      },
      acts: { restart, ...Object.fromEntries(told) },
      freeze: (still) => {
        console.log(`the media server ${still ? 'stands still' : 'goes on'}`);
        media.kill(still ? 'SIGSTOP' : 'SIGCONT');
      },
    });
    watch = setInterval(follow, 200);
    service.listen(SERVICE, '127.0.0.1');
    bad?.server.listen(BAD_MEDIA, '127.0.0.1');
    await answers(`http://127.0.0.1:${HOMESERVER}/_matrix/client/versions`, 'Synapse');
    await answers(`http://127.0.0.1:${LIVEKIT}`, 'LiveKit');
    for (let i = 0; i < 3; i += 1) accounts.push(await account(registration));
    if (outside) {
      // Also past the gate: who finds the address makes no account.
      const made = await fetch(`http://127.0.0.1:${HOMESERVER}/_matrix/client/v3/register`, {
        method: 'POST',
        body: JSON.stringify({ username: 'somebody', password: randomBytes(18).toString('base64url') }),
      });
      if (made.status !== 403) throw new Error(`registration is not closed: ${made.status}`);
      open = true;
    }
    if (tunnel) {
      await known(outside);
      await answers(`${outside}/_matrix/client/versions`, 'the way from outside');
      const shut = await Promise.all(
        ['/_synapse/admin/v1/register', '/_matrix/client/v3/register', '/twirp/livekit.RoomService/ListRooms', '/'].map(
          // An error of its own would name the address.
          (path) => fetch(`${outside}${path}`).then(({ status }) => status, () => 'no answer')
        )
      );
      if (shut.some((status) => status !== 404)) throw new Error(`too much is open: ${shut}`);
      console.log('OPEN: the test servers can be reached from the internet, by a temporary address, until this ends');
      tunnel.closed.then(() => !closing && console.log('the tunnel ended by itself'));
    }
    const [what, ...args] = command;
    const test = spawn(what, args, {
      stdio: tunnel ? ['inherit', 'pipe', 'pipe'] : 'inherit',
      env: {
        ...process.env,
        DIRAC_TEST_HOMESERVER: `http://127.0.0.1:${HOMESERVER}`,
        DIRAC_TEST_ACCOUNTS: JSON.stringify(accounts),
        ...(outside ? { APP_HOMESERVER: outside } : {}),
        FREEZE_FILE: freeze,
        MEDIA_LOG: join(data, 'livekit.log'),
        ...(process.env.PACKETS ? { SOUND_LOG: soundLog } : {}),
        LINE_PORTS: `${LINE},${LIVEKIT}`,
        // The media server names this machine by its own addresses too.
        MEDIA_HOSTS: Object.values(networkInterfaces())
          .flatMap((each) => each ?? [])
          .filter(({ family, internal }) => family === 'IPv4' && !internal)
          .map(({ address }) => address)
          .concat(outside ? new URL(outside).hostname : [])
          .join(','),
        LIVEKIT: `ws://127.0.0.1:${LIVEKIT},${key},${secret}`,
      },
    });
    bound(test);
    [[test.stdout, process.stdout], [test.stderr, process.stderr]].forEach(([from, to]) => {
      if (from) createInterface({ input: from }).on('line', (line) => to.write(`${without(line)}\n`));
    });
    return await new Promise((done, failed) => {
      test.once('error', failed);
      // What it said last is still on its way then, but something it started may hold the pipe for hours.
      test.once('exit', (code) => setTimeout(done, 3_000, code ?? 1));
      test.once('close', (code) => done(code ?? 1));
    });
  } catch (error) {
    // Never the configuration, which has the secrets, nor the servers' own words.
    logs.look();
    Object.entries(logs.last).forEach(([name, lines]) =>
      console.error(without(`--- ${name}\n${lines.join('\n')}`)));
    throw error;
  } finally {
    closing = true;
    open = false;
    if (tunnel) {
      await tunnel.close();
      const leads = await fetch(`${outside}/_matrix/client/versions`).then((one) => one.ok, () => false);
      console.log(leads ? 'NOT CLOSED: the address still leads here' : 'CLOSED: the tunnel has ended, and its address leads nowhere');
    }
    if (way) {
      const all = [...refused].map(([name, times]) => `${name} (${times})`);
      console.log(`the gate refused: ${all.join(', ') || 'nothing'}; the longest address to join by: ${longest} characters`);
    }
    clearInterval(watch);
    endSound();
    service.closeAllConnections();
    service.close();
    way?.closeAllConnections();
    way?.close();
    bad?.server.closeAllConnections();
    bad?.server.close();
    running.forEach((one) => one.kill('SIGCONT') && one.kill());
    // Synapse writes its last lines as it ends.
    await new Promise((next) => { setTimeout(next, 3_000); });
    clearInterval(keep);
    logs.look();
    const { SHOTS: kept } = process.env;
    // What the test kept, the app's log among it.
    if (tunnel && kept) {
      readdirSync(kept)
        .filter((name) => name.endsWith('.log'))
        .map((name) => join(kept, name))
        .forEach((file) => writeFileSync(file, without(readFileSync(file, 'utf8'))));
    }
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
