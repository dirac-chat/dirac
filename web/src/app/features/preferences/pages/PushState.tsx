import React from 'react';
import type { AccountSummary, PushState as Push } from '../../../../backend/protocol.gen';
import { useStreamValue } from '../../../../backend/hooks';
import { timeDateAndTime } from '../../../utils/time';
import { Row, StateIcon } from '../rows';
import { notifier } from '../../../host/ways';
import { useSetting } from '../../../state/preferences';

const TITLES: Record<Push['pusher'], string> = {
  set: 'Messages arrive also while Dirac is closed',
  setting: 'Asking your homeserver to send messages here',
  failed: 'Messages arrive only while Dirac runs',
  noToken: 'Messages arrive only while Dirac runs',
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
    note = `Your homeserver did not agree to send them here${
      push.error ? `: ${push.error.message}` : ''
    }.`;
  } else if (push.pusher === 'noToken') {
    // On an iPhone or iPad also while Apple's answer is on its way, or while
    // notifications are off for the account or for Dirac, which other rows say.
    if (notifier() !== 'ios') note = 'This phone has no push service that Dirac can use.';
    else if (noPushService) note = NO_APPLE_PUSH;
  } else if (push.lastPushAt) {
    note = `Last one: ${timeDateAndTime(push.lastPushAt, dateFormat, hour24Clock, zone)}`;
  }
  return (
    <Row
      before={<StateIcon good={push.pusher === 'set' || push.pusher === 'setting'} />}
      title={TITLES[push.pusher]}
      note={note}
    />
  );
}
