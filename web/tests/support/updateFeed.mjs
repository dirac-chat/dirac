// The update feed of a release, made for one run: `latest.json` and the file
// it names, signed with a key made here, as `minisign` signs. The app under
// test is told this feed and key by its environment, which only a build with
// the feature `update-test` reads.

import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer } from 'node:http';

const base64 = (text) => Buffer.from(text).toString('base64');

const makeKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = randomBytes(8);
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const packed = Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64');
  return {
    publicKey: base64(`untrusted comment: minisign public key\n${packed}\n`),
    sign: (bytes, version) => {
      const digest = createHash('blake2b512').update(bytes).digest();
      const signature = sign(undefined, digest, privateKey);
      const comment = `timestamp:1\tfile:update\tversion:${version}`;
      const global = sign(undefined, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
      return base64(
        [
          'untrusted comment: signature',
          Buffer.concat([Buffer.from('ED'), id, signature]).toString('base64'),
          `trusted comment: ${comment}`,
          global.toString('base64'),
          '',
        ].join('\n')
      );
    },
  };
};

/**
 * Starts the feed. `offer` is the version it names, with `file` as the
 * update and `changes`, if set, as the changelog section; `forge()` signs with another key; `hold()` keeps every answer
 * (`'feed'`) or download (`'file'`) back until `release()`. `looks` and
 * `downloads` count what was asked for. `stop()` refuses connections until
 * `start()`.
 */
export const startUpdateFeed = async (file) => {
  const key = makeKey();
  const feed = {
    key: key.publicKey,
    offer: '0.0.1',
    /** @type {string | undefined} */
    changes: undefined,
    looks: 0,
    downloads: 0,
  };
  let signer = key;
  let held;
  let free = () => undefined;
  const wait = async (what) => {
    if (held?.what === what) await held.until;
  };
  feed.hold = (what) => {
    held = {
      what,
      until: new Promise((resolve) => {
        free = () => resolve(undefined);
      }),
    };
  };
  feed.release = () => {
    held = undefined;
    free();
  };
  feed.forge = (on = true) => {
    signer = on ? makeKey() : key;
  };
  let port = 0;
  let server;
  feed.start = async () => {
    server = createServer(async (request, response) => {
      if (request.url === '/latest.json') {
        feed.looks += 1;
        await wait('feed');
        const entry = {
          url: `http://127.0.0.1:${port}/update`,
          signature: signer.sign(file, feed.offer),
        };
        const platforms = Object.fromEntries(
          ['linux-x86_64', 'windows-x86_64', 'darwin-aarch64', 'darwin-x86_64'].map((name) => [
            name,
            entry,
          ])
        );
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            version: feed.offer,
            notes: 'Notes of the release.',
            changes: feed.changes,
            platforms,
          })
        );
        return;
      }
      feed.downloads += 1;
      await wait('file');
      response.writeHead(200, { 'Content-Length': file.length });
      response.end(file);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(undefined));
    });
    ({ port } = /** @type {import('node:net').AddressInfo} */ (server.address()));
    feed.url = `http://127.0.0.1:${port}/latest.json`;
  };
  feed.stop = () =>
    new Promise((resolve) => {
      server.close(() => resolve(undefined));
      server.closeAllConnections();
    });
  await feed.start();
  return feed;
};
