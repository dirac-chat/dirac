import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BackendError } from '../../backend/client';
import { quietRetryDelay } from './quietRetry';

const answered = (
  status: number,
  errcode = 'M_UNKNOWN',
  retryAfterMs: number | undefined = undefined
) =>
  new BackendError({
    code: 'matrix',
    message: 'refused',
    matrix: { status, errcode, retryAfterMs },
  });

const delays = (error: unknown) =>
  Array.from({ length: 8 }, (_, retries) => quietRetryDelay(error, retries));

describe('quietRetryDelay', () => {
  it('goes on for as long as the homeserver is away, busy or limiting requests', () => {
    const away = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000];
    assert.deepEqual(delays(new BackendError({ code: 'network', message: 'offline' })), away);
    assert.deepEqual(delays(new BackendError({ code: 'timeout', message: 'slow' })), away);
    [408, 429, 502, 503, 504, 520, 522, 524].forEach((status) =>
      assert.deepEqual(delays(answered(status)), away, `${status}`)
    );
    assert.equal(quietRetryDelay(answered(429, 'M_LIMIT_EXCEEDED', 45_000), 0), 45_000);
  });

  it("tries a proxy's page and a failure of the homeserver's own again, but not forever", () => {
    [400, 403, 404, 500].forEach((status) =>
      assert.deepEqual(
        delays(answered(status)),
        [2_000, 4_000, 8_000, 16_000, 30_000, undefined, undefined, undefined],
        `${status}`
      )
    );
  });

  it('ends at once at what trying again does not change', () => {
    [
      answered(403, 'M_FORBIDDEN'),
      answered(404, 'M_NOT_FOUND'),
      answered(413),
      answered(401, 'M_UNKNOWN_TOKEN'),
      new BackendError({ code: 'cancelled', message: 'cancelled' }),
      new Error('anything else'),
    ].forEach((error) => assert.equal(quietRetryDelay(error, 0), undefined));
  });
});
