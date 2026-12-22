import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BackendError } from '../../../backend/client';
import { directRetryDelay } from './directRetry';

const matrix = (
  status: number,
  errcode = 'M_UNKNOWN',
  retryAfterMs: number | undefined = undefined
) =>
  new BackendError({
    code: 'matrix',
    message: 'refused',
    matrix: { status, errcode, retryAfterMs },
  });

describe('directRetryDelay', () => {
  it('tries a lost connection and a failing homeserver again, waiting longer each time', () => {
    const network = new BackendError({ code: 'network', message: 'offline' });
    assert.equal(directRetryDelay(network, 0), 2_000);
    assert.equal(directRetryDelay(network, 1), 4_000);
    assert.equal(directRetryDelay(matrix(502), 2), 8_000);
    assert.equal(directRetryDelay(matrix(503), 4), 30_000);
  });

  it('waits as long as the homeserver asks', () => {
    assert.equal(directRetryDelay(matrix(429, 'M_LIMIT_EXCEEDED', 45_000), 0), 45_000);
    assert.equal(directRetryDelay(matrix(429, 'M_LIMIT_EXCEEDED', 100), 1), 4_000);
  });

  it('tries an upload held for its room encryption again for as long as it takes', () => {
    const pending = new BackendError({ code: 'encryption_pending', message: 'not yet' });
    assert.equal(directRetryDelay(pending, 0), 2_000);
    assert.equal(directRetryDelay(pending, 3), 16_000);
    assert.equal(directRetryDelay(pending, 50), 30_000);
  });

  it('never gives up on what may pass', () => {
    [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].forEach((status) =>
      assert.equal(directRetryDelay(matrix(status), 200), 30_000)
    );
  });

  it("tries a proxy's page again, but not forever", () => {
    assert.equal(directRetryDelay(matrix(403), 0), 2_000);
    assert.equal(directRetryDelay(matrix(404), 4), 30_000);
    assert.equal(directRetryDelay(matrix(404), 5), undefined);
    assert.equal(directRetryDelay(matrix(413), 0), undefined);
  });

  it('never tries again what the homeserver refused or the user cancelled', () => {
    assert.equal(directRetryDelay(matrix(413, 'M_TOO_LARGE'), 0), undefined);
    assert.equal(directRetryDelay(matrix(403, 'M_FORBIDDEN'), 0), undefined);
    assert.equal(
      directRetryDelay(new BackendError({ code: 'cancelled', message: 'cancelled' }), 0),
      undefined
    );
    assert.equal(directRetryDelay(new Error('anything else'), 0), undefined);
  });
});
