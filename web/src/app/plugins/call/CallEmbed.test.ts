import test from 'node:test';
import assert from 'node:assert/strict';
import { CallEmbed, offersScreenSharing } from './CallEmbed';
import { FrameJoins, joinMeaning } from './FrameJoins';
import { ElementCallIntent } from './types';

test('calls that start with the camera off use the voice intents', () => {
  const cases: [boolean, boolean, boolean, ElementCallIntent][] = [
    [false, false, true, ElementCallIntent.StartCall],
    [false, false, false, ElementCallIntent.StartCallVoice],
    [false, true, true, ElementCallIntent.JoinExisting],
    [false, true, false, ElementCallIntent.JoinExistingVoice],
    [true, false, true, ElementCallIntent.StartCallDM],
    [true, false, false, ElementCallIntent.StartCallDMVoice],
    [true, true, true, ElementCallIntent.JoinExistingDM],
    [true, true, false, ElementCallIntent.JoinExistingDMVoice],
  ];
  cases.forEach(([dm, ongoing, video, intent]) => {
    assert.equal(CallEmbed.getIntent(dm, ongoing, video), intent, `${dm} ${ongoing} ${video}`);
  });
});

test("a join after the frame's first is a Reconnect, and none counts after the user's Hang Up", () => {
  const frame = { hungUp: false, failed: false, joinedBefore: false };
  assert.equal(joinMeaning(frame), 'join');
  // Element Call's Reconnect, pressed before the frame is known to have failed.
  assert.equal(joinMeaning({ ...frame, joinedBefore: true }), 'reconnect');
  assert.equal(joinMeaning({ ...frame, failed: true }), 'reconnect');
  assert.equal(joinMeaning({ ...frame, hungUp: true }), 'ignore');
  assert.equal(joinMeaning({ hungUp: true, failed: true, joinedBefore: true }), 'ignore');
});

test('a join the frame ignored or passed on never counts as joined', () => {
  const joins = new FrameJoins();
  assert.equal(joins.join(), 'join');
  assert.equal(joins.joined, true);
  // Element Call's Reconnect: the new frame joins, not this one.
  joins.left();
  assert.equal(joins.join(), 'reconnect');
  assert.equal(joins.joined, false);

  // A late join after the user's Hang Up, before the widget joined at all.
  const late = new FrameJoins();
  late.hungUp = true;
  assert.equal(late.join(), 'ignore');
  assert.equal(late.joined, false);

  // A join from the error page.
  const failed = new FrameJoins();
  failed.failed = true;
  assert.equal(failed.join(), 'reconnect');
  assert.equal(failed.joined, false);
});

test('the macOS app offers no screen sharing, whatever its engine has', () => {
  assert.equal(offersScreenSharing(true, false), true);
  assert.equal(offersScreenSharing(false, false), false);
  assert.equal(offersScreenSharing(true, true), false);
});
