import React from 'react';
import { Icon, IconButton, Icons, Text, Tooltip, TooltipProvider } from 'folds';
import classNames from 'classnames';
import { useSetAtom } from 'jotai';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { PageHeader } from '../../components/page';
import { callChatAtom } from '../../state/callEmbed';
import { OwnDirection } from '../../styles/Text.css';
import { roomTitle } from './room-header/RoomNames';
import { HeaderOverThread } from './ThreadRootHeader.css';
import * as css from './RoomViewHeader.css';

type CallChatHeaderProps = {
  /** Named where the chat covers the call. */
  room?: Pick<RoomSummary, 'roomId' | 'name' | 'canonicalAlias'>;
};

/** Above the chat of a call, whose room has its own header above the call. */
export function CallChatHeader({ room }: CallChatHeaderProps) {
  const setChatOpen = useSetAtom(callChatAtom);
  return (
    <PageHeader className={HeaderOverThread}>
      <div className={css.Apart}>
        <Text
          size="H5"
          dir={room ? 'auto' : undefined}
          className={classNames(css.Names, room && OwnDirection)}
          aria-live="polite"
          aria-atomic
          truncate
        >
          {room ? roomTitle(room) : 'Chat'}
        </Text>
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
          {(hinted) => (
            <IconButton
              ref={hinted}
              type="button"
              variant="Surface"
              aria-label="Close chat"
              onClick={() => setChatOpen(false)}
            >
              <Icon src={Icons.Cross} />
            </IconButton>
          )}
        </TooltipProvider>
      </div>
    </PageHeader>
  );
}
