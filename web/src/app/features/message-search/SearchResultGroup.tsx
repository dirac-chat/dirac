import React, { MouseEventHandler, ReactNode, memo, useCallback, useMemo, useState } from 'react';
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
  toRem,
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
import { isRoomAlias } from '../../utils/matrix';
import {
  AvatarBase,
  EmbeddedReply,
  ImageContent,
  MSticker,
  ModernLayout,
  RedactedContent,
  Time,
  Username,
  UsernameBold,
} from '../../components/message';
import { RenderMessageContent } from '../../components/RenderMessageContent';
import { Image } from '../../components/media';
import { ImageViewer } from '../../components/image-viewer';
import * as customHtmlCss from '../../styles/CustomHtml.css';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { ResultItem, SearchProfile } from './useMessageSearch';
import { SequenceCard } from '../../components/sequence-card';
import { UserAvatar } from '../../components/user-avatar';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useMediaClient, useMediaUrl } from '../../hooks/useMediaClient';
import { useRooms } from '../../hooks/useRooms';
import { roomAvatarMxc, roomIdForAlias, chatPerson } from '../../state/rooms';
import { SenderLook, useSenderLook } from '../../hooks/usePowerTags';
import {
  nameWithId,
  senderNameOf,
  senderNameShared,
  useMembersKnown,
  useMembersOf,
} from '../../hooks/useMembers';
import { useNamesShared } from '../../hooks/useNamesShared';
import { IdBeside } from '../../components/user-id';
import { useMemberNameColor } from '../../hooks/useNameColor';
import type { NameLook } from '../../utils/nameColorRule';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { PowerIcon } from '../../components/power';
import { copyToClipboard } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import type { ReactionCount, SearchHit } from '../../../backend/protocol.gen';
import { SearchEvent, debugCopy, heldHit, useSearchIndexStateRef } from './searchIndex';
import { useSetting } from '../../state/preferences';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { PopOut } from '../../components/popout';
import { IImageContent } from '../../../types/matrix/common';
import { BackendError } from '../../../backend/client';
import { useKeptRead } from '../../hooks/useKeptRead';
import { useAccount, useCommand } from '../../../backend/hooks';
import { Embedded, RoomSummary, SearchFilter } from '../../../backend/protocol.gen';
import { useLinkPreviews } from '../../state/hooks/encUrlPreview';
import { readPollStart } from '../../utils/pollContent';
import { plainBodyOf } from '../../utils/room';
import { MediaShownForProvider } from '../../hooks/useMediaShownFor';
import { usePictureHeld } from '../../state/hooks/picturesHeld';

const POLL_START_TYPES = ['m.poll.start', 'org.matrix.msc3381.poll.start'];

