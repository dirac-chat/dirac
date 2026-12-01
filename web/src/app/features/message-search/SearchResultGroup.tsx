import React, { MouseEventHandler, ReactNode, useCallback, useMemo, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { HTMLReactParserOptions } from 'html-react-parser';
import {
  Avatar,
  Box,
  Chip,
  Header,
  Icon,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
} from 'folds';
import { Opts as LinkifyOpts } from 'linkifyjs';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import {
  factoryRenderLinkifyWithMention,
  getHtmlParser,
  LINKIFY_OPTS,
  makeHighlightRegex,
  makeMentionCustomProps,
  MessageRenderContext,
  renderMention,
} from '../../plugins/react-custom-html-parser';
import { getMxIdLocalPart, isRoomAlias } from '../../utils/matrix';
import {
  AvatarBase,
  ImageContent,
  MSticker,
  ModernLayout,
  RedactedContent,
  Time,
  Username,
  UsernameBold,
} from '../../components/message';
import { MessageContent } from '../../components/RenderMessageContent';
import { Image } from '../../components/media';
import { ImageViewer } from '../../components/image-viewer';
import * as customHtmlCss from '../../styles/CustomHtml.css';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { ResultItem, SearchProfile } from './useMessageSearch';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useSpoilerClickHandler } from '../../hooks/useSpoilerClickHandler';
import { useMediaClient, useMediaUrl } from '../../hooks/useMediaClient';
import { useRooms } from '../../hooks/useRooms';
import { roomAvatarMxc, roomIdForAlias } from '../../state/rooms';
import { useSenderLook } from '../../hooks/usePowerTags';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { PowerIcon } from '../../components/power';
import { copyToClipboard } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import { getMessageIndexClient } from '../message-index/MessageIndexClient';
import { SearchEvent } from '../message-index/storedEventMapper';
import type {
  StoredMessage,
  StoredMessageDebug,
  StoredReactionSummary,
} from '../message-index/types';
import { useSetting } from '../../state/hooks/settings';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { settingsAtom } from '../../state/settings';
import { PopOut } from '../../components/popout';
import { IImageContent } from '../../../types/matrix/common';
import { useAccount } from '../../../backend/hooks';
import { RoomSummary } from '../../../backend/protocol.gen';

const POLL_START_TYPES = ['m.poll.start', 'org.matrix.msc3381.poll.start'];

type SearchResultGroupProps = {
  room: RoomSummary;
  direct: boolean;
  highlights: string[];
  searchTerm?: string;
  items: ResultItem[];
  urlPreview?: boolean;
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
  legacyUsernameColor?: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};

type DebugSelection = {
  roomId: string;
  roomName: string;
  event: SearchEvent;
  item: ResultItem;
  mainEventId: string;
  openThreadRootId?: string;
};

function SearchResultReactions({ reactions }: { reactions: StoredReactionSummary[] }) {
  const media = useMediaClient();

  return (
    <Box gap="100" wrap="Wrap" style={{ marginTop: config.space.S100 }}>
      {reactions.map((reaction) => (
        <Chip key={reaction.reactionCanonicalKey} variant="Surface" radii="Pill">
          <Box alignItems="Center" gap="100">
            {reaction.reactionKind === 'custom' && reaction.reactionMxcUrl ? (
              <img
                src={media.mxcUrlToHttp(reaction.reactionMxcUrl) ?? reaction.reactionMxcUrl}
                alt={reaction.shortcode ?? reaction.reactionMxcUrl}
                style={{ width: 16, height: 16, objectFit: 'contain' }}
              />
            ) : (
              <Text size="T200">{reaction.reactionUnicode}</Text>
            )}
            {reaction.reactionKind === 'custom' && (
              <Text size="T200">{`:${reaction.shortcode ?? 'custom'}:`}</Text>
            )}
            <Text size="T200">{reaction.count}</Text>
          </Box>
        </Chip>
      ))}
    </Box>
  );
}

const ATTACHMENT_LABELS: Record<string, string> = {
  'm.image': 'Image attachment',
  'm.video': 'Video attachment',
  'm.file': 'File attachment',
  'm.audio': 'Audio attachment',
  'm.location': 'Location',
};

/**
 * What stands in for an attachment whose file the result does not carry: the
 * index keeps the text of a message, not its media.
 */
