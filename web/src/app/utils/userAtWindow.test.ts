import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const target = new EventTarget();
const now = Date.now;
Object.assign(globalThis, { window: target });
after(() => {
  Date.now = now;
  Reflect.deleteProperty(globalThis, 'window');
});

test('a window without input for half an hour has nobody at it, until the next input', async () => {
  let at = 1_000_000;
  Date.now = () => at;
  const { AWAY_AFTER_MS, onUserReturn, userAtWindow } = await import('./userAtWindow');
  let returns = 0;
  const stop = onUserReturn(() => {
    returns += 1;
  });
  assert.equal(userAtWindow(), true, 'a window just opened is in use');
  at += AWAY_AFTER_MS - 1;
  assert.equal(userAtWindow(), true);
  target.dispatchEvent(new Event('pointermove'));
  assert.equal(returns, 0, 'the user had not been away');
  at += AWAY_AFTER_MS;
  assert.equal(userAtWindow(), false);
  target.dispatchEvent(new Event('keydown'));
  assert.equal(userAtWindow(), true);
  assert.equal(returns, 1);
  stop();
  at += AWAY_AFTER_MS;
  target.dispatchEvent(new Event('focus'));
  assert.equal(returns, 1);
});

test('a window is in front while it has the focus and somebody at it', async () => {
  let at = 900_000_000;
  let focus = true;
  let visibilityState = 'visible';
  Date.now = () => at;
  Object.assign(globalThis, {
    document: {
      hasFocus: () => focus,
      get visibilityState() {
        return visibilityState;
      },
    },
  });
  const { windowInFront } = await import('./userAtWindow');
  target.dispatchEvent(new Event('pointerdown'));
  assert.equal(windowInFront(), true);
  at += 20 * 60_000;
  assert.equal(windowInFront(), true, 'somebody reads along');
  focus = false;
  assert.equal(windowInFront(), false, 'another window is in front');
  focus = true;
  visibilityState = 'hidden';
  assert.equal(windowInFront(), false);
  visibilityState = 'visible';
  at += 10 * 60_000;
  assert.equal(windowInFront(), false, 'left open with nobody there');
  Reflect.deleteProperty(globalThis, 'document');
});
