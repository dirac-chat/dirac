import test from 'node:test';
import assert from 'node:assert/strict';
import { CallEmbed, joinMeaning } from './CallEmbed';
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
