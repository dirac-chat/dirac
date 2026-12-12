// What the suites for tabs on one backend share (a Dirac server, the desktop
// app's browser tabs): tabs closed while their pictures load, after which
// the pictures of every other tab must still come.

import assert from 'node:assert/strict';
import { png } from './homeserver.mjs';

/** Tabs closed in a row, each at another moment of its loads. */
const ROUNDS = 48;
/** The longest a tab lives once its loads began, in milliseconds. */
const LONGEST = 60;
/** What a browser loads at once from one address over HTTP/1.1. */
const AT_ONCE = 6;

/**
 * Opens `address`, something small of the host's, in new tabs of `context`,
 * closes each one while pictures `me` uploaded load in it, and checks that
 * `other`, a tab that stays, then gets a picture nobody asked for before.
 */
export const closeTabsWhileLoading = async ({ context, address, me, other }) => {
  const mxc = await me.upload(png(1600, [40, 120, 200]));
  const [server, mediaId] = mxc.slice('mxc://'.length).split('/');
  // Every width is a picture of its own to the backend.
  let width = 200;
  const picture = () => {
    width += 1;
    return `/_dirac/media/${encodeURIComponent(
      me.userId
    )}/thumbnail/${server}/${mediaId}?width=${width}&height=${width}&method=scale`;
  };
  for (let round = 0; round < ROUNDS; round += 1) {
    /* eslint-disable no-await-in-loop */
    const closing = await context.newPage();
    await closing.goto(address);
    const asked = closing.waitForRequest((request) => request.url().includes(mediaId));
    await closing.evaluate((sources) => {
      for (const src of sources) new Image().src = src;
    }, Array.from({ length: AT_ONCE }, picture));
    await asked;
    await closing.waitForTimeout((round * 5) % LONGEST);
    await closing.close();
    /* eslint-enable no-await-in-loop */
  }
  const answer = await other.evaluate(
    (src) =>
      fetch(src, { signal: AbortSignal.timeout(20_000) }).then(
        async (response) => ({
          status: response.status,
          bytes: (await response.arrayBuffer()).byteLength,
        }),
        (error) => ({ status: 0, bytes: 0, error: String(error) })
      ),
    picture()
  );
  assert.equal(
    answer.status,
    200,
    `no picture came after tabs were closed: ${JSON.stringify(answer)}`
  );
  assert.ok(answer.bytes > 0, 'the picture is empty');
};
