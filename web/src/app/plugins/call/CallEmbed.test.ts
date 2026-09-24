import test from 'node:test';
import assert from 'node:assert/strict';
import { CallEmbed } from './CallEmbed';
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
