import React, { useCallback } from 'react';
import { Box, Button, color, Spinner, Text } from 'folds';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useCommand } from '../../../backend/hooks';
import { BreakWord } from '../../styles/Text.css';

type HistoryShareNoticeProps = {
  roomId: string;
  userId: string;
  // Why the invite could not share the room's history.
  error: string;
};

// Shown after an invite that went through while the keys of the room's
// earlier messages could not be sent to the invitee, with a way to send them
// again.
export function HistoryShareNotice({ roomId, userId, error }: HistoryShareNoticeProps) {
  const command = useCommand();
  const [shareState, share] = useAsyncCallback<null, Error, []>(
    useCallback(() => command('room.shareHistory', { roomId, userId }), [command, roomId, userId])
  );

  if (shareState.status === AsyncStatus.Success) {
    return (
      <Text size="T200" className={BreakWord}>
        The room&apos;s earlier messages were shared with {userId}.
      </Text>
    );
  }
  const reason = shareState.status === AsyncStatus.Error ? shareState.error.message : error;
  const sharing = shareState.status === AsyncStatus.Loading;
  return (
    <Box direction="Column" gap="200" data-testid="history-share-notice">
      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
        <b>
          {userId} is invited, but the room&apos;s earlier messages could not be shared with them:{' '}
          {reason}
        </b>
      </Text>
      <Button
        type="button"
        size="300"
        variant="Critical"
        fill="Soft"
        radii="300"
        disabled={sharing}
        before={sharing && <Spinner size="50" variant="Critical" fill="Soft" />}
        onClick={() => share().catch(() => undefined)}
      >
        <Text size="B300">Try Again</Text>
      </Button>
    </Box>
  );
}
