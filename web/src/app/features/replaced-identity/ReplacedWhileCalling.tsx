import React, { useLayoutEffect, useState } from 'react';
import { Box, Icon, Icons, Text, color, config, toRem } from 'folds';
import { useCommand } from '../../../backend/hooks';
import { Act } from '../../components/act';
import { useRoomCall } from '../../hooks/useCall';
import { MeantPresses } from '../../hooks/useMeantPress';
import { useDoing } from '../person-card/useDoing';
import { listed, useCalled, useReplacedPeople, useVerifyAgain } from './useReplaced';

function Line({ roomId, userIds }: { roomId: string; userIds: string[] }) {
  const command = useCommand();
  const names = useCalled(roomId, userIds);
  const verifyAgain = useVerifyAgain();
  const { busy, problem, run } = useDoing();
  return (
    <Box
      shrink="No"
      alignItems="Center"
      gap="300"
      wrap="Wrap"
      role="status"
      data-testid="replaced-while-calling"
      style={{ padding: `${config.space.S200} ${config.space.S400}` }}
    >
      <Box grow="Yes" gap="300" alignItems="Center" style={{ flexBasis: toRem(250), minWidth: 0 }}>
        <Icon
          src={Icons.Warning}
          size="100"
          filled
          style={{ color: color.Warning.Main, flexShrink: 0 }}
        />
        <Box direction="Column" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          {/* However large the letters are, most of the window stays the call's; less in a low room. */}
          <Text size="T300" style={{ maxHeight: 'var(--call-notice, 30vh)', overflowY: 'auto' }}>
            {names.length === 1
              ? `${names[0]}’s verified identity has changed. Dirac is holding back new call keys, so they may stop seeing or hearing you. Share Anyway marks them as unverified in every room and may also share pending messages and room history.`
              : `The identities you verified for ${listed(
                  names
                )} have changed. Dirac is holding back new call keys, so they may stop seeing or hearing you. Share Anyway marks them all as unverified in every room and may also share pending messages and room history.`}
          </Text>
          {problem && (
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {problem}
            </Text>
          )}
        </Box>
      </Box>
      <Box gap="200" alignItems="Center" wrap="Wrap" style={{ marginInlineStart: 'auto' }}>
        <Act
          acts
          disabled={busy}
          onClick={() => run(() => command('user.giveUpVerification', { userIds }))}
        >
          Share Anyway
        </Act>
        <Act busy={busy} onClick={() => run(() => verifyAgain(userIds[0]))}>
          Verify Again
        </Act>
      </Box>
    </Box>
  );
}

/**
 * While the account is in a call: that somebody in it has another identity
 * than the one the user verified, and gets no new key of the call until the
 * user decided. The call itself goes on. It comes where a button of the call can have been: a press
 * on its way to that one gives out nothing.
 */
export function ReplacedWhileCalling({ roomId }: { roomId: string }) {
  const replaced = useReplacedPeople(roomId);
  const members = useRoomCall(roomId)?.members;
  const userIds = replaced?.filter((userId) => members?.some((one) => one.userId === userId)) ?? [];
  // Also where it comes with the bar around it, it has just come.
  const [isThere, setIsThere] = useState(false);
  useLayoutEffect(() => setIsThere(true), []);
  return (
    <MeantPresses offered={isThere ? userIds.join(' ') : ''}>
      {userIds.length > 0 && <Line roomId={roomId} userIds={userIds} />}
    </MeantPresses>
  );
}
