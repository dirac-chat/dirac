import React, { useEffect, useRef } from 'react';
import { Box, Button, color, Spinner, Text } from 'folds';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { Act } from '../../components/act';
import { MeantPresses } from '../../hooks/useMeantPress';
import { BreakWord } from '../../styles/Text.css';
import { useHistoryShare } from '../../state/hooks/historyShare';
import { historyShareDone, historyShareText } from '../../state/historyShare';
import { useDoing } from '../person-card/useDoing';
import { useCalled, useVerifyAgain } from '../replaced-identity';

type HistoryShareNoticeProps = {
  roomId: string;
  userId: string;
  /** Verify Again already stands beside it. */
  verifyBeside?: boolean;
};

/** That the keys wait, as messages do, for somebody with another identity than the verified one. */
function Held({
  roomId,
  userId,
  verifyBeside,
  going,
}: HistoryShareNoticeProps & { going: boolean }) {
  const command = useCommand();
  const verifyAgain = useVerifyAgain();
  const [name] = useCalled(roomId, [userId]);
  const { busy, problem, run } = useDoing();
  return (
    <Box direction="Column" gap="200" data-testid="history-share-notice" data-held>
      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
        <b>{historyShareText({ t: 'identityReplaced' }, name)}</b>
      </Text>
      {problem && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {problem}
        </Text>
      )}
      <Box gap="200" wrap="Wrap">
        {/* It comes by itself into a card or a dialog, where other buttons were. */}
        <MeantPresses comes offered={userId}>
          <Act
            acts
            busy={busy || going}
            onClick={() => run(() => command('user.giveUpVerification', { userIds: [userId] }))}
          >
            Send Anyway
          </Act>
        </MeantPresses>
        {!verifyBeside && (
          <Act disabled={busy || going} onClick={() => run(() => verifyAgain(userId))}>
            Verify Again
          </Act>
        )}
      </Box>
    </Box>
  );
}

/** That the keys can no longer reach somebody: they joined too long ago. */
function TooLate({ roomId, userId }: HistoryShareNoticeProps) {
  const [name] = useCalled(roomId, [userId]);
  return (
    <Text
      size="T200"
      style={{ color: color.Critical.Main }}
      className={BreakWord}
      data-testid="history-share-notice"
      data-too-late
    >
      <b>{historyShareText({ t: 'tooLate' }, name)}</b>
    </Text>
  );
}

// Shown after an invite sent from this page in this session that was to
// share the keys of the room's earlier messages: what became of them, and,
// while they did not all go, a way to send them again. Also, whenever it was
// sent, while they wait for the invitee's identity, and where they could not
// go once the user decided. Nothing shows otherwise.
export function HistoryShareNotice({ roomId, userId, verifyBeside }: HistoryShareNoticeProps) {
  const [state, tryAgain] = useHistoryShare(roomId, userId);
  const waiting = useStreamValue('heldHistory', { roomId }, useAccount());
  const listed = waiting?.find((one) => one.userId === userId)?.share;
  const share = listed ?? state?.share;
  // They went by themselves, or go now: what became of them is asked for.
  const wasListed = useRef(false);
  const over =
    !!waiting && !listed && !!share && state?.status === 'done' && !historyShareDone(share);
  useEffect(() => {
    if (listed) wasListed.current = true;
    else if (over && (wasListed.current || share.t === 'identityReplaced')) {
      wasListed.current = false;
      tryAgain();
    }
  }, [listed, over, share, tryAgain]);

  if (!share) return null;
  if (share.t === 'identityReplaced') {
    return <Held roomId={roomId} userId={userId} verifyBeside={verifyBeside} going={!listed} />;
  }
  if (share.t === 'tooLate') return <TooLate roomId={roomId} userId={userId} />;

  const sharing = state?.status === 'sharing';
  if (!sharing && historyShareDone(share)) {
    return (
      <Text size="T200" className={BreakWord} data-testid="history-share-notice">
        {historyShareText(share, userId)}
      </Text>
    );
  }
  return (
    <Box direction="Column" gap="200" data-testid="history-share-notice">
      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
        <b>{historyShareText(share, userId)}</b>
      </Text>
      <Button
        type="button"
        size="300"
        variant="Critical"
        fill="Soft"
        radii="300"
        disabled={sharing}
        before={sharing && <Spinner size="50" variant="Critical" fill="Soft" />}
        onClick={() => tryAgain(share)}
      >
        <Text size="B300">Try Again</Text>
      </Button>
    </Box>
  );
}