function getAttachmentPlaceholder(event: SearchEvent): { label: string; name?: string } | null {
  const { content, type } = event;
  const hasMediaSource = typeof content.url === 'string' || typeof content.file === 'object';
  if (hasMediaSource) return null;

  const name = typeof content.body === 'string' ? content.body : undefined;
  if (type === 'm.sticker') return { label: 'Sticker', name };
  const label =
    typeof content.msgtype === 'string' ? ATTACHMENT_LABELS[content.msgtype] : undefined;
  return label ? { label, name } : null;
}

const textOf = (value: unknown): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const text = record['m.text'] ?? record['org.matrix.msc1767.text'] ?? record.body;
  return typeof text === 'string' ? text : undefined;
};

function getPollPreview(event: SearchEvent): { question: string; answers: string[] } | null {
  const pollData = POLL_START_TYPES.map((type) => event.content[type]).find(
    (data) => data && typeof data === 'object'
  ) as Record<string, unknown> | undefined;
  if (!pollData) return null;

  const question = textOf(pollData.question) ?? '';
  const answers = Array.isArray(pollData.answers)
    ? pollData.answers.flatMap((answer) => textOf(answer) ?? [])
    : [];

  return question ? { question, answers } : null;
}

function AttachmentPlaceholder({ label, name }: { label: string; name?: string }) {
  return (
    <Box grow="Yes" gap="200" alignItems="Center">
      <Icon size="200" src={Icons.File} />
      <Box direction="Column">
        <Text size="T400">{label}</Text>
        {name && (
          <Text size="T300" priority="300">
            {name}
          </Text>
        )}
      </Box>
    </Box>
  );
}

