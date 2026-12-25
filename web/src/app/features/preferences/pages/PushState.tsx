import React from 'react';
import type { AccountSummary, PushState as Push } from '../../../../backend/protocol.gen';
import { useStreamValue } from '../../../../backend/hooks';
import { timeDateAndTime } from '../../../utils/time';
import { Row, StateIcon } from '../rows';
import { notifier } from '../../../host/ways';
import { useSetting } from '../../../state/preferences';

const TITLES: Record<Push['pusher'], string> = {
  set: 'Notifications can arrive even when Dirac is closed',
  setting: 'Setting up notifications with your homeserver…',
  failed: 'Background notifications aren’t set up for this account on this device',
  noToken: 'Background notifications aren’t set up for this account on this device',
};

const NO_APPLE_PUSH = 'This copy of Dirac can’t use Apple’s push notification service.';

type PushStateProps = {
  who: AccountSummary;
  /** This copy of the app cannot be pushed to (iOS). */
  noPushService: boolean;
};

/** Whether the account's homeserver wakes this phone, and when it last did. */
export function PushState({ who, noPushService }: PushStateProps) {
  const push = useStreamValue('push', {}, who.account);
  const [dateFormat] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('clock24');
  const [zone] = useSetting('timeZone');
  if (!push) return null;
  let note: string | undefined;
  if (push.pusher === 'failed') {
    note = `Dirac couldn’t set up notifications with your homeserver.${
      push.error ? ` ${push.error.message}` : ''
    }`;
  } else if (push.pusher === 'noToken') {
    // On an iPhone or iPad also while Apple's answer is on its way, or while
    // notifications are off for the account or for Dirac, which other rows say.
    if (notifier() !== 'ios') note = 'Dirac hasn’t connected to a push service on this device.';
    else if (noPushService) note = NO_APPLE_PUSH;
  } else if (push.lastPushAt) {
    note = `Last push received ${timeDateAndTime(push.lastPushAt, dateFormat, hour24Clock, zone)}`;
  }
  return (
    <Row
      before={<StateIcon good={push.pusher === 'set' || push.pusher === 'setting'} />}
      title={TITLES[push.pusher]}
      note={note}
    />
  );
}
