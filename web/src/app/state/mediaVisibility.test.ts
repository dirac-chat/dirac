import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMediaVisibility } from './mediaVisibility';

const base = { senderFiltered: false, localHidden: false, revealed: false };

test('nothing applies: visible, and a manual hide is offered', () => {
  assert.deepEqual(resolveMediaVisibility(base), {
    reason: undefined,
    blurred: false,
    hideAction: 'hide',
  });
});

test('poster spoiler blurs until revealed, then offers re-hide', () => {
  assert.deepEqual(resolveMediaVisibility({ ...base, markedAsSpoiler: true }), {
    reason: 'spoiler',
    blurred: true,
    hideAction: undefined,
  });
  assert.deepEqual(resolveMediaVisibility({ ...base, markedAsSpoiler: true, revealed: true }), {
    reason: 'spoiler',
    blurred: false,
    hideAction: 'rehide',
  });
});

test('per-user filter behaves like a spoiler but is labeled as the filter', () => {
  assert.deepEqual(resolveMediaVisibility({ ...base, senderFiltered: true }), {
    reason: 'filtered',
    blurred: true,
    hideAction: undefined,
  });
  assert.deepEqual(resolveMediaVisibility({ ...base, senderFiltered: true, revealed: true }), {
    reason: 'filtered',
    blurred: false,
    hideAction: 'rehide',
  });
});

test('poster intent wins over the viewer filter', () => {
  assert.equal(
    resolveMediaVisibility({ ...base, markedAsSpoiler: true, senderFiltered: true }).reason,
    'spoiler'
  );
});

test('manual hide is a plain toggle with no reveal state', () => {
  assert.deepEqual(resolveMediaVisibility({ ...base, localHidden: true }), {
    reason: 'hidden',
    blurred: true,
    hideAction: 'unhide',
  });
  // A stray revealed key never un-hides a manual hide.
  assert.equal(resolveMediaVisibility({ ...base, localHidden: true, revealed: true }).blurred, true);
});

test('a rule shadows a legacy per-item hide on the same media', () => {
  const resolved = resolveMediaVisibility({ ...base, markedAsSpoiler: true, localHidden: true });
  assert.equal(resolved.reason, 'spoiler');
  assert.equal(resolved.hideAction, undefined);
});
