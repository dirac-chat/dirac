import assert from 'node:assert/strict';
import test from 'node:test';
import { isMacThatIsAnIPad, isWebKit, parseUserAgent } from './user-agent';

test('parseUserAgent detects desktop browsers and operating systems', () => {
  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    ),
    { os: { name: 'Mac OS' }, browser: { name: 'Chrome' }, device: { type: undefined } }
  );

  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
    ),
    { os: { name: 'Windows' }, browser: { name: 'Edge' }, device: { type: undefined } }
  );

  assert.deepEqual(
    parseUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'),
    { os: { name: 'Linux' }, browser: { name: 'Firefox' }, device: { type: undefined } }
  );

  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
    ),
    { os: { name: 'Mac OS' }, browser: { name: 'Safari' }, device: { type: undefined } }
  );
});

test('parseUserAgent detects Android phones, tablets, and iOS devices', () => {
  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
    ),
    { os: { name: 'Android' }, browser: { name: 'Chrome' }, device: { type: 'mobile' } }
  );

  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    ),
    { os: { name: 'Android' }, browser: { name: 'Chrome' }, device: { type: 'tablet' } }
  );

  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    ),
    { os: { name: 'iOS' }, browser: { name: 'Safari' }, device: { type: 'mobile' } }
  );

  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    ),
    { os: { name: 'iOS' }, browser: { name: 'Safari' }, device: { type: 'tablet' } }
  );
});

test('an iPad that calls itself a Mac is told by its touch screen', () => {
  const mac =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  assert.equal(isMacThatIsAnIPad(mac, 5, true), true);
  // A Mac, and one with a touch screen beside its trackpad.
  assert.equal(isMacThatIsAnIPad(mac, 0, false), false);
  assert.equal(isMacThatIsAnIPad(mac, 5, false), false);
  assert.deepEqual(
    parseUserAgent(mac.replace('Macintosh; Intel Mac OS X', 'iPad; CPU OS')).device,
    { type: 'tablet' }
  );
});

test('parseUserAgent honors navigator.userAgentData hints', () => {
  assert.deepEqual(
    parseUserAgent('', {
      platform: 'macOS',
      mobile: false,
      brands: [{ brand: 'Google Chrome' }],
    }),
    { os: { name: 'Mac OS' }, browser: { name: 'Chrome' }, device: { type: undefined } }
  );

  assert.deepEqual(
    parseUserAgent('', {
      platform: 'Android',
      mobile: true,
      brands: [{ brand: 'Microsoft Edge' }],
    }),
    { os: { name: 'Android' }, browser: { name: 'Edge' }, device: { type: 'mobile' } }
  );
});

test('the iPad app is a tablet, by the user agent the shell gives it', () => {
  // src-tauri/src/ios_webview.rs
  assert.deepEqual(
    parseUserAgent(
      'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
    ),
    { os: { name: 'iOS' }, browser: { name: undefined }, device: { type: 'tablet' } }
  );
});

test('isWebKit is WebKit itself, not what only names it', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit';
  assert.ok(isWebKit(`${mac}/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15`));
  // The app's own view on macOS says no more than this.
  assert.ok(isWebKit(`${mac}/605.1.15 (KHTML, like Gecko)`));
  assert.ok(
    isWebKit(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15'
    )
  );
  assert.ok(!isWebKit(`${mac}/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36`));
  assert.ok(!isWebKit('Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0'));
});
