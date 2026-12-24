import React, { useState } from 'react';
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
import { EventItem, ReactionGroup } from '../../../../backend/protocol.gen';
import { memberName, useMembersOf } from '../../../hooks/useMembers';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useOpenPersonCard } from '../../../state/personCard';
import { getMouseEventCords } from '../../../utils/dom';
import { shownReactions } from '../message/reactionOrder';
import { AddToPack } from '../../own-pack';
import { NO_TEXT, reactionKind } from '../../../components/message/reactionText';
import { nameInWords } from '../../../utils/nameInWords';

export type ReactionViewerProps = {
  roomId: string;
  initialKey?: string;
  /** The event whose reactions are shown, as it is now. */
  item: EventItem;
  requestClose: () => void;
};

/**
 * Its reactions in the order they had when the list opened, with new ones
 * after them: none moves from under the pointer because others react.
 */
const useSteadyReactions = (item: EventItem): ReactionGroup[] => {
  const reactions = shownReactions(item.reactions);
  const [order, setOrder] = useState(() => reactions.map(({ key }) => key));
  const added = reactions.map(({ key }) => key).filter((key) => !order.includes(key));
  if (added.length > 0) setOrder([...order, ...added]);
  return [...order, ...added]
    .map((key) => reactions.find((group) => group.key === key))
    .filter((group) => group !== undefined);
};

export const ReactionViewer = as<'div', ReactionViewerProps>(
  ({ className, roomId, initialKey, item, requestClose, ...props }, ref) => {
    const mediaUrl = useMediaUrl();
    const reactions = useSteadyReactions(item);
    const openProfile = useOpenPersonCard();

    const [chosenKey, setSelectedKey] = useState(initialKey);

    // Once nobody gives the chosen one anymore, the first of the others.
    const selected = reactions.find((group) => group.key === chosenKey) ?? reactions[0];
    const selectedKey = selected?.key ?? '';
    const selectedSenders = selected?.senders ?? [];
    // Re-renders when a sender's member entry arrives or changes.
    const memberOf = useMembersOf(
      roomId,
      selectedSenders.map((sender) => sender.userId)
    );
    const selectedShortcode =
      selected?.shortcode ?? getShortcodeFor(getHexcodeForEmoji(selectedKey)) ?? selectedKey;

    const title =
      reactionKind(selectedKey) === 'nothing'
        ? NO_TEXT.toLowerCase()
        : `:${nameInWords(selectedShortcode)}:`;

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
              role="tablist"
              aria-label="Reactions"
              direction="Row"
              wrap="Wrap"
              gap="200"
              alignItems="Center"
            >
              {reactions.map(({ key, senders, shortcode }) => (
                <Reaction
                  roomId={roomId}
                  key={key}
                  reaction={key}
                  shortcode={shortcode}
                  count={senders.length}
                  role="tab"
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
              <Text size="H3" truncate>
                {selected ? `Reacted with ${title}` : 'No Reactions'}
              </Text>
            </Box>
            <IconButton size="300" aria-label="Close reactions" onClick={requestClose}>
              <Icon src={Icons.Cross} />
            </IconButton>
          </Header>
          <Box grow="Yes">
            <Scroll visibility="Hover" hideTrack size="300">
              <Box className={css.Content} direction="Column">
                {selected && <EmojiPreview emoji={selectedKey} roomId={roomId} />}
                {selectedKey.startsWith('mxc://') && (
                  <AddToPack
                    key={selectedKey}
                    seen={{ mxc: selectedKey, shortcode: selectedShortcode, kind: 'emoji' }}
                  />
                )}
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
