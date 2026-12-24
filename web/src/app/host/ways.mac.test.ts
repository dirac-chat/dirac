import assert from 'node:assert/strict';
import test from 'node:test';

// The system is read once a page, so this file is the Mac app alone.
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    __TAURI_INTERNALS__: {},
    navigator: {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
      maxTouchPoints: 0,
    },
  },
});

test('the Mac app writes a draft down as it is typed, as its page is not told that the app ends', async () => {
  const { isDesktopApp, pageMayEndUnheard } = await import('./ways');
  assert.equal(isDesktopApp(), true);
  assert.equal(pageMayEndUnheard(), true);
});
