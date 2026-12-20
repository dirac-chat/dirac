import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PICTURE_COLOR_OVERRIDES_ROLE_COLOR,
  nameColorOf,
  takesPictureColor,
} from './nameColorRule';

const ROLE = '#c04040';
const PICTURE = 'oklch(0.7 0.15 90)';

test("the picture's color wins over the role's when there is one", () => {
  assert.equal(nameColorOf({ color: ROLE }, PICTURE), PICTURE);
  assert.equal(nameColorOf({ color: ROLE, ranked: false }, PICTURE), PICTURE);
});

test("without a picture color (setting off, none usable, not read yet) the role's stays", () => {
  assert.equal(nameColorOf({ color: ROLE }, undefined), ROLE);
  assert.equal(nameColorOf({ color: ROLE, ranked: true }, undefined), ROLE);
  assert.equal(nameColorOf({}, undefined), undefined);
  assert.equal(nameColorOf(undefined, undefined), undefined);
});

test('with no role color (a profile) the picture alone colors the name', () => {
  assert.equal(nameColorOf(undefined, PICTURE), PICTURE);
  assert.equal(nameColorOf({}, PICTURE), PICTURE);
});

test('a ranked member takes the picture color only while pictures override roles', () => {
  assert.equal(nameColorOf({ color: ROLE, ranked: true }, PICTURE, true), PICTURE);
  assert.equal(nameColorOf({ color: ROLE, ranked: true }, PICTURE, false), ROLE);
  assert.equal(nameColorOf({ color: ROLE, ranked: false }, PICTURE, false), PICTURE);
  assert.equal(takesPictureColor({ ranked: true }, false), false);
  assert.equal(takesPictureColor(undefined, false), true);
});

test('the default follows PICTURE_COLOR_OVERRIDES_ROLE_COLOR', () => {
  assert.equal(
    nameColorOf({ color: ROLE, ranked: true }, PICTURE),
    PICTURE_COLOR_OVERRIDES_ROLE_COLOR ? PICTURE : ROLE
  );
});
