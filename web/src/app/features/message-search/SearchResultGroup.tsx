/* eslint-disable react/destructuring-assignment */
import React, { MouseEventHandler, useCallback, useMemo, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import { IEventWithRoomId, JoinRule, MsgType, RelationType, Room } from 'matrix-js-sdk';
import { M_POLL_START } from 'matrix-js-sdk/lib/@types/polls';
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
import { drawerAwareAllowOutsideClick, drawerAwareClickOutsideDeactivates } from '../../components/drawer/focusTrap';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import {
  factoryRenderLinkifyWithMention,
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
  makeHighlightRegex,
  makeMentionCustomProps,
  renderMatrixMention,
} from '../../plugins/react-custom-html-parser';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../utils/matrix';
import { useMatrixEventRenderer } from '../../hooks/useMatrixEventRenderer';
import {
  GetContentCallback,
  MessageEvent,
  StablePollStart,
  StateEvent,
} from '../../../types/matrix/room';
import {
  AvatarBase,
  ImageContent,
  MSticker,
  ModernLayout,
  RedactedContent,
  Reply,
  Time,
  Username,
  UsernameBold,
} from '../../components/message';
import { RenderMessageContent } from '../../components/RenderMessageContent';
import { Image } from '../../components/media';
import { ImageViewer } from '../../components/image-viewer';
import * as customHtmlCss from '../../styles/CustomHtml.css';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { getMemberAvatarMxc, getMemberDisplayName, getRoomAvatarUrl } from '../../utils/room';
import { ResultItem } from './useMessageSearch';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useSpoilerClickHandler } from '../../hooks/useSpoilerClickHandler';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { usePowerLevels } from '../../hooks/usePowerLevels';
import { usePowerLevelTags } from '../../hooks/usePowerLevelTags';
import { useTheme } from '../../hooks/useTheme';
import { PowerIcon } from '../../components/power';
import colorMXID from '../../../util/colorMXID';
import {
  getPowerTagIconSrc,
  useAccessiblePowerTagColors,
  useGetMemberPowerTag,
} from '../../hooks/useMemberPowerTag';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useRoomCreatorsTag } from '../../hooks/useRoomCreatorsTag';
import { copyToClipboard } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import { getMessageIndexClient } from '../message-index/MessageIndexClient';
import type {
  StoredMessage,
  StoredMessageDebug,
  StoredReactionSummary,
} from '../message-index/types';
import { useSetting } from '../../state/hooks/settings';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { settingsAtom } from '../../state/settings';
import { PopOut } from '../../components/popout';

type SearchResultGroupProps = {
  room: Room;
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
  event: IEventWithRoomId;
  item: ResultItem;
  mainEventId: string;
  openThreadRootId?: string;
};

