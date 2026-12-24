#!/usr/bin/env node
// A Synapse for the live browser suites (web/tests/live-suites.mjs), in Docker
// on this machine alone, that is thrown away afterwards:
//
//   node scripts/test-synapse.mjs start <new folder> [port]   # default 18008
//   node scripts/test-synapse.mjs stop <folder>
//
// `start` prints DIRAC_TEST_HOMESERVER and DIRAC_TEST_REGISTRATION_SECRET, with
// which the suites register their accounts. Nobody else can register, nothing
// federates, and no limit slows a suite down. The folder has the
// configuration, the media and the names of the containers.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SYNAPSE = 'matrixdotorg/synapse@sha256:b425a347880b59350e76cee66da0a0aa68476b564c356952a9597f2e3fc2cfcc'; // 1.166.0
const POSTGRES = 'postgres@sha256:721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea'; // 16-alpine
const SERVER_NAME = 'suites.test';

const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 300_000 }).trim();

export const configuration = ({ secret, password, database, port }) => `server_name: ${SERVER_NAME}
public_baseurl: http://127.0.0.1:${port}/
report_stats: false
listeners:
  - port: 8008
    tls: false
    type: http
    x_forwarded: true
    resources:
      - names: [client]
database:
  name: psycopg2
  args: {user: synapse, password: ${password}, dbname: synapse, host: ${database}, cp_min: 5, cp_max: 20}
log_config: /data/${SERVER_NAME}.log.config
signing_key_path: /data/${SERVER_NAME}.signing.key
media_store_path: /data/media_store
registration_shared_secret: ${secret}
enable_registration: false
federation_domain_whitelist: []
trusted_key_servers: []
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
  per_issuer: {per_second: 100, burst_count: 1000}
`;

async function until(what, ready) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await ready()) return;
    await delay(1000);
  }
  throw new Error(`${what} did not start`);
}

async function start(folder, port) {
  const name = `dirac-suites-${randomBytes(4).toString('hex')}`;
  const [secret, password] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
  const database = `${name}-db`;
  const data = resolve(folder, 'data');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, 'name'), name);
  const owner = ['-e', `UID=${process.getuid()}`, '-e', `GID=${process.getgid()}`];
  // Its log configuration and signing key; the configuration itself is ours.
  docker('run', '--rm', '-v', `${data}:/data`, ...owner, '-e', `SYNAPSE_SERVER_NAME=${SERVER_NAME}`,
    '-e', 'SYNAPSE_REPORT_STATS=no', SYNAPSE, 'generate');
  writeFileSync(join(data, 'homeserver.yaml'), configuration({ secret, password, database, port }), { mode: 0o600 });
  docker('network', 'create', name);
  docker('run', '-d', '--name', database, '--network', name, '-e', 'POSTGRES_USER=synapse',
    '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_DB=synapse',
    '-e', 'POSTGRES_INITDB_ARGS=--encoding=UTF8 --lc-collate=C --lc-ctype=C',
    // Nothing here has to survive the machine.
    POSTGRES, '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off');
  await until('The database', () => {
    try {
      // Over the network: while it is set up it answers on its socket only.
      docker('exec', database, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'synapse');
      return true;
    } catch {
      return false;
    }
  });
  docker('run', '-d', '--name', name, '--network', name, '-p', `127.0.0.1:${port}:8008`,
    '-v', `${data}:/data`, ...owner, SYNAPSE);
  const homeserver = `http://127.0.0.1:${port}`;
  await until('Synapse', () =>
    fetch(`${homeserver}/_matrix/client/versions`, { signal: AbortSignal.timeout(5000) }).then(({ ok }) => ok, () => false));
  console.log(`DIRAC_TEST_HOMESERVER=${homeserver}`);
  console.log(`DIRAC_TEST_REGISTRATION_SECRET=${secret}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, folder, port = '18008'] = process.argv.slice(2);
  if (command === 'start' && folder && /^\d{4,5}$/.test(port)) {
    await start(folder, port);
  } else if (command === 'stop' && folder) {
    const name = readFileSync(join(folder, 'name'), 'utf8');
    docker('rm', '-f', '-v', name, `${name}-db`);
    docker('network', 'rm', name);
  } else {
    console.error('Usage: test-synapse.mjs start <new folder> [port] | stop <folder>');
    process.exit(2);
  }
}
