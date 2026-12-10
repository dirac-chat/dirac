import type { WhyEnded } from '../../backend/protocol.gen';
import { TimeZone, timeDayMonYear, timeHourMinute } from './time';

/**
 * The line under the session-ended notice: what this device noted when it
 * showed the account as ended or unable to start. Built from the note's
 * fixed fields only, never from anything a homeserver or an error said.
 */
export const sessionEndedReason = (
  why: WhyEnded | undefined,
  hour24Clock: boolean,
  dateFormatString: string,
  zone: TimeZone
): string | undefined => {
  if (!why) return undefined;
  let reason: string;
  if (why.what === 'startFailed') {
    reason = `Dirac could not start this account on this device${
      why.error ? ` (${why.error})` : ''
    }.`;
  } else if (why.what !== 'tokenRefused') {
    return undefined;
  } else if (why.refreshRefused) {
    reason = `your homeserver refused to renew this sign-in${
      why.refreshStatus === undefined ? '' : ` (HTTP ${why.refreshStatus})`
    }.`;
  } else if (why.softLogout) {
    reason = 'your homeserver asked for a new login for this session.';
  } else {
    reason = "your homeserver no longer accepts this session's sign-in.";
  }
  const recorded = `${timeDayMonYear(why.at, dateFormatString, zone)} ${timeHourMinute(
    why.at,
    hour24Clock,
    zone
  )}`;
  return `Reason: ${reason} Recorded ${recorded}.`;
};
