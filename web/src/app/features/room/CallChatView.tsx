import React from 'react';
import { Box, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider, toRem } from 'folds';
import { useSetAtom } from 'jotai';
import { Page, PageHeader } from '../../components/page';
import { callChatAtom } from '../../state/callEmbed';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { RoomView } from './RoomView';

type CallChatViewProps = {
  room: RoomSummary;
  details: RoomDetails;
  direct: boolean;
  eventId?: string;
};

/** The room's chat beside its call; on a phone, in place of it. */
export function CallChatView({ room, details, direct, eventId }: CallChatViewProps) {
  const setChat = useSetAtom(callChatAtom);
  const screenSize = useScreenSizeContext();

  return (
    <Page
      style={{
        width: screenSize === ScreenSize.Desktop ? toRem(456) : '100%',
        flexShrink: 0,
        flexGrow: 0,
      }}
    >
      <PageHeader>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes">
            <Text size="H5" truncate>
              Chat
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
      <Box grow="Yes" direction="Column">
        <RoomView
          room={room}
          details={details}
          direct={direct}
          eventId={eventId}
          membersOpen={false}
          onMembersToggle={() => undefined}
          callChat
        />
      </Box>
    </Page>
  );
}
