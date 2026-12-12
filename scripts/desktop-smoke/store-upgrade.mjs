// Runs the desktop store key suite on an installed release that the build
// under test is then installed over, with the fixture's two accounts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const { SMOKE_APP, SMOKE_UPDATE, SMOKE_LEASE, SMOKE_PLATFORM, SMOKE_RESULTS, SMOKE_WEBVIEW2_PORT } = process.env;
const { url, lease } = JSON.parse(readFileSync(SMOKE_LEASE, 'utf8'));
const { origin, protocol, hostname } = new URL(url);
assert.ok(protocol === 'https:' && hostname.endsWith('.trycloudflare.com'), 'unexpected fixture address');
const reply = await fetch(`${origin}/lease/${SMOKE_PLATFORM}`, {
  headers: { authorization: `Bearer ${lease}` }, signal: AbortSignal.timeout(20_000),
});
assert.ok(reply.ok, 'the fixture did not answer');
const { account, peerAccount } = await reply.json();
Object.assign(process.env, {
  DIRAC_APP: SMOKE_APP,
  DIRAC_UPDATE: SMOKE_UPDATE,
  DIRAC_APP_IDENTIFIER: 'chat.dirac',
  DIRAC_TEST_HOMESERVER: origin,
  DIRAC_TEST_ACCOUNTS: JSON.stringify([account, peerAccount]),
  WEBVIEW2_PORT: SMOKE_WEBVIEW2_PORT,
});
// Ends a suite that hangs before the job does, so that its log is kept.
setTimeout(() => {
  console.error('the suite did not end within 20 minutes');
  process.exit(1);
}, 20 * 60_000).unref();
await import('../../web/tests/desktop-store-key.webdriver.mjs');
writeFileSync(SMOKE_RESULTS, JSON.stringify({
  platform: SMOKE_PLATFORM, upgrade: process.exitCode ? 'failed' : 'passed',
}));
process.exit();