type SearchResultGroupProps = {
  room: RoomSummary;
  direct: boolean;
  highlights: string[];
  searchTerm?: string;
  debugFilter?: SearchFilter;
  items: ResultItem[];
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
  headerAction?: ReactNode;
  /** The room named in a small line, as in a list that mixes rooms row by row. */
  compactHeader?: boolean;
  /**
   * Rows for a column beside the room: a little less padding, and the way
   * to open a result an arrow, so that the sender's name keeps its room.
   */
  narrow?: boolean;
  showReplyContext?: boolean;
  /** Every sender in a color of their own, from their user ID, as in direct chats. */
  legacyUsernameColor?: boolean;
  /** What the way to a message is called, by its sender's name. */
  openLabel?: (sender: string) => string;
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

/** A reaction's emoji, with its name beside a custom one. */
function ReactionEmoji({ reaction }: { reaction: ReactionCount }) {
  const media = useMediaClient();
  const held = usePictureHeld(reaction.key);
  if (!reaction.key.startsWith('mxc://')) return <Text size="T200">{reaction.key}</Text>;
  return (
    <>
      {!held && (
        <img
          src={media.mxcUrlToHttp(reaction.key) ?? undefined}
          alt={reaction.shortcode ?? reaction.key}
          style={{ width: 16, height: 16, objectFit: 'contain' }}
        />
      )}
      <Text size="T200">{`:${reaction.shortcode ?? 'custom'}:`}</Text>
    </>
  );
}

function SearchResultReactions({ reactions }: { reactions: ReactionCount[] }) {
  return (
    <Box gap="100" wrap="Wrap" style={{ marginTop: config.space.S100 }}>
      {reactions.map((reaction) => (
        <Chip key={reaction.key} variant="Surface" radii="Pill">
          <Box alignItems="Center" gap="100">
            <ReactionEmoji reaction={reaction} />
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

  const name = plainBodyOf({ ...content });
  if (type === 'm.sticker') return { label: 'Sticker', name };
  const label =
    typeof content.msgtype === 'string' ? ATTACHMENT_LABELS[content.msgtype] : undefined;
  return label ? { label, name } : null;
}

function getPollPreview(event: SearchEvent): { question: string; answers: string[] } | null {
  const poll = readPollStart(event.content);
  if (!poll?.question) return null;
  return { question: poll.question, answers: poll.answers.map(({ text }) => text) };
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

/**
 * A result's sender, in the color the room's timeline gives their name: of
 * their current picture as the room's members have it, else the picture
 * the result came with.
 */
function ResultSender({
  roomId,
  userId,
  displayName,
  look,
  avatarUrl,
  ts,
}: {
  roomId: string;
  userId: string;
  displayName: string;
  look: SenderLook;
  avatarUrl?: string;
  ts: number;
}) {
  const nameColor = useMemberNameColor(roomId, userId, look, { avatarUrl }, ts);
  return (
    <Box alignItems="Center" gap="200">
      <Username style={{ color: nameColor }}>
        <Text as="span" truncate>
          <UsernameBold>{displayName}</UsernameBold>
        </Text>
      </Username>
      {look.tagIcon && <PowerIcon size="100" iconSrc={look.tagIcon} name={look.tagName} />}
    </Box>
  );
}

function ResultReply({
  roomId,
  eventId,
  threadRootId,
  onOpen,
  senderLook,
}: {
  roomId: string;
  eventId: string;
  threadRootId?: string;
  onOpen: SearchResultGroupProps['onOpen'];
  senderLook: (userId: string) => NameLook;
}) {
  const account = useAccount();
  const command = useCommand();
  // Read again when the users the account ignores change: nothing of theirs
  // is quoted, all of it again once they are no longer ignored.
  const ignoredUsers = useIgnoredUsers();
  const ignoredKey = ignoredUsers.join('\n');
  // Read anew each time the result is shown, as the homeserver has it now,
  // as v1.9.3 fetched the quoted message; the last answer stays shown while
  // it is read again, so a group shown again, or a row scrolled back into
  // sight, never turns its quote to loading. A deletion comes back as the
  // deleted message and replaces it in place.
  const { data: parent, error } = useKeptRead({
    view: ['result-reply', account, roomId, eventId],
    revision: ignoredKey,
    read: () => command('event.item', { roomId, eventId, fresh: true }),
  });
  // A failed read again keeps what is shown, unless the message is gone for
  // the account, as the backend or the homeserver says, or its sender is
  // ignored since: that needs no answer.
  const gone =
    (error instanceof BackendError &&
      (error.code === 'not_found' || error.matrix?.status === 404)) ||
    (!!parent && ignoredUsers.includes(parent.sender));

  let quoted: Embedded;
  if (parent && !gone) quoted = { t: 'ready', event: { ...parent, local: false, failed: false } };
  else if (gone || error) quoted = { t: 'unavailable' };
  else quoted = { t: 'loading' };
  return (
    <EmbeddedReply
      roomId={roomId}
      reply={{ eventId, event: quoted }}
      threadRootId={threadRootId}
      senderLook={senderLook}
      onClick={(event) => {
        const target = event.currentTarget.getAttribute('data-event-id');
        if (target) onOpen(roomId, target);
      }}
    />
  );
}

function SearchResultGroupView({
  room,
  direct,
  highlights,
  searchTerm,
  debugFilter,
  items,
  onOpen,
  headerAction,
  compactHeader,
  narrow,
  showReplyContext,
  legacyUsernameColor,
  openLabel,
  hour24Clock,
  dateFormatString,
}: SearchResultGroupProps) {
  const account = useAccount();
  const command = useCommand();
  const indexStateRef = useSearchIndexStateRef();
  const rooms = useRooms();
  const media = useMediaClient();
  const mediaUrl = useMediaUrl();
  const mediaAutoLoad = useRoomMediaAutoLoad(room.roomId);
  // As the room's own timeline would: the encrypted rooms' answer for
  // messages that were encrypted.
  const urlPreview = useLinkPreviews(room);
  const [developerTools] = useSetting('developerTools');
  const [debugMenuAnchor, setDebugMenuAnchor] = useState<RectCords>();
  const [debugSelection, setDebugSelection] = useState<DebugSelection>();
  const highlightRegex = useMemo(() => makeHighlightRegex(highlights), [highlights]);
  const senderLook = useSenderLook(room.roomId, useRoomDetails(room.roomId), !!legacyUsernameColor);

  // The senders and mentioned users as the results came named: by the
  // homeserver, else as this device has them stored (`withStoredProfiles`).
  // Whoever neither knows falls back to the user ID.
  const profiles = useMemo(() => {
    const known = new Map<string, SearchProfile>();
    items.forEach((item) => {
      Object.entries(item.context.profile_info).forEach(([userId, profile]) => {
        const previous = known.get(userId);
        known.set(userId, {
          displayname: profile.displayname || previous?.displayname,
          avatar_url: profile.avatar_url || previous?.avatar_url,
        });
      });
    });
    return known;
  }, [items]);

  // The senders by the names the room knows them by, as its timeline does.
  // Whom the member list lacks is compared with those it has, and they with them.
  const senders = useMemo(() => [...new Set(items.map(({ event }) => event.sender))], [items]);
  const memberOf = useMembersOf(room.roomId, senders);
  const membersKnown = useMembersKnown(room.roomId);
  const strangers = membersKnown && senders.some((userId) => !memberOf(userId));
  const shared = useNamesShared(
    strangers
      ? senders.flatMap((userId) => {
          const member = memberOf(userId);
          if (member && member.membership !== 'joined') return [];
          const { displayName } = member ?? { displayName: profiles.get(userId)?.displayname };
          return [{ userId, displayName }];
        })
      : [],
    room.roomId
  );

  const mentionClickHandler = useMentionClickHandler(room.roomId);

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
        handleMentionClick: mentionClickHandler,
      }),
    [renderContext, room.roomId, linkifyOpts, highlightRegex, mentionClickHandler]
  );

  const renderBody = (event: SearchEvent, displayName: string, nameShared: boolean): ReactNode => {
    const redaction = event.unsigned?.redacted_because;
    if (redaction) return <RedactedContent reason={redaction.content?.reason} />;

    if (event.type === 'm.room.message' || event.type === 'm.sticker') {
      const placeholder = getAttachmentPlaceholder(event);
      if (placeholder) return <AttachmentPlaceholder {...placeholder} />;
    }

    if (event.type === 'm.room.message') {
      const content = event.content['m.new_content'] ?? event.content;
      const getContent = <T,>() => content as T;
      // Marked as in the timeline: what names the account, and its keywords.
      return (
        <RenderMessageContent
          roomId={room.roomId}
          displayName={displayName}
          nameShared={nameShared}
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
    const edit = evt.currentTarget.hasAttribute('data-edit');
    if (!eventId) return;
    if (threadRootId || !edit) {
      onOpen(room.roomId, eventId, threadRootId);
      return;
    }
    // An edit does not say which thread its message is in; the message
    // does, as v1.9.3 looked it up.
    command('event.raw', { roomId: room.roomId, eventId })
      .then((original) => {
        const relation = (original as { content?: { 'm.relates_to'?: Record<string, unknown> } })
          ?.content?.['m.relates_to'];
        const root =
          relation?.rel_type === 'm.thread' && typeof relation.event_id === 'string'
            ? relation.event_id
            : undefined;
        onOpen(room.roomId, eventId, root);
      })
      .catch(() => onOpen(room.roomId, eventId));
  };

  const closeDebugMenu = useCallback(() => {
    setDebugMenuAnchor(undefined);
    setDebugSelection(undefined);
  }, []);

  const handleCopyDebugData = useCallback(async () => {
    if (!debugSelection) return;

    const { event, roomId } = debugSelection;
    let indexed: SearchHit | null | undefined;
    try {
      indexed = heldHit(
        await command('search.message', {
          roomId,
          eventId: event.event_id,
          debugFilter: debugSelection.item.indexed ? debugFilter : undefined,
        }),
        indexStateRef.current
      );
    } catch {
      // Preserve the rest of the debug payload if the index cannot answer.
    }
    copyToClipboard(debugCopy(debugSelection, indexed, highlights, searchTerm, debugFilter));
    closeDebugMenu();
  }, [command, closeDebugMenu, debugFilter, debugSelection, highlights, indexStateRef, searchTerm]);

  return (
    <Box direction="Column" gap="200" data-testid="search-result-group" data-room-id={room.roomId}>
      <Header size="300" style={compactHeader ? { minHeight: 0 } : undefined}>
        <Box gap="200" grow="Yes" alignItems="Center">
          <Avatar
            size="200"
            radii="300"
            style={compactHeader ? { width: toRem(18), height: toRem(18) } : undefined}
          >
            <RoomAvatar
              roomId={room.roomId}
              src={mediaUrl(roomAvatarMxc(room, direct), 96)}
              person={chatPerson(room, direct)}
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
          <Text
            size={compactHeader ? 'L400' : 'H4'}
            priority={compactHeader ? '300' : undefined}
            truncate
          >
            {room.name}
          </Text>
        </Box>
        {headerAction && <Box shrink="No">{headerAction}</Box>}
      </Header>
      <Box direction="Column" gap="100">
        {items.map((item) => {
          const { event } = item;

          const profile = profiles.get(event.sender);
          const member = memberOf(event.sender);
          const displayName = senderNameOf(
            member,
            { userId: event.sender, displayName: profile?.displayname },
            event.sender
          );
          const nameShared = senderNameShared(member) || shared.has(event.sender);

          const relation = event.content['m.relates_to'];
          const mainEventId =
            (relation?.rel_type === 'm.replace' ? relation.event_id : event.event_id) ?? '';
          // The thread a result opens in: the one it is a reply in, else the
          // one it starts (as v1.9.3 did). An edit's message is looked up
          // when the result is opened.
          const startsThread = !!(event.unsigned?.['m.relations'] as Record<string, unknown>)?.[
            'm.thread'
          ];
          const openThreadRootId: string | undefined =
            relation?.rel_type === 'm.thread'
              ? relation.event_id
              : (startsThread && event.event_id) || undefined;
          const replyId = relation?.['m.in_reply_to']?.event_id;
          const threadRootId = relation?.rel_type === 'm.thread' ? openThreadRootId : undefined;
          const showReply =
            showReplyContext &&
            typeof replyId === 'string' &&
            replyId.length > 0 &&
            !(threadRootId && relation.is_falling_back === true);

          const look = senderLook(event.sender);
          return (
            <SequenceCard
              key={event.event_id}
              style={{ padding: narrow ? config.space.S300 : config.space.S400 }}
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
                  <Box
                    gap="200"
                    alignItems="Baseline"
                    wrap={nameShared ? 'Wrap' : undefined}
                    style={nameShared ? { minWidth: 0, rowGap: 0 } : undefined}
                  >
                    <ResultSender
                      roomId={room.roomId}
                      userId={event.sender}
                      displayName={displayName}
                      look={look}
                      avatarUrl={profile?.avatar_url}
                      ts={event.origin_server_ts}
                    />
                    {nameShared && <IdBeside userId={event.sender} />}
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
                      data-edit={relation?.rel_type === 'm.replace' ? '' : undefined}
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
                      aria-label={
                        openLabel?.(nameWithId(displayName, event.sender, nameShared)) ??
                        (narrow ? 'Open' : undefined)
                      }
                      title={narrow ? 'Open' : undefined}
                    >
                      {narrow ? (
                        <Icon size="50" src={Icons.ArrowRight} />
                      ) : (
                        <Text size="T200">Open</Text>
                      )}
                    </Chip>
                  </Box>
                </Box>
                {showReply && (
                  <ResultReply
                    roomId={room.roomId}
                    eventId={replyId}
                    threadRootId={threadRootId}
                    onOpen={onOpen}
                    senderLook={senderLook}
                  />
                )}
                <MediaShownForProvider roomId={room.roomId} eventId={event.event_id}>
                  {renderBody(event, displayName, nameShared)}
                </MediaShownForProvider>
                {item.indexed && item.indexed.reactions.length > 0 && (
                  <SearchResultReactions reactions={item.indexed.reactions} />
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

// Drawn again only when its own props change: a list of many groups is
// not drawn anew as a search runs beside it.
export const SearchResultGroup = memo(SearchResultGroupView);
