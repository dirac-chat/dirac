import assert from 'node:assert/strict';
import test from 'node:test';
import { withoutTouch } from '../../touchHover.mjs';

const GUARD = ":where(:root:not([data-pointer='touch']) *)";

test('every hover in a selector holds only while nothing touches', () => {
  assert.equal(withoutTouch('.a:hover'), `.a:hover${GUARD}`);
  assert.equal(withoutTouch('.a:hover::before, .b'), `.a:hover${GUARD}::before, .b`);
  assert.equal(withoutTouch('.a:not(:hover):active'), `.a:not(:hover${GUARD}):active`);
  assert.equal(withoutTouch('.a:hover .b:hover'), `.a:hover${GUARD} .b:hover${GUARD}`);
});

test('names that only start like it are left alone', () => {
  assert.equal(
    withoutTouch('.a:hover-x, .hover, [data-hover]'),
    '.a:hover-x, .hover, [data-hover]'
  );
});
