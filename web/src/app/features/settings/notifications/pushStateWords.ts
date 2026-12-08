import { BackendError, PusherState } from '../../../../backend/protocol.gen';

/**
 * What an account's row says about notifications while Dirac is closed:
 * messages come by push then; invitations wait until Dirac is open. A
 * device the homeserver could not take for a passing reason (not reached,
 * busy, failing) is offered again while Dirac runs; one it refused, at the
 * next start or when the device's push token changes (`pushers.rs`).
 */
export function pushStateWords(
  pusher: PusherState,
  error?: BackendError
): { text: string; problem: boolean } {
  switch (pusher) {
    case 'set':
      return {
        text: 'Messages arrive also while Dirac is closed. Invitations show once Dirac is open.',
        problem: false,
      };
    case 'setting':
      return { text: 'Setting up notifications while Dirac is closed…', problem: false };
    case 'noToken':
      return {
        text: 'Arrive only while Dirac runs: this device has no push service.',
        problem: false,
      };
    default: {
      const passing =
        error?.code === 'network' ||
        error?.code === 'timeout' ||
        (error?.code === 'matrix' &&
          !!error.matrix &&
          (error.matrix.status === 429 || error.matrix.status >= 500));
      return {
        text: `Arrive only while Dirac runs: the homeserver did not take this device${
          error?.message ? ` (${error.message})` : ''
        }. ${passing ? 'Dirac keeps trying.' : 'Dirac tries again at its next start.'}`,
        problem: true,
      };
    }
  }
}