export function SearchResultGroup({
  room,
  direct,
  highlights,
  searchTerm,
  items,
  urlPreview,
  onOpen,
  legacyUsernameColor,
  hour24Clock,
  dateFormatString,
}: SearchResultGroupProps) {
  const account = useAccount();
  const rooms = useRooms();
  const media = useMediaClient();
  const mediaUrl = useMediaUrl();
  const mediaAutoLoad = useRoomMediaAutoLoad(room.roomId);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const [debugMenuAnchor, setDebugMenuAnchor] = useState<RectCords>();
  const [debugSelection, setDebugSelection] = useState<DebugSelection>();
  const highlightRegex = useMemo(() => makeHighlightRegex(highlights), [highlights]);
  const senderLook = useSenderLook(room.roomId, useRoomDetails(room.roomId), !!legacyUsernameColor);

  // The senders as the homeserver named them with the results. The local
  // index keeps no names: its results fall back to the user ID.
  const profiles = useMemo(() => {
    const known = new Map<string, SearchProfile>();
    items.forEach((item) => {
      Object.entries(item.context.profile_info).forEach(([userId, profile]) => {
        known.set(userId, profile);
      });
    });
    return known;
  }, [items]);

  const mentionClickHandler = useMentionClickHandler(room.roomId);
  const spoilerClickHandler = useSpoilerClickHandler();

  const renderContext = useMemo<MessageRenderContext>(
    () => ({
      userId: account,
      room: (roomIdOrAlias) => {
        const id = isRoomAlias(roomIdOrAlias)
          ? roomIdForAlias(rooms, roomIdOrAlias)
          : roomIdOrAlias;
        const found = id ? rooms.get(id) : undefined;
        return found ? { roomId: found.roomId, name: found.name } : undefined;
      },
      memberName: (userId) => profiles.get(userId)?.displayname,
      mediaUrl: (mxcUrl) => media.mxcUrlToHttp(mxcUrl),
    }),
    [account, rooms, profiles, media]
  );
  const linkifyOpts = useMemo<LinkifyOpts>(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(renderContext, room.roomId, href, makeMentionCustomProps(mentionClickHandler))
      ),
    }),
    [renderContext, room.roomId, mentionClickHandler]
  );
  const htmlReactParserOptions = useMemo<HTMLReactParserOptions>(
    () =>
      getHtmlParser(renderContext, room.roomId, {
        linkifyOpts,
        highlightRegex,
        handleSpoilerClick: spoilerClickHandler,
        handleMentionClick: mentionClickHandler,
      }),
    [
      renderContext,
      room.roomId,
      linkifyOpts,
      highlightRegex,
      mentionClickHandler,
      spoilerClickHandler,
    ]
  );

  const renderBody = (event: SearchEvent, displayName: string): ReactNode => {
    const redaction = event.unsigned?.redacted_because;
    if (redaction) return <RedactedContent reason={redaction.content?.reason} />;

    if (event.type === 'm.room.message' || event.type === 'm.sticker') {
      const placeholder = getAttachmentPlaceholder(event);
      if (placeholder) return <AttachmentPlaceholder {...placeholder} />;
    }

    if (event.type === 'm.room.message') {
      const content = event.content['m.new_content'] ?? event.content;
      const getContent = <T,>() => content as T;
      return (
        <MessageContent
          roomId={room.roomId}
          displayName={displayName}
          senderId={event.sender}
          msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
          ts={event.origin_server_ts}
          getContent={getContent}
          mediaAutoLoad={mediaAutoLoad}
          urlPreview={urlPreview}
          htmlReactParserOptions={htmlReactParserOptions}
          linkifyOpts={linkifyOpts}
          highlightRegex={highlightRegex}
          outlineAttachment
        />
      );
    }

    if (event.type === 'm.sticker') {
      return (
        <MSticker
          content={event.content as IImageContent}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={mediaAutoLoad}
              senderId={event.sender}
              renderImage={(p) => <Image {...p} />}
              renderViewer={(p) => <ImageViewer {...p} />}
            />
          )}
        />
      );
    }

    if (POLL_START_TYPES.includes(event.type)) {
      const poll = getPollPreview(event);
      if (!poll) {
        return (
          <Text size="T300" priority="300">
            Poll
          </Text>
        );
      }
      return (
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="T400">
            <b>{poll.question}</b>
          </Text>
          {poll.answers.slice(0, 5).map((answer) => (
            <Text key={answer} size="T300" priority="300">
              {answer}
            </Text>
          ))}
        </Box>
      );
    }

    return (
      <Box grow="Yes" direction="Column">
        <Text size="T400" priority="300">
          <code className={customHtmlCss.Code}>{event.type}</code>
          {' event'}
        </Text>
      </Box>
    );
  };

  const handleOpenClick: MouseEventHandler = (evt) => {
    const eventId = evt.currentTarget.getAttribute('data-event-id');
    const threadRootId = evt.currentTarget.getAttribute('data-thread-root-id') ?? undefined;
    if (!eventId) return;
    onOpen(room.roomId, eventId, threadRootId);
  };

  const closeDebugMenu = useCallback(() => {
    setDebugMenuAnchor(undefined);
    setDebugSelection(undefined);
  }, []);

  const handleCopyDebugData = useCallback(async () => {
    if (!debugSelection) return;

    const { event, item, mainEventId, openThreadRootId, roomId, roomName } = debugSelection;
    const { storedMessage: cachedStoredMessage } = item;
    let storedMessage: StoredMessage | null | undefined = cachedStoredMessage;
    let storedMessageDebug: StoredMessageDebug | undefined;
    let searchMatchDebug:
      | {
          query: string;
          matches: boolean;
        }
      | undefined;
    try {
      const client = getMessageIndexClient();
      if (!client.isInitialized()) {
        await client.init(account);
      }
      if (client.isInitialized() && client.isPersistentStorageAvailable()) {
        storedMessageDebug = await client.getStoredMessageDebug(roomId, event.event_id);
        storedMessage = storedMessageDebug.message;
        const sanitizedQuery = searchTerm
          ? searchTerm
              .split(/\s+/)
              .filter((w) => w.length > 0)
              .map((w) => `"${w.replace(/"/g, '""')}"`)
              .join(' ')
          : '';
        if (sanitizedQuery) {
          searchMatchDebug = await client.debugSearchMatch(roomId, event.event_id, sanitizedQuery);
        }
      }
    } catch {
      // Preserve the rest of the debug payload if the worker lookup fails.
    }

    copyToClipboard(
      JSON.stringify(
        {
          roomId,
          roomName,
          eventId: event.event_id,
          mainEventId,
          openThreadRootId: openThreadRootId ?? null,
          highlights,
          result: {
            rank: item.rank,
            context: item.context,
          },
          event: {
            event_id: event.event_id,
            room_id: event.room_id,
            sender: event.sender,
            origin_server_ts: event.origin_server_ts,
            type: event.type,
            content: event.content,
          },
          storedMessage: storedMessage ?? null,
          ftsDebug: storedMessageDebug
            ? {
                rowId: storedMessageDebug.message?.row_id ?? null,
                searchText: storedMessageDebug.message?.search_text ?? null,
                ftsSearchText: storedMessageDebug.fts_search_text,
              }
            : null,
          queryDebug: searchMatchDebug ?? null,
        },
        null,
        2
      )
    );
    closeDebugMenu();
  }, [account, closeDebugMenu, debugSelection, highlights, searchTerm]);

  return (
    <Box direction="Column" gap="200" data-testid="search-result-group" data-room-id={room.roomId}>
      <Header size="300">
        <Box gap="200" grow="Yes">
          <Avatar size="200" radii="300">
            <RoomAvatar
              roomId={room.roomId}
              src={mediaUrl(roomAvatarMxc(room, direct), 96)}
              alt={room.name}
              renderFallback={() => (
                <RoomIcon
                  size="50"
                  joinRule={room.joinRule ?? 'restricted'}
                  roomType={room.roomType}
                  filled
                />
              )}
            />
          </Avatar>
          <Text size="H4" truncate>
            {room.name}
          </Text>
        </Box>
      </Header>
      <Box direction="Column" gap="100">
        {items.map((item) => {
          const { event } = item;

          const profile = profiles.get(event.sender);
          const displayName =
            profile?.displayname ?? getMxIdLocalPart(event.sender) ?? event.sender;

          const relation = event.content['m.relates_to'];
          const mainEventId =
            (relation?.rel_type === 'm.replace' ? relation.event_id : event.event_id) ?? '';
          const openThreadRootId: string | undefined =
            relation?.rel_type === 'm.thread' ? relation.event_id : undefined;

          const look = senderLook(event.sender);
          return (
            <SequenceCard
              key={event.event_id}
              style={{ padding: config.space.S400 }}
              variant="SurfaceVariant"
              direction="Column"
              data-testid="search-result"
              data-event-id={event.event_id}
            >
              <ModernLayout
                before={
                  <AvatarBase>
                    <Avatar size="300">
                      <UserAvatar
                        userId={event.sender}
                        src={mediaUrl(profile?.avatar_url, 48)}
                        alt={displayName}
                        renderFallback={() => <Icon size="200" src={Icons.User} filled />}
                      />
                    </Avatar>
                  </AvatarBase>
                }
              >
                <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
                  <Box gap="200" alignItems="Baseline">
                    <Box alignItems="Center" gap="200">
                      <Username style={{ color: look.color }}>
                        <Text as="span" truncate>
                          <UsernameBold>{displayName}</UsernameBold>
                        </Text>
                      </Username>
                      {look.tagIcon && (
                        <PowerIcon size="100" iconSrc={look.tagIcon} name={look.tagName} />
                      )}
                    </Box>
                    <Time
                      ts={event.origin_server_ts}
                      hour24Clock={hour24Clock}
                      dateFormatString={dateFormatString}
                    />
                  </Box>
                  <Box shrink="No" gap="200" alignItems="Center">
                    <Chip
                      data-event-id={mainEventId}
                      data-thread-root-id={openThreadRootId}
                      onClick={handleOpenClick}
                      onContextMenu={
                        !developerTools
                          ? undefined
                          : (evt) => {
                              evt.preventDefault();
                              evt.stopPropagation();
                              setDebugMenuAnchor({
                                x: evt.clientX,
                                y: evt.clientY,
                                width: 0,
                                height: 0,
                              });
                              setDebugSelection({
                                roomId: room.roomId,
                                roomName: room.name,
                                event,
                                item,
                                mainEventId,
                                openThreadRootId,
                              });
                            }
                      }
                      variant="Secondary"
                      radii="400"
                    >
                      <Text size="T200">Open</Text>
                    </Chip>
                  </Box>
                </Box>
                {renderBody(event, displayName)}
                {item.storedMessage?.reaction_summaries &&
                  item.storedMessage.reaction_summaries.length > 0 && (
                    <SearchResultReactions reactions={item.storedMessage.reaction_summaries} />
                  )}
              </ModernLayout>
            </SequenceCard>
          );
        })}
      </Box>
      {developerTools && (
        <PopOut
          anchor={debugMenuAnchor}
          position="Bottom"
          align="Start"
          offset={4}
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                onDeactivate: closeDebugMenu,
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                escapeDeactivates: stopPropagation,
              }}
            >
              <Menu variant="Surface">
                <Box direction="Column" style={{ padding: config.space.S100 }}>
                  <MenuItem size="300" variant="Surface" radii="300" onClick={handleCopyDebugData}>
                    <Text size="T300">Copy Debug Data</Text>
                  </MenuItem>
                </Box>
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </Box>
  );
}
