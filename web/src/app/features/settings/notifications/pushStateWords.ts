import { PusherState } from '../../../../backend/protocol.gen';

/**
 * What an account's row says about notifications while Dirac is closed:
 * messages come by push then; invitations wait until Dirac is open. A
 * refused device is offered again while Dirac runs and at each start.
 */
export function pushStateWords(
  pusher: PusherState,
  error?: string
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
    default:
      return {
        text: `Arrive only while Dirac runs: the homeserver did not take this device${
          error ? ` (${error})` : ''
        }. Dirac keeps trying.`,
        problem: true,
      };
  }
}
