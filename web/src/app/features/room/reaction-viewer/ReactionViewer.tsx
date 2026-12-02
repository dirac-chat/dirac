import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import classNames from 'classnames';
import {
  Avatar,
  Box,
  Header,
  Icon,
  IconButton,
  Icons,
  Line,
  MenuItem,
  Scroll,
  Text,
  as,
  config,
} from 'folds';
import * as css from './ReactionViewer.css';
import { Reaction } from '../../../components/message';
import { getHexcodeForEmoji, getShortcodeFor } from '../../../plugins/emoji';
import { UserAvatar } from '../../../components/user-avatar';
import { EmojiPreview } from '../../../components/EmojiPreview';
import { EventItem } from '../../../../backend/protocol.gen';
import { memberName, useMembersOf } from '../../../hooks/useMembers';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useOpenUserRoomProfile } from '../../../state/hooks/userRoomProfile';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { getMouseEventCords } from '../../../utils/dom';
import { useReactionOrder } from '../message/reactionOrder';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { annotationsWithKey, shortcodeOf } from './reactionShortcode';

/**
 * The shortcode a custom emoji reaction was sent with. The reactions of an
 * event carry only their keys, so one reaction with the key is read: from
 * the homeserver's list of the event's relations, or, encrypted, through the
 * backend.
 */
const useReactionShortcode = (
  roomId: string,
  eventId: string | undefined,
  key: string
): string | undefined => {
  const account = useAccount();
  const command = useCommand();
  const { data } = useQuery({
    queryKey: [account, roomId, eventId, key, 'reactionShortcode'],
    enabled: !!eventId && key.startsWith('mxc://'),
    staleTime: Infinity,
    queryFn: async () => {
      const relations = (await command('raw.request', {
        method: 'GET',
        path: `/_matrix/client/v1/rooms/${encodeURIComponent(
          roomId
        )}/relations/${encodeURIComponent(eventId ?? '')}/m.annotation`,
        query: [['limit', '100']],
      })) as { chunk?: unknown };
      const shortcodes = await Promise.all(
        annotationsWithKey(relations.chunk, key)
          .slice(0, 3)
          .map(async (event) => {
            if (event.type === 'm.reaction') return shortcodeOf(event);
            if (!event.event_id) return undefined;
            const decrypted = await command('event.raw', { roomId, eventId: event.event_id }).catch(
              () => undefined
            );
            return shortcodeOf(decrypted);
          })
      );
      return shortcodes.find((shortcode) => shortcode !== undefined) ?? null;
    },
  });
  return data ?? undefined;
};

export type ReactionViewerProps = {
  roomId: string;
  initialKey?: string;
  /** The event whose reactions are shown, as it was when the viewer opened. */
  item: EventItem;
  requestClose: () => void;
};
export const ReactionViewer = as<'div', ReactionViewerProps>(
  ({ className, roomId, initialKey, item, requestClose, ...props }, ref) => {
    const mediaUrl = useMediaUrl();
    const reactions = useReactionOrder(item.reactions);
    const openProfile = useOpenUserRoomProfile();
    const spaceId = useSpaceIdOptionally();

    const [selectedKey, setSelectedKey] = useState<string>(
      () => initialKey ?? reactions[0]?.key ?? ''
    );

    const selectedSenders = reactions.find((group) => group.key === selectedKey)?.senders ?? [];
    // Re-renders when a sender's member entry arrives or changes.
    const memberOf = useMembersOf(
      roomId,
      selectedSenders.map((sender) => sender.userId)
    );
    const sentShortcode = useReactionShortcode(roomId, item.eventId, selectedKey);
    const selectedShortcode =
      sentShortcode ?? getShortcodeFor(getHexcodeForEmoji(selectedKey)) ?? selectedKey;

    return (
      <Box
        className={classNames(css.ReactionViewer, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        {/* Emoji tabber: a horizontal wrapping row across the top (replaces the
            old left sidebar) so reactions sit within easy one-thumb reach on
            mobile rather than along the far edge. */}
        <Box shrink="No" className={css.Tabber}>
          <Scroll visibility="Hover" hideTrack size="300">
            <Box
              className={css.TabberContent}
              direction="Row"
              wrap="Wrap"
              gap="200"
              alignItems="Center"
            >
              {reactions.map(({ key, senders }) => (
                <Reaction
                  roomId={roomId}
                  key={key}
                  reaction={key}
                  count={senders.length}
                  aria-selected={key === selectedKey}
                  onClick={() => setSelectedKey(key)}
                />
              ))}
            </Box>
          </Scroll>
        </Box>
        <Line variant="Surface" direction="Horizontal" size="300" />
        <Box grow="Yes" direction="Column">
          <Header className={css.Header} variant="Surface" size="600">
            <Box grow="Yes">
              <Text size="H3" truncate>{`Reacted with :${selectedShortcode}:`}</Text>
            </Box>
            <IconButton size="300" aria-label="Close reactions" onClick={requestClose}>
              <Icon src={Icons.Cross} />
            </IconButton>
          </Header>
          <Box grow="Yes">
            <Scroll visibility="Hover" hideTrack size="300">
              <Box className={css.Content} direction="Column">
                <EmojiPreview emoji={selectedKey} roomId={roomId} />
                {selectedSenders.map(({ userId: senderId }) => {
                  const member = memberOf(senderId);
                  const name = memberName(member, senderId);

                  return (
                    <MenuItem
                      key={senderId}
                      style={{ padding: `0 ${config.space.S200}` }}
                      radii="400"
                      onClick={(event) => {
                        openProfile(
                          roomId,
                          spaceId ?? undefined,
                          senderId,
                          getMouseEventCords(event.nativeEvent),
                          'Bottom'
                        );
                      }}
                      before={
                        <Avatar size="200">
                          <UserAvatar
                            userId={senderId}
                            src={mediaUrl(member?.avatarUrl, 100)}
                            alt={name}
                            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                          />
                        </Avatar>
                      }
                    >
                      <Box grow="Yes">
                        <Text size="T400" truncate>
                          {name}
                        </Text>
                      </Box>
                    </MenuItem>
                  );
                })}
              </Box>
            </Scroll>
          </Box>
        </Box>
      </Box>
    );
  }
);
