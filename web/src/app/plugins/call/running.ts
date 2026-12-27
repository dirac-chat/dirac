import type { CallControl } from './CallControl';
import type { CallEmbed } from './CallEmbed';

/**
 * A call this window is in, as everything around it knows it: the bar, the
 * retries, the shell's service, the room list. Element Call in its frame
 * (`CallEmbed`) is one, Dirac's own calls (`own-call/OwnCall.ts`) are the other.
 */
export type RunningCall = Pick<
  CallEmbed,
  | 'roomId'
  | 'account'
  | 'connected'
  | 'leaving'
  | 'devicesKnown'
  | 'error'
  | 'errorTitle'
  | 'joined'
  | 'mediaChoices'
  | 'refusals'
  | 'dismissedDevices'
  | 'onStateChange'
  | 'setTheme'
  | 'hangup'
  | 'close'
  | 'dispose'
> & { readonly control: RunningControl };

/** Its devices, its sound and its hold. */
export type RunningControl = Pick<
  CallControl,
  | 'held'
  | 'getSnapshot'
  | 'subscribe'
  | 'hold'
  | 'resume'
  | 'dismissRefusedDevices'
  | 'toggleMicrophone'
  | 'toggleVideo'
  | 'setMicrophone'
  | 'toggleSound'
  | 'toggleScreenshare'
>;
