import React from 'react';
import type { AccountSummary, PushState as Push } from '../../../../backend/protocol.gen';
import { useStreamValue } from '../../../../backend/hooks';
import { timeDateAndTime } from '../../../utils/time';
import { Row, StateIcon } from '../rows';
import { useSetting } from '../store';

const TITLES: Record<Push['pusher'], string> = {
  set: 'Messages arrive also while Dirac is closed',
  setting: 'Asking your homeserver to send messages here',
  failed: 'Messages arrive only while Dirac runs',
  noToken: 'Messages arrive only while Dirac runs',
};

/** Whether the account's homeserver wakes this phone, and when it last did. */
export function PushState({ who }: { who: AccountSummary }) {
  const push = useStreamValue('push', {}, who.account);
  const [dateFormat] = useSetting('dateFormat');
  const [hour24Clock] = useSetting('hour24Clock');
  const [zone] = useSetting('timeZone');
  if (!push) return null;
  let note: string | undefined;
  if (push.pusher === 'failed') {
    note = `Your homeserver did not agree to send them here${
      push.error ? `: ${push.error.message}` : ''
    }. Dirac asks again when it starts.`;
  } else if (push.pusher === 'noToken') {
    note = 'This phone has no push service that Dirac can use.';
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
