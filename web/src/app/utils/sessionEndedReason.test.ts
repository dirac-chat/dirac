import assert from 'node:assert/strict';
import test from 'node:test';
import type { WhyEnded } from '../../backend/protocol.gen';
import { sessionEndedReason } from './sessionEndedReason';

// 2026-03-04 15:07 in the zone the tests run in.
const at = new Date(2026, 2, 4, 15, 7, 30).getTime();
const line = (why: WhyEnded | undefined, hour24 = true) =>
  sessionEndedReason(why, hour24, 'D MMM YYYY', undefined);

test('nothing noted gives no line', () => {
  assert.equal(line(undefined), undefined);
});

test('a refused renewal is told with its status', () => {
  assert.equal(
    line({
      at,
      what: 'tokenRefused',
      softLogout: false,
      refreshRefused: true,
      refreshStatus: 401,
    }),
    'Reason: your homeserver refused to renew this sign-in (HTTP 401). Recorded 4 Mar 2026 15:07.'
  );
  // It comes before a soft logout the same answer carried, and without a
  // status when none was noted.
  assert.equal(
    line({ at, what: 'tokenRefused', softLogout: true, refreshRefused: true }),
    'Reason: your homeserver refused to renew this sign-in. Recorded 4 Mar 2026 15:07.'
  );
});

test('a soft logout asks for a new login', () => {
  assert.equal(
    line({ at, what: 'tokenRefused', softLogout: true, refreshRefused: false }),
    'Reason: your homeserver asked for a new login for this session. Recorded 4 Mar 2026 15:07.'
  );
});

test('any other refused token', () => {
  assert.equal(
    line({ at, what: 'tokenRefused', softLogout: false, refreshRefused: false }),
    "Reason: your homeserver no longer accepts this session's sign-in. Recorded 4 Mar 2026 15:07."
  );
});

test('a start that failed names its error code', () => {
  assert.equal(
    line({ at, what: 'startFailed', refreshRefused: false, error: 'internal' }),
    'Reason: Dirac could not start this account on this device (internal). Recorded 4 Mar 2026 15:07.'
  );
});

test('the time follows the clock and date format of the settings', () => {
  assert.equal(
    sessionEndedReason(
      { at, what: 'startFailed', refreshRefused: false, error: 'internal' },
      false,
      'YYYY-MM-DD',
      undefined
    ),
    'Reason: Dirac could not start this account on this device (internal). Recorded 2026-03-04 03:07 PM.'
  );
});

test('a note of a kind this build does not know gives no line', () => {
  assert.equal(
    line({ at, what: 'somethingNew', refreshRefused: false } as unknown as WhyEnded),
    undefined
  );
});

test('the time is in the chosen zone', () => {
  const ts = Date.UTC(2026, 2, 4, 15, 7);
  assert.equal(
    sessionEndedReason(
      { at: ts, what: 'startFailed', refreshRefused: false, error: 'internal' },
      true,
      'YYYY-MM-DD',
      'Pacific/Kiritimati'
    ),
    'Reason: Dirac could not start this account on this device (internal). Recorded 2026-03-05 05:07.'
  );
});
