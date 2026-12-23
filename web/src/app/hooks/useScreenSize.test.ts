import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenSize, getScreenSize } from './useScreenSize';

test('a width is a phone, a tablet or a desktop, each limit the smaller one', () => {
  assert.equal(getScreenSize(0), ScreenSize.Mobile);
  assert.equal(getScreenSize(360), ScreenSize.Mobile);
  assert.equal(getScreenSize(750), ScreenSize.Mobile);
  assert.equal(getScreenSize(751), ScreenSize.Tablet);
  assert.equal(getScreenSize(1124), ScreenSize.Tablet);
  assert.equal(getScreenSize(1125), ScreenSize.Desktop);
  assert.equal(getScreenSize(3840), ScreenSize.Desktop);
});
