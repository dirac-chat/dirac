import React from 'react';
import { Box, Icon, IconButton, Icons, Text, Tooltip, TooltipProvider } from 'folds';
import { useSetAtom } from 'jotai';
import { PageHeader } from '../../components/page';
import { callChatAtom } from '../../state/callEmbed';

export function CallChatHeader() {
  const setChat = useSetAtom(callChatAtom);
  return (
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
  );
}
