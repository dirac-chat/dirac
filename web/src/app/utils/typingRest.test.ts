import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const listeners = new Map<string, (event: { key?: string }) => void>();
Object.assign(globalThis, {
  document: {
    addEventListener: (type: string, listener: (event: { key?: string }) => void) =>
      listeners.set(type, listener),
  },
});
const tell = (type: string, key?: string) => listeners.get(type)?.({ key });

// Imported once the page is there.
test('a dialog that waits for the typing to rest', async (t) => {
  let time = 1000;
  mock.method(performance, 'now', () => time);
  mock.timers.enable({ apis: ['setTimeout'] });
  const pass = (ms: number) => {
    for (let gone = 0; gone < ms; gone += 10) {
      time += 10;
      mock.timers.tick(10);
    }
  };
  const { typingRest, whenTypingRests } = await import('./typingRest');
  const wait = (limit?: number) => {
    const waited = { calls: 0, stop: () => undefined as void };
    waited.stop = whenTypingRests(
      3000,
      () => {
        waited.calls += 1;
      },
      limit
    );
    return waited;
  };

  await t.test('does not wait where nobody has typed', () => {
    assert.equal(typingRest(), Infinity);
    assert.equal(wait().calls, 1);
    tell('keydown', 'Shift');
    assert.equal(typingRest(), Infinity, 'a modifier alone types nothing');
  });

  await t.test('waits from the last key on, and comes once', () => {
    tell('keydown', 'a');
    const waited = wait();
    pass(2000);
    tell('beforeinput');
    pass(2900);
    assert.equal(waited.calls, 0);
    pass(200);
    assert.equal(waited.calls, 1);
    pass(5000);
    assert.equal(waited.calls, 1);
  });

  await t.test('waits for a word that is composed, and for its field to go', () => {
    tell('compositionstart');
    const waited = wait();
    pass(20_000);
    assert.equal(waited.calls, 0);
    tell('compositionend');
    pass(2900);
    assert.equal(waited.calls, 0);
    pass(200);
    assert.equal(waited.calls, 1);
    tell('compositionstart');
    tell('focusout');
    pass(3100);
    assert.ok(typingRest() > 3000);
  });

  await t.test('hears nobody while the page stands still', () => {
    /** The page does nothing for so long; what is due comes all at once then. */
    const standStill = (ms: number) => {
      time += ms;
    };
    pass(6000);
    tell('keydown', 'a');
    const waited = wait();
    pass(2950);
    standStill(4000);
    assert.ok(typingRest() < 3000, 'a dialog that opens at this moment');
    // The timers come before the keys that were pressed meanwhile.
    pass(10);
    assert.equal(waited.calls, 0);
    tell('keydown', 'b');
    pass(2900);
    assert.equal(waited.calls, 0);
    pass(200);
    assert.equal(waited.calls, 1);

    // With nobody typing, it comes soon after.
    tell('keydown', 'a');
    const alone = wait();
    pass(2950);
    standStill(4000);
    pass(300);
    assert.equal(alone.calls, 1);
  });

  await t.test('is not put off for ever', () => {
    tell('compositionstart');
    const waited = wait(60_000);
    pass(59_900);
    assert.equal(waited.calls, 0);
    pass(200);
    assert.equal(waited.calls, 1);
    tell('compositionend');
  });

  await t.test('gives up', () => {
    tell('keydown', 'a');
    const waited = wait();
    waited.stop();
    pass(10_000);
    assert.equal(waited.calls, 0);
  });
});
