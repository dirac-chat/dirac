import test from 'node:test';
import assert from 'node:assert/strict';
import { activeProxyOf, type DesktopSettings } from './desktop';

const settings: DesktopSettings = {
  closeToTrayEnabled: true,
  traySupported: true,
  proxyUrl: null,
  activeProxyUrl: null,
  proxyUnread: false,
  proxySupported: true,
  proxyRestartRequired: false,
  callsDisabled: false,
};

test('a request of the app goes through its proxy, or directly only where there is none', () => {
  const activeProxyUrl = 'socks5h://127.0.0.1:9050';
  assert.equal(activeProxyOf({ ...settings, activeProxyUrl }), activeProxyUrl);
  assert.equal(activeProxyOf(settings), null);
});

test('no request goes out while the app does not know whether there is a proxy', () => {
  assert.throws(() => activeProxyOf({ ...settings, proxyUnread: true }), /offline/);
});
