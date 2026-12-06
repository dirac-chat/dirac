import assert from 'node:assert/strict';
import test from 'node:test';
import { timelineJump, watchTimelineScrollInput } from './timelineJump';

test('user scroll input cancels a jump before its target arrives', () => {
  const inputs = [
    new Event('wheel'),
    new Event('touchmove'),
    Object.assign(new Event('keydown'), { key: 'PageUp' }),
    Object.assign(new Event('pointerdown'), { button: 0 }),
  ];
  for (const input of inputs) {
    const scroll = new EventTarget() as HTMLElement;
    const jump = timelineJump('$delayed');
    const stop = watchTimelineScrollInput(scroll, jump.cancel);

    assert.equal(jump.target(), '$delayed');
    scroll.dispatchEvent(input);
    // Both placement and the thread's fallback seek consult the request again.
    assert.equal(jump.target(), undefined, input.type);
    stop();

    const newJump = timelineJump('$delayed');
    const stopNew = watchTimelineScrollInput(scroll, newJump.cancel);
    assert.equal(newJump.target(), '$delayed');
    stopNew();
  }
});

test('programmatic scrolling leaves the linked jump pending', () => {
  const scroll = new EventTarget() as HTMLElement;
  const jump = timelineJump('$delayed');
  const stop = watchTimelineScrollInput(scroll, jump.cancel);

  scroll.dispatchEvent(new Event('scroll'));
  scroll.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.equal(jump.target(), '$delayed');
  stop();

  scroll.dispatchEvent(new Event('wheel'));
  assert.equal(jump.target(), '$delayed');
});
