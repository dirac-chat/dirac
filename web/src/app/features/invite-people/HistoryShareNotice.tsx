import React, { useEffect } from 'react';
import { Box, Button, color, Spinner, Text } from 'folds';
import { useAccount, useCommand, useStreamValue } from '../../../backend/hooks';
import { Act } from '../../components/act';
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
        <Act
          busy={busy || going}
          onClick={() => run(() => command('user.giveUpVerification', { userIds: [userId] }))}
        >
          Send Anyway
        </Act>
        {!verifyBeside && (
          <Act disabled={busy || going} onClick={() => run(() => verifyAgain(userId))}>
            Verify Again
          </Act>
        )}
      </Box>
    </Box>
  );
}

// Shown after an invite sent from this page in this session that was to
// share the keys of the room's earlier messages: what became of them, and,
// while they did not all go, a way to send them again. Also, whenever it was
// sent, while they wait for the invitee's identity. Nothing shows otherwise.
export function HistoryShareNotice({ roomId, userId, verifyBeside }: HistoryShareNoticeProps) {
  const [state, tryAgain] = useHistoryShare(roomId, userId);
  const waiting = useStreamValue('heldHistory', { roomId }, useAccount());
  const held = waiting?.includes(userId) === true;
  // They went by themselves, or go now: what became of them is asked for.
  const share = state?.share;
  const over = waiting && !held && state?.status === 'done' && share?.t === 'identityReplaced';
  useEffect(() => {
    if (over) tryAgain();
  }, [over, tryAgain]);

  if (held || share?.t === 'identityReplaced') {
    return <Held roomId={roomId} userId={userId} verifyBeside={verifyBeside} going={!held} />;
  }
  if (!state || !share) return null;

  if (state.status === 'done' && historyShareDone(share)) {
    return (
      <Text size="T200" className={BreakWord} data-testid="history-share-notice">
        {historyShareText(share, userId)}
      </Text>
    );
  }
  const sharing = state.status === 'sharing';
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
        onClick={tryAgain}
      >
        <Text size="B300">Try Again</Text>
      </Button>
    </Box>
  );
}
