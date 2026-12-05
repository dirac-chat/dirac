import React from 'react';
import { Box, Button, color, config, Text } from 'folds';
import { useAtom } from 'jotai';
import { callRefusedAtom } from '../../state/callEmbed';
import { useCallEmbed } from '../../hooks/useCallEmbed';

/**
 * In a room's chat: the call the account answered there was over by the
 * time the answer reached it. A call room says so in its call view.
 */
export function CallEndedNotice({ roomId }: { roomId: string }) {
  const callEmbed = useCallEmbed();
  const [refusal, setRefusal] = useAtom(callRefusedAtom);
  if (callEmbed || refusal?.roomId !== roomId || refusal.reason !== 'ended') return null;
  return (
    <Box
      data-testid="call-ended-notice"
      alignItems="Center"
      justifyContent="Center"
      gap="300"
      style={{ padding: `${config.space.S200} ${config.space.S400}` }}
    >
      <Text style={{ color: color.Warning.Main }} size="L400">
        This call has ended.
      </Text>
      <Button size="300" variant="Secondary" fill="Soft" onClick={() => setRefusal(undefined)}>
        <Text size="B300">Dismiss</Text>
      </Button>
    </Box>
  );
}
