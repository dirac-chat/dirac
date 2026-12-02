import test from 'node:test';
import assert from 'node:assert/strict';
import { isWebKitGtk } from './videoLoop';

test('only WebKitGTK restarts videos to loop them', () => {
  // The Linux desktop app, and GNOME Web.
  assert.ok(
    isWebKitGtk(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
    )
  );
  assert.ok(
    isWebKitGtk(
      'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Epiphany/605.1.15'
    )
  );
  // Chromium and Android's web view, Firefox, and Safari loop as usual.
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    )
  );
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36'
    )
  );
  assert.ok(!isWebKitGtk('Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0'));
  assert.ok(
    !isWebKitGtk(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
    )
  );
});
