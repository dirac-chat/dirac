import React, { useRef } from 'react';
import type { Device } from '../../../../backend/protocol.gen';
import { useCommand } from '../../../../backend/hooks';
import { UiaStep, useUia } from '../../../components/uia';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { Question } from '../Question';
import { useAct } from '../useAct';

/**
 * Asks before it logs devices out, and puts the homeserver's own question
 * for that, mostly the password, in the same place.
 */
export function LogOutDevices({
  devices,
  ready,
  onDone,
  onClose,
}: {
  devices: Device[];
  /** False while the list of devices is being read again: nothing is sent then. */
  ready: boolean;
  onDone: () => void;
  onClose: () => void;
}) {
  const command = useCommand();
  const { question, run } = useUia();
  const doing = useAct();
  // Those asked about; the list loses them as they go.
  const { current: asked } = useRef(devices);
  const logOut = () =>
    doing.run(async () => {
      const deviceIds = asked.map((device) => device.deviceId);
      const done = await run((onAsk) => command('devices.delete', { deviceIds }, { onAsk }));
      // Given up at the homeserver's question: everything stays as it was.
      if (done !== undefined) onDone();
      onClose();
    });

  if (question) {
    return (
      <RecoveryDialog
        title="Confirm It Is You"
        onClose={() => question.answer(null)}
        testId="log-out-devices"
        phase={question.stage?.fallback ? 'confirm' : 'password'}
      >
        <UiaStep question={question} action="logs devices out" submit="Log Out" />
      </RecoveryDialog>
    );
  }
  const one = asked.length === 1 ? asked[0].displayName || asked[0].deviceId : undefined;
  return (
    <Question
      title={one ? 'Log Out This Device?' : `Log Out ${asked.length} Devices?`}
      act="Log out"
      doing={doing}
      disabled={!ready}
      onAct={logOut}
      onClose={onClose}
    >
      {one
        ? `${one} has to sign in again. Messages that only it could read may be lost.`
        : 'They have to sign in again. Messages that only they could read may be lost.'}
    </Question>
  );
}
