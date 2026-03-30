import assert from 'node:assert/strict';
import test from 'node:test';

import {
  shouldAttemptAnimatedThumbnailPreparation,
} from './animatedImage';
import { decideAnimatedThumbnailOutcome } from './animatedThumbnailPolicy';
import type {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from './animatedThumbnailTypes';

const makeInspection = (
  overrides: Partial<AnimatedImageInspection> = {}
): AnimatedImageInspection => ({
  format: 'gif',
  mimeType: 'image/gif',
  animated: true,
  width: 640,
  height: 480,
  size: 1024 * 1024,
  pathologicallyLarge: false,
  ...overrides,
});

const makePrep = (
  overrides: Partial<AnimatedThumbnailPrepResult> = {}
): AnimatedThumbnailPrepResult => ({
  status: 'failed',
  attempted: true,
  ...overrides,
});

test('does not trigger animated thumbnail generation for reasonable small animated uploads', () => {
  assert.equal(
    shouldAttemptAnimatedThumbnailPreparation(
      makeInspection({
        size: 1024 * 1024,
        width: 1280,
        height: 720,
      })
    ),
    false
  );
});

test('triggers animated thumbnail generation above the 1 MiB threshold', () => {
  assert.equal(
    shouldAttemptAnimatedThumbnailPreparation(
      makeInspection({
        size: 3 * 1024 * 1024,
      })
    ),
    true
  );
});

test('triggers animated thumbnail generation for pathological resolution even when smaller than 1 MiB', () => {
  assert.equal(
    shouldAttemptAnimatedThumbnailPreparation(
      makeInspection({
        size: 512 * 1024,
        width: 4096,
        height: 4096,
        pathologicallyLarge: true,
      })
    ),
    true
  );
});

test('prefers animated thumbnails when the generated result is within budget and beats the original', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 5 * 1024 * 1024,
      pathologicallyLarge: true,
    }),
    makePrep({
      status: 'success',
      size: 900 * 1024,
    })
  );

  assert.deepEqual(decision, {
    kind: 'animated',
    reason: 'animated result is within the normal hard cap',
  });
});

test('prefers no explicit thumbnail when the animated result does not beat a reasonable original', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 3 * 1024 * 1024,
      pathologicallyLarge: false,
    }),
    makePrep({
      status: 'success',
      size: 3 * 1024 * 1024 + 10,
    })
  );

  assert.deepEqual(decision, {
    kind: 'none',
    reason: 'animated result did not beat the reasonable original size',
  });
});

test('uses static thumbnails only as a rescue path for unreasonable originals', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 8 * 1024 * 1024,
      pathologicallyLarge: true,
    }),
    makePrep({
      status: 'failed',
      reason: 'Timed out waiting for animated thumbnail generation',
    })
  );

  assert.deepEqual(decision, {
    kind: 'static',
    reason: 'animated generation failed for an original that still needs a thumbnail',
  });
});

test('prefers no explicit thumbnail when animated generation fails for an original below the absolute threshold', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 3 * 1024 * 1024,
      pathologicallyLarge: false,
    }),
    makePrep({
      status: 'failed',
      reason: 'Timed out waiting for animated thumbnail generation',
    })
  );

  assert.deepEqual(decision, {
    kind: 'none',
    reason: 'animated generation was unavailable but the original is still below the absolute threshold',
  });
});

test('falls back to static thumbnails when generation fails for pathological but sub-4 MiB originals', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 3 * 1024 * 1024,
      pathologicallyLarge: true,
    }),
    makePrep({
      status: 'failed',
      reason: 'Timed out waiting for animated thumbnail generation',
    })
  );

  assert.deepEqual(decision, {
    kind: 'static',
    reason: 'animated generation failed for an original that still needs a thumbnail',
  });
});

test('prefers no explicit thumbnail when the animated result exceeds the max size but the original is below the absolute threshold', () => {
  const decision = decideAnimatedThumbnailOutcome(
    makeInspection({
      size: 3 * 1024 * 1024,
      pathologicallyLarge: false,
    }),
    makePrep({
      status: 'success',
      size: 5 * 1024 * 1024,
    })
  );

  assert.deepEqual(decision, {
    kind: 'none',
    reason:
      'animated result exceeded the maximum acceptable size and the original is still below the absolute threshold',
  });
});
