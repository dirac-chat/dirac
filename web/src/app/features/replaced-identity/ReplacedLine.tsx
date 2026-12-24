import React from 'react';
import { Box, Icon, IconButton, Icons, Text, color, config, toRem } from 'folds';
import { Act } from '../../components/act';
import { useDoing } from '../person-card/useDoing';
import { WHY, useCalled, useLineOf, useVerifyAgain } from './useReplaced';

function Line({
  roomId,
  userId,
  onPutAway,
}: {
  roomId: string;
  userId: string;
  onPutAway: () => void;
}) {
  const [name] = useCalled(roomId, [userId]);
  const verifyAgain = useVerifyAgain();
  const { busy, problem, run } = useDoing();
  return (
    <Box
      alignItems="Center"
      gap="300"
      wrap="Wrap"
      role="status"
      data-replaced-line={userId}
      style={{ padding: `${config.space.S200} ${config.space.S200} 0 ${config.space.S300}` }}
    >
      <Box grow="Yes" gap="300" alignItems="Center" style={{ flexBasis: toRem(250), minWidth: 0 }}>
        <Icon
          src={Icons.Warning}
          size="100"
          filled
          style={{ color: color.Warning.Main, flexShrink: 0 }}
        />
        <Box direction="Column" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <Text size="T300">
            <b>{name}</b>’s identity has changed since you verified them. Your encrypted messages in
            this room are on hold.
          </Text>
          <Text size="T200" priority="300">
            {WHY}
          </Text>
          {problem && (
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {problem}
            </Text>
          )}
        </Box>
      </Box>
      <Box gap="100" alignItems="Center" style={{ marginInlineStart: 'auto' }}>
        <Act busy={busy} onClick={() => run(() => verifyAgain(userId))}>
          Verify Again
        </Act>
        <IconButton
          variant="SurfaceVariant"
          size="300"
          radii="300"
          aria-label="Close"
          onClick={onPutAway}
        >
          <Icon src={Icons.Cross} size="50" />
        </IconButton>
      </Box>
    </Box>
  );
}

/**
 * Above the message box: that somebody in the room has another identity than
 * the one the user verified. Of several it names one after the other.
 */
export function ReplacedLine({ roomId }: { roomId: string }) {
  const { userId, putAway } = useLineOf(roomId);
  return userId ? <Line key={userId} roomId={roomId} userId={userId} onPutAway={putAway} /> : null;
}
