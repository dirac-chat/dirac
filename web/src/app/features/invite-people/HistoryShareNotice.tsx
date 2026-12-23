import React from 'react';
import { Box, Button, color, Spinner, Text } from 'folds';
import { BreakWord } from '../../styles/Text.css';
import { useHistoryShare } from '../../state/hooks/historyShare';
import { historyShareDone, historyShareText } from '../../state/historyShare';

type HistoryShareNoticeProps = {
  roomId: string;
  userId: string;
};

// Shown after an invite sent from this page in this session that was to
// share the keys of the room's earlier messages: what became of them, and,
// while they did not all go, a way to send them again. Nothing shows
// otherwise.
export function HistoryShareNotice({ roomId, userId }: HistoryShareNoticeProps) {
  const [state, tryAgain] = useHistoryShare(roomId, userId);
  if (!state) return null;

  if (state.status === 'done' && historyShareDone(state.share)) {
    return (
      <Text size="T200" className={BreakWord} data-testid="history-share-notice">
        {historyShareText(state.share, userId)}
      </Text>
    );
  }
  const sharing = state.status === 'sharing';
  return (
    <Box direction="Column" gap="200" data-testid="history-share-notice">
      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
        <b>{historyShareText(state.share, userId)}</b>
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
