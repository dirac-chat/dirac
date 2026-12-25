import React from 'react';
import { Box, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider } from 'folds';
import { useSetAtom } from 'jotai';
import { RoomSummary } from '../../../backend/protocol.gen';
import { PageHeader } from '../../components/page';
import { callChatAtom } from '../../state/callEmbed';
import { HeaderOverThread } from '../room/ThreadRootHeader.css';

export function CallChatHeader({
  room,
}: {
  room?: Pick<RoomSummary, 'roomId' | 'name' | 'canonicalAlias'>;
}) {
  const setChat = useSetAtom(callChatAtom);
  return (
    <PageHeader className={HeaderOverThread}>
      <Box grow="Yes" alignItems="Center" gap="200">
        <Box grow="Yes">
          <Text
            size="H5"
            truncate
            aria-live={room ? 'polite' : undefined}
            aria-atomic={room ? true : undefined}
          >
            {room ? (
              <span key={room.roomId}>{room.name || room.canonicalAlias || room.roomId}</span>
            ) : (
              'Chat'
            )}
          </Text>
        </Box>
        <Box shrink="No" alignItems="Center">
          <TooltipProvider
            position="Bottom"
            align="End"
            offset={4}
            tooltip={
              <Tooltip>
                <Text>Close</Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                ref={triggerRef}
                variant="Surface"
                onClick={() => setChat(false)}
                aria-label="Close chat"
              >
                <Icon src={Icons.Cross} />
              </IconButton>
            )}
          </TooltipProvider>
        </Box>
      </Box>
    </PageHeader>
  );
}
