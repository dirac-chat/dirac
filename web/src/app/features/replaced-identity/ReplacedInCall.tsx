import React, { useEffect, useId } from 'react';
import { Dialog, Overlay, OverlayBackdrop, Text, color } from 'folds';
import { useAtom } from 'jotai';
import { useCommand } from '../../../backend/hooks';
import { Act } from '../../components/act';
import * as box from '../../components/app-question/appQuestion.css';
import { DialogTrap } from '../../components/DialogTrap';
import { OverlayCenter } from '../../components/OverlayCenter';
import { MeantPresses } from '../../hooks/useMeantPress';
import { callRefusedAtom } from '../../state/callEmbed';
import { useDoing } from '../person-card/useDoing';
import { WHY, listed, useCalled, useReplacedPeople, useVerifyAgain } from './useReplaced';

function Question({
  roomId,
  onJoin,
  onClose,
}: {
  roomId: string;
  onJoin: () => void;
  onClose: () => void;
}) {
  const id = useId();
  const command = useCommand();
  const verifyAgain = useVerifyAgain();
  const { busy, problem, run } = useDoing();
  const userIds = useReplacedPeople(roomId);
  const names = useCalled(roomId, userIds);
  // Verified again meanwhile, elsewhere: nothing is left to ask.
  const nobody = userIds?.length === 0;
  useEffect(() => {
    if (nobody && !busy) onClose();
  }, [nobody, busy, onClose]);
  if (!userIds || nobody) return null;
  const joinAnyway = () =>
    run(() => command('user.giveUpVerification', { userIds })).then((done) => {
      if (done) onJoin();
    });
  const again = () =>
    run(() => verifyAgain(userIds[0])).then((sent) => {
      if (sent) onClose();
    });
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap requestClose={onClose} startAtFrame>
          <Dialog
            className={box.Frame}
            style={{ overflowY: 'auto' }}
            variant="Surface"
            role="dialog"
            aria-modal
            aria-labelledby={id}
          >
            <div className={box.Body} data-testid="replaced-in-call">
              <Text as="h2" id={id} size="H4" className={box.Title}>
                {names.length === 1
                  ? `${names[0]}’s identity has changed since you verified them`
                  : `The identities you verified for ${listed(names)} have changed`}
              </Text>
              <Text size="T300" className={box.Words}>
                {WHY} Dirac didn’t connect you to the call. After verifying, try the call again.
                Join Anyway marks everyone listed as unverified in every room and may also share
                pending messages, room history and call keys.
              </Text>
              {problem && (
                <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
                  {problem}
                </Text>
              )}
              <div className={box.Acts}>
                <Act disabled={busy} onClick={onClose}>
                  Cancel
                </Act>
                {/* It is asked once the call was refused, and can be about others than before. */}
                <MeantPresses comes offered={userIds}>
                  <Act acts disabled={busy} onClick={joinAnyway}>
                    Join Anyway
                  </Act>
                </MeantPresses>
                <Act tone="Primary" busy={busy} onClick={again}>
                  Verify Again
                </Act>
              </div>
            </div>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Asked before a call is joined whose keys would go to somebody with another
 * identity than the verified one: the backend refused to start it. `onJoin`
 * starts it again.
 */
export function ReplacedInCall({ onJoin }: { onJoin: () => void }) {
  const [refusal, setRefusal] = useAtom(callRefusedAtom);
  if (refusal?.reason !== 'replaced') return null;
  return (
    <Question
      key={refusal.roomId}
      roomId={refusal.roomId}
      onJoin={onJoin}
      onClose={() => setRefusal(undefined)}
    />
  );
}
