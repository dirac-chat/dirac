import assert from 'node:assert/strict';
import test from 'node:test';
import { TabClaims } from './tabClaims';

class TestChannel {
  onmessage: BroadcastChannel['onmessage'] = null;

  constructor(private readonly tabs: Set<TestChannel>) {
    tabs.add(this);
  }

  postMessage(data: unknown) {
    this.tabs.forEach((tab) => {
      if (tab !== this)
        tab.onmessage?.call(
          tab as unknown as BroadcastChannel,
          new MessageEvent('message', { data })
        );
    });
  }

  close() {
    this.tabs.delete(this);
  }
}

for (const outcome of ['succeeds', 'fails']) {
  test(`a late tab remembers the first output when the second ${outcome}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const tabs = new Set<TestChannel>();
    const firstChannel = new TestChannel(tabs);
    const first = new TabClaims(firstChannel);
    let finishBanner!: () => void;
    const banner = new Promise<void>((resolve) => {
      finishBanner = resolve;
    });
    const original = first.claim('event', 0, async (_, confirm) => {
      confirm('soundDeliveredAt', Date.now());
      await banner;
      return outcome === 'succeeds' ? (true as const) : undefined;
    });
    t.mock.timers.tick(250);
    await Promise.resolve();
    const playedAt = Date.now();

    const late = new TabClaims(new TestChannel(tabs));
    finishBanner();
    await original;
    firstChannel.close();

    // The short claim has ended, and the original tab is gone. A retry can
    // still attempt a banner without playing the sound that already worked.
    t.mock.timers.tick(5001);
    const retry = late.claim('event', 0, (delivered) => {
      assert.equal(delivered.soundDeliveredAt, playedAt);
      assert.equal(delivered.desktopDeliveredAt, undefined);
      return true;
    });
    t.mock.timers.tick(250);
    assert.equal(await retry, true);
  });
}