function SearchResultReactions({
  reactions,
  useAuthentication,
}: {
  reactions: StoredReactionSummary[];
  useAuthentication?: boolean;
}) {
  const mx = useMatrixClient();

  return (
    <Box gap="100" wrap="Wrap" style={{ marginTop: config.space.S100 }}>
      {reactions.map((reaction) => (
        <Chip key={reaction.reactionCanonicalKey} variant="Surface" radii="Pill">
          <Box alignItems="Center" gap="100">
            {reaction.reactionKind === 'custom' && reaction.reactionMxcUrl ? (
              <img
                src={
                  mxcUrlToHttp(mx, reaction.reactionMxcUrl, useAuthentication) ??
                  reaction.reactionMxcUrl
                }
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

function getAttachmentPlaceholder(
  event: IEventWithRoomId
): { label: string; name?: string } | null {
  const { content, type } = event;
  const msgType = content.msgtype;
  const hasMediaSource = typeof content.url === 'string' || typeof content.file === 'object';

  if (hasMediaSource) return null;

  if (type === 'm.sticker') {
    return {
      label: 'Sticker',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  if (msgType === MsgType.Image) {
    return {
      label: 'Image attachment',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  if (msgType === MsgType.Video) {
    return {
      label: 'Video attachment',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  if (msgType === MsgType.File) {
    return {
      label: 'File attachment',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  if (msgType === MsgType.Audio) {
    return {
      label: 'Audio attachment',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  if (msgType === MsgType.Location) {
    return {
      label: 'Location',
      name: typeof content.body === 'string' ? content.body : undefined,
    };
  }

  return null;
}

function getPollPreview(event: IEventWithRoomId): { question: string; answers: string[] } | null {
  const pollData =
    (event.content[M_POLL_START.name] as Record<string, unknown> | undefined) ||
    (event.content[M_POLL_START.altName] as Record<string, unknown> | undefined);
  if (!pollData) return null;

  const questionContent = pollData.question as Record<string, unknown> | undefined;
  const question =
    (questionContent?.['m.text'] as string | undefined) ||
    (questionContent?.['org.matrix.msc1767.text'] as string | undefined) ||
    (questionContent?.body as string | undefined) ||
    '';
  const answers = Array.isArray(pollData.answers)
    ? pollData.answers.flatMap((answer) => {
        if (!answer || typeof answer !== 'object') return [];
        const answerRecord = answer as Record<string, unknown>;
        const text =
          (answerRecord['m.text'] as string | undefined) ||
          (answerRecord['org.matrix.msc1767.text'] as string | undefined) ||
          (answerRecord.body as string | undefined);
        return text ? [text] : [];
      })
    : [];

  return question ? { question, answers } : null;
}

export function SearchResultGroup({
  room,
  highlights,
  searchTerm,
  items,
  urlPreview,
  onOpen,
  legacyUsernameColor,
  hour24Clock,
  dateFormatString,
}: SearchResultGroupProps) {
  const mx = useMatrixClient();
  const mediaAutoLoad = useRoomMediaAutoLoad(room.roomId);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const [debugMenuAnchor, setDebugMenuAnchor] = useState<RectCords>();
  const [debugSelection, setDebugSelection] = useState<DebugSelection>();
  const useAuthentication = useMediaAuthentication();
  const highlightRegex = useMemo(() => makeHighlightRegex(highlights), [highlights]);

  const powerLevels = usePowerLevels(room);
  const creators = useRoomCreators(room);

  const creatorsTag = useRoomCreatorsTag();
  const powerLevelTags = usePowerLevelTags(room, powerLevels);
  const getMemberPowerTag = useGetMemberPowerTag(room, creators, powerLevels);

  const theme = useTheme();
  const accessibleTagColors = useAccessiblePowerTagColors(theme.kind, creatorsTag, powerLevelTags);

  const mentionClickHandler = useMentionClickHandler(room.roomId);
  const spoilerClickHandler = useSpoilerClickHandler();

  const linkifyOpts = useMemo<LinkifyOpts>(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMatrixMention(mx, room.roomId, href, makeMentionCustomProps(mentionClickHandler))
      ),
    }),
    [mx, room, mentionClickHandler]
  );
  const htmlReactParserOptions = useMemo<HTMLReactParserOptions>(
    () =>
      getReactCustomHtmlParser(mx, room.roomId, {
        linkifyOpts,
        highlightRegex,
        useAuthentication,
        handleSpoilerClick: spoilerClickHandler,
        handleMentionClick: mentionClickHandler,
      }),
    [
      mx,
      room,
      linkifyOpts,
      highlightRegex,
      mentionClickHandler,
      spoilerClickHandler,
      useAuthentication,
    ]
  );

  const renderMatrixEvent = useMatrixEventRenderer<[IEventWithRoomId, string, GetContentCallback]>(
    {
      [MessageEvent.RoomMessage]: (event, displayName, getContent) => {
        if (event.unsigned?.redacted_because) {
          return <RedactedContent reason={event.unsigned?.redacted_because.content.reason} />;
        }

        const attachmentPlaceholder = getAttachmentPlaceholder(event);
        if (attachmentPlaceholder) {
          return (
            <Box grow="Yes" gap="200" alignItems="Center">
              <Icon size="200" src={Icons.File} />
              <Box direction="Column">
                <Text size="T400">{attachmentPlaceholder.label}</Text>
                {attachmentPlaceholder.name && (
                  <Text size="T300" priority="300">
                    {attachmentPlaceholder.name}
                  </Text>
                )}
              </Box>
            </Box>
          );
        }

        return (
          <RenderMessageContent
            roomId={room.roomId}
            displayName={displayName}
            senderId={event.sender}
            msgType={event.content.msgtype ?? ''}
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
      },
      [MessageEvent.Sticker]: (event, displayName, getContent) => {
        if (event.unsigned?.redacted_because) {
          return <RedactedContent reason={event.unsigned?.redacted_because.content.reason} />;
        }
        const attachmentPlaceholder = getAttachmentPlaceholder(event);
        if (attachmentPlaceholder) {
          return (
            <Box grow="Yes" gap="200" alignItems="Center">
              <Icon size="200" src={Icons.File} />
              <Box direction="Column">
                <Text size="T400">{attachmentPlaceholder.label}</Text>
                {attachmentPlaceholder.name && (
                  <Text size="T300" priority="300">
                    {attachmentPlaceholder.name}
                  </Text>
                )}
              </Box>
            </Box>
          );
        }
        return (
          <MSticker
            content={getContent()}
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
      },
      [MessageEvent.PollStart]: (event) => {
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
      },
      [StablePollStart]: (event) => {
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
      },
      [StateEvent.RoomTombstone]: (event) => {
        const { content } = event;
        return (
          <Box grow="Yes" direction="Column">
            <Text size="T400" priority="300">
              Room Tombstone. {content.body}
            </Text>
          </Box>
        );
      },
    },
    undefined,
    (event) => {
      if (event.unsigned?.redacted_because) {
        return <RedactedContent reason={event.unsigned?.redacted_because.content.reason} />;
      }
      return (
        <Box grow="Yes" direction="Column">
          <Text size="T400" priority="300">
            <code className={customHtmlCss.Code}>{event.type}</code>
            {' event'}
          </Text>
        </Box>
      );
    }
  );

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
      const userId = mx.getUserId();
      if (userId && !client.isInitialized()) {
        await client.init(userId);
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
  }, [closeDebugMenu, debugSelection, highlights, mx, searchTerm]);

  return (
    <Box direction="Column" gap="200">
      <Header size="300">
        <Box gap="200" grow="Yes">
          <Avatar size="200" radii="300">
            <RoomAvatar
              roomId={room.roomId}
              src={getRoomAvatarUrl(mx, room, 96, useAuthentication)}
              alt={room.name}
              renderFallback={() => (
                <RoomIcon
                  size="50"
                  joinRule={room.getJoinRule() ?? JoinRule.Restricted}
                  roomType={room.getType()}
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

          const displayName =
            getMemberDisplayName(room, event.sender) ??
            getMxIdLocalPart(event.sender) ??
            event.sender;
          const senderAvatarMxc = getMemberAvatarMxc(room, event.sender);

          const relation = event.content['m.relates_to'];
          const mainEventId =
            (relation?.rel_type === RelationType.Replace ? relation.event_id : event.event_id) ??
            '';
          const openThreadRootId =
            (relation?.rel_type === RelationType.Thread ? relation.event_id : undefined) ??
            room.findEventById(mainEventId)?.threadRootId ??
            (room.getThread(mainEventId) ? mainEventId : undefined);

          const getContent = (() =>
            event.content['m.new_content'] ?? event.content) as GetContentCallback;

          const replyEventId = relation?.['m.in_reply_to']?.event_id;
          const threadRootId =
            relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
          const isThreadFallback = !!threadRootId && relation?.is_falling_back === true;
          const showReply = !!replyEventId && !isThreadFallback;

          const memberPowerTag = getMemberPowerTag(event.sender);
          const tagColor = memberPowerTag?.color
            ? accessibleTagColors?.get(memberPowerTag.color)
            : undefined;
          const tagIconSrc = memberPowerTag?.icon
            ? getPowerTagIconSrc(mx, useAuthentication, memberPowerTag.icon)
            : undefined;

          const usernameColor = legacyUsernameColor ? colorMXID(event.sender) : tagColor;
          return (
            <SequenceCard
              key={event.event_id}
              style={{ padding: config.space.S400 }}
              variant="SurfaceVariant"
              direction="Column"
            >
              <ModernLayout
                before={
                  <AvatarBase>
                    <Avatar size="300">
                      <UserAvatar
                        userId={event.sender}
                        src={
                          senderAvatarMxc
                            ? mxcUrlToHttp(
                                mx,
                                senderAvatarMxc,
                                useAuthentication,
                                48,
                                48,
                                'crop'
                              ) ?? undefined
                            : undefined
                        }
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
                      <Username style={{ color: usernameColor }}>
                        <Text as="span" truncate>
                          <UsernameBold>{displayName}</UsernameBold>
                        </Text>
                      </Username>
                      {tagIconSrc && <PowerIcon size="100" iconSrc={tagIconSrc} />}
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
                {showReply && (
                  <Reply
                    room={room}
                    replyEventId={replyEventId}
                    threadRootId={threadRootId}
                    onClick={handleOpenClick}
                    getMemberPowerTag={getMemberPowerTag}
                    accessibleTagColors={accessibleTagColors}
                    legacyUsernameColor={legacyUsernameColor}
                  />
                )}
                {renderMatrixEvent(event.type, false, event, displayName, getContent)}
                {item.storedMessage?.reaction_summaries &&
                  item.storedMessage.reaction_summaries.length > 0 && (
                    <SearchResultReactions
                      reactions={item.storedMessage.reaction_summaries}
                      useAuthentication={useAuthentication}
                    />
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
