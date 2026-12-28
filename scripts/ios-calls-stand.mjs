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
// BAD_MEDIA=disguised a microphone a screen, too. How many it did it to is then
// in the file FREEZE_FILE.said; `republished` only asks how many tracks the app
// published once more.
// With LINE=1 the first account is sent to a port where the command itself has
// something that leads to the media server: LINE_PORTS names both.
// MEDIA_LOG is where that server writes why it let somebody go.
// LIVEKIT_SERVER is LiveKit's program, SYNAPSE_PYTHON a Python that has Synapse.

import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roomToken } from '../web/tests/support/mediaToken.mjs';
import { badMediaServer } from './bad-media-server.mjs';

const HOMESERVER = 24008;
const SERVICE = 24090;
const LIVEKIT = 24880;
const BAD_MEDIA = 24883;
const LINE = 24884;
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
const settings = (registration) => `
listeners:
  - port: ${HOMESERVER}
    bind_addresses: ['127.0.0.1']
    type: http
    resources: [{names: [client, federation, openid]}]
registration_shared_secret: "${registration}"
public_baseurl: http://127.0.0.1:${HOMESERVER}/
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
matrix_rtc: {transports: [{type: livekit, livekit_service_url: "http://127.0.0.1:${SERVICE}"}]}
extra_well_known_client_content:
  org.matrix.msc4143.rtc_foci: [{type: livekit, livekit_service_url: "http://127.0.0.1:${SERVICE}"}]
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

const run = async ([folder, separator, ...command]) => {
  const { LIVEKIT_SERVER: livekit, SYNAPSE_PYTHON: python } = process.env;
  if (!folder || separator !== '--' || command.length === 0 || !livekit || !python) {
    throw new Error('ios-calls-stand.mjs <folder> -- <command>, with LIVEKIT_SERVER and SYNAPSE_PYTHON');
  }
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
  writeFileSync(join(data, 'calls.yaml'), settings(registration), { mode: 0o600 });
  writeFileSync(
    join(data, 'livekit.yaml'),
    `port: ${LIVEKIT}\nbind_addresses: ["127.0.0.1"]\nkeys: {${key}: "${secret}"}\n` +
      `rtc: {tcp_port: ${LIVEKIT + 1}, udp_port: ${LIVEKIT + 2}, use_external_ip: false}\n`,
    { mode: 0o600 }
  );
  const running = [];
  const start = (name, program, args) => {
    const log = openSync(join(data, `${name}.log`), 'w', 0o600);
    const one = spawn(program, args, { cwd: data, stdio: ['ignore', log, log] });
    running.push(one);
    return one;
  };
  const freeze = join(data, 'freeze');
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
  let firstAt = bad ? BAD_MEDIA : LIVEKIT;
  if (process.env.LINE) firstAt = LINE;
  const service = callService({
    homeserver: `http://127.0.0.1:${HOMESERVER}`,
    livekit: (user) =>
      `ws://127.0.0.1:${user === `@${accounts[0]?.user}:${NAME}` ? firstAt : LIVEKIT}`,
    key,
    secret,
  });
  try {
    start('synapse', python, [...synapse, '-c', join(data, 'calls.yaml')]);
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
    const [program, ...args] = command;
    const test = spawn(program, args, {
      stdio: 'inherit',
      env: {
        ...process.env,
        DIRAC_TEST_HOMESERVER: `http://127.0.0.1:${HOMESERVER}`,
        DIRAC_TEST_ACCOUNTS: JSON.stringify(accounts),
        FREEZE_FILE: freeze,
        MEDIA_LOG: join(data, 'livekit.log'),
        LINE_PORTS: `${LINE},${LIVEKIT}`,
        // The media server names this machine by its own addresses too.
        MEDIA_HOSTS: Object.values(networkInterfaces())
          .flatMap((each) => each ?? [])
          .filter(({ family, internal }) => family === 'IPv4' && !internal)
          .map(({ address }) => address)
          .join(','),
        LIVEKIT: `ws://127.0.0.1:${LIVEKIT},${key},${secret}`,
      },
    });
    return await new Promise((done, failed) => {
      test.once('error', failed);
      test.once('exit', (code) => done(code ?? 1));
    });
  } catch (error) {
    // Never the configuration, which has the secrets.
    ['synapse', 'livekit'].forEach((name) => {
      const log = readFileSync(join(data, `${name}.log`), { encoding: 'utf8', flag: 'a+' });
      console.error(`--- ${name}\n${log.split('\n').slice(-15).join('\n')}`);
    });
    throw error;
  } finally {
    clearInterval(watch);
    service.closeAllConnections();
    service.close();
    bad?.server.closeAllConnections();
    bad?.server.close();
    running.forEach((one) => one.kill('SIGCONT') && one.kill());
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
