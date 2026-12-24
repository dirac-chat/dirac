// The page over HTTP that a browser with an old bookmark of the desktop app's
// tabs gets (`backend/host-server/src/leading.js`): it goes on to HTTPS once
// the browser takes the app's certificate, and stays where the browser does
// not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(
  new URL('../../../backend/host-server/src/leading.js', import.meta.url),
  'utf8'
);
const to = 'https://tabs.dirac-test.localhost:41234';

/** Where the page goes in a browser that takes the certificate after `ms`; null: nowhere. */
const leadsTo = async (ms) => {
  let went = null;
  const location = {
    hash: '#/room',
    replace: (address) => {
      went = address;
    },
  };
  runInNewContext(script, {
    document: { currentScript: { dataset: { to } } },
    window: { location },
    AbortSignal: { timeout: (within) => ({ within }) },
    fetch: async (address, { signal }) => {
      assert.equal(address, `${to}/_dirac/secure`);
      if (ms > signal.within) throw new Error('refused, or no answer in time');
    },
  });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  return went;
};

test('an old bookmark leads on in a browser that just started, too', async () => {
  // A Firefox that just started reads the system's certificates first: it
  // has as long as at the page a tab opens at (`tabs.js`).
  for (const ms of [0, 1_900, 5_000, 9_900]) {
    assert.equal(await leadsTo(ms), `${to}/#/room`, `${ms} ms`);
  }
  assert.equal(await leadsTo(Infinity), null);
});
