/* eslint-disable react/destructuring-assignment */
import React, { MouseEventHandler, ReactNode, useMemo } from 'react';
import { MatrixEvent, Room } from 'matrix-js-sdk';
import { M_POLL_START } from 'matrix-js-sdk/lib/@types/polls';
import { M_TEXT } from 'matrix-js-sdk/lib/@types/extensible_events';
import { Avatar, Box, Chip, Icon, Icons, Text, color } from 'folds';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { HTMLReactParserOptions } from 'html-react-parser';
import {
  AvatarBase,
  DefaultPlaceholder,
  ImageContent,
  MessageNotDecryptedContent,
  MessageUnsupportedContent,
  ModernLayout,
  MSticker,
  RedactedContent,
  Reply,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import { UserAvatar } from '../../../components/user-avatar';
import { GetContentCallback, MessageEvent, StablePollStart } from '../../../../types/matrix/room';
import { useRoomEvent } from '../../../hooks/useRoomEvent';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import {
  getEditedEvent,
  getMemberAvatarMxc,
  getMemberDisplayName,
  isThreadFallbackRelation,
} from '../../../utils/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../../utils/matrix';
import { useMentionClickHandler } from '../../../hooks/useMentionClickHandler';
import { useSpoilerClickHandler } from '../../../hooks/useSpoilerClickHandler';
import {
  factoryRenderLinkifyWithMention,
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
  makeMentionCustomProps,
  renderMatrixMention,
} from '../../../plugins/react-custom-html-parser';
import { RenderMatrixEvent, useMatrixEventRenderer } from '../../../hooks/useMatrixEventRenderer';
import { RenderMessageContent } from '../../../components/RenderMessageContent';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useRoomMediaAutoLoad } from '../../../state/hooks/hiddenMedia';
import * as customHtmlCss from '../../../styles/CustomHtml.css';
import { EncryptedContent } from '../message';
import { Image } from '../../../components/media';
import { ImageViewer } from '../../../components/image-viewer';
import { usePowerLevelTags } from '../../../hooks/usePowerLevelTags';
import { useTheme } from '../../../hooks/useTheme';
import { PowerIcon } from '../../../components/power';
import colorMXID from '../../../../util/colorMXID';
import { useIsDirectRoom } from '../../../hooks/useRoom';
import { useRoomCreators } from '../../../hooks/useRoomCreators';
import { usePowerLevelsContext } from '../../../hooks/usePowerLevels';
import {
  GetMemberPowerTag,
  getPowerTagIconSrc,
  useAccessiblePowerTagColors,
  useGetMemberPowerTag,
} from '../../../hooks/useMemberPowerTag';
import { useRoomCreatorsTag } from '../../../hooks/useRoomCreatorsTag';

function getPollSummary(event: MatrixEvent): { question: string; answers: string[] } | null {
  const content = event.getContent<Record<string, unknown>>();
  const pollData = (content[M_POLL_START.name] ?? content[M_POLL_START.altName]) as
    | Record<string, unknown>
    | undefined;
  if (!pollData) return null;
  const q = pollData.question as Record<string, unknown> | undefined;
  const question =
    (q && ((q[M_TEXT.name] ?? q[M_TEXT.altName] ?? q.body) as string | undefined)) || '';
  const answers = Array.isArray(pollData.answers)
    ? (pollData.answers as Array<Record<string, unknown>>)
        .map((a) => ((a[M_TEXT.name] ?? a[M_TEXT.altName] ?? a.body) as string | undefined) ?? '')
        .filter((t) => t.length > 0)
    : [];
  return { question, answers };
}

function PollSummary({ event }: { event: MatrixEvent }) {
  const poll = getPollSummary(event);
  if (!poll) {
    return (
      <Text size="T400" priority="300">
        Poll
      </Text>
    );
  }
  return (
    <Box grow="Yes" direction="Column" gap="100">
      <Text size="T400">
        <b>{`📊 ${poll.question || 'Poll'}`}</b>
      </Text>
      {poll.answers.slice(0, 5).map((answer, i) => (
        // eslint-disable-next-line react/no-array-index-key
        <Text key={`${i}-${answer}`} size="T300" priority="300">
          {answer}
        </Text>
      ))}
    </Box>
  );
}

type UseRoomEventSummaryRendererResult = {
  renderMatrixEvent: RenderMatrixEvent<[MatrixEvent, string, GetContentCallback]>;
  getMemberPowerTag: GetMemberPowerTag;
  accessibleTagColors: Map<string, string>;
  legacyUsernameColor: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};

export function useRoomEventSummaryRenderer(room: Room): UseRoomEventSummaryRendererResult {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);
  const creatorsTag = useRoomCreatorsTag();
  const powerLevelTags = usePowerLevelTags(room, powerLevels);
  const getMemberPowerTag = useGetMemberPowerTag(room, creators, powerLevels);

  const theme = useTheme();
  const accessibleTagColors = useAccessiblePowerTagColors(theme.kind, creatorsTag, powerLevelTags);

  const mediaAutoLoad = useRoomMediaAutoLoad(room.roomId);
  const [urlPreview] = useSetting(settingsAtom, 'urlPreview');
  const direct = useIsDirectRoom();
  const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');

  const mentionClickHandler = useMentionClickHandler(room.roomId);
  const spoilerClickHandler = useSpoilerClickHandler();

  const linkifyOpts = useMemo<LinkifyOpts>(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMatrixMention(mx, room.roomId, href, makeMentionCustomProps(mentionClickHandler))
      ),
    }),
    [mx, room.roomId, mentionClickHandler]
  );
  const htmlReactParserOptions = useMemo<HTMLReactParserOptions>(
    () =>
      getReactCustomHtmlParser(mx, room.roomId, {
        linkifyOpts,
        useAuthentication,
        handleSpoilerClick: spoilerClickHandler,
        handleMentionClick: mentionClickHandler,
      }),
    [mx, room.roomId, linkifyOpts, mentionClickHandler, spoilerClickHandler, useAuthentication]
  );

  const renderMatrixEvent = useMatrixEventRenderer<[MatrixEvent, string, GetContentCallback]>(
    {
      [MessageEvent.RoomMessage]: (event, displayName, getContent) => {
        if (event.isRedacted()) {
          return <RedactedContent reason={event.getUnsigned().redacted_because?.content.reason} />;
        }

        return (
          <RenderMessageContent
            roomId={room.roomId}
            displayName={displayName}
            senderId={event.getSender()}
            msgType={event.getContent().msgtype ?? ''}
            ts={event.getTs()}
            decryptionFailureReason={event.decryptionFailureReason}
            getContent={getContent}
            edited={!!event.replacingEvent()}
            mediaAutoLoad={mediaAutoLoad}
            urlPreview={urlPreview}
            htmlReactParserOptions={htmlReactParserOptions}
            linkifyOpts={linkifyOpts}
            outlineAttachment
          />
        );
      },
      [MessageEvent.RoomMessageEncrypted]: (event, displayName) => {
        const eventId = event.getId();
        if (!eventId) {
          return (
            <Box grow="Yes" direction="Column">
              <Text size="T400" priority="300">
                <code className={customHtmlCss.Code}>{event.getType()}</code>
                {' event'}
              </Text>
            </Box>
          );
        }
        const evtTimeline = room.getTimelineForEvent(eventId);

        const mEvent = evtTimeline?.getEvents().find((e) => e.getId() === eventId);

        if (!mEvent || !evtTimeline) {
          return (
            <Box grow="Yes" direction="Column">
              <Text size="T400" priority="300">
                <code className={customHtmlCss.Code}>{event.getType()}</code>
                {' event'}
              </Text>
            </Box>
          );
        }

        return (
          <EncryptedContent mEvent={mEvent}>
            {() => {
              if (mEvent.isRedacted()) return <RedactedContent />;
              if (mEvent.getType() === MessageEvent.Sticker)
                return (
                  <MSticker
                    content={mEvent.getContent()}
                    renderImageContent={(props) => (
                      <ImageContent
                        {...props}
                        autoPlay={mediaAutoLoad}
                        senderId={mEvent.getSender()}
                        renderImage={(p) => <Image {...p} />}
                        renderViewer={(p) => <ImageViewer {...p} />}
                      />
                    )}
                  />
                );
              if (mEvent.getType() === MessageEvent.RoomMessage) {
                const editedEvent = getEditedEvent(eventId, mEvent, evtTimeline.getTimelineSet());
                const getContent = (() =>
                  editedEvent?.getContent()['m.new_content'] ??
                  mEvent.getContent()) as GetContentCallback;

                return (
                  <RenderMessageContent
            roomId={room.roomId}
                    displayName={displayName}
                    senderId={mEvent.getSender()}
                    msgType={mEvent.getContent().msgtype ?? ''}
                    ts={mEvent.getTs()}
                    edited={!!editedEvent || !!mEvent.replacingEvent()}
                    decryptionFailureReason={mEvent.decryptionFailureReason}
                    getContent={getContent}
                    mediaAutoLoad={mediaAutoLoad}
                    urlPreview={urlPreview}
                    htmlReactParserOptions={htmlReactParserOptions}
                    linkifyOpts={linkifyOpts}
                  />
                );
              }
              if (
                mEvent.getType() === MessageEvent.PollStart ||
                mEvent.getType() === StablePollStart
              )
                return <PollSummary event={mEvent} />;
              if (mEvent.getType() === MessageEvent.RoomMessageEncrypted)
                return (
                  <Text>
                    <MessageNotDecryptedContent reason={mEvent.decryptionFailureReason} />
                  </Text>
                );
              return (
                <Text>
                  <MessageUnsupportedContent />
                </Text>
              );
            }}
          </EncryptedContent>
        );
      },
      [MessageEvent.Sticker]: (event, displayName, getContent) => {
        if (event.isRedacted()) {
          return <RedactedContent reason={event.getUnsigned().redacted_because?.content.reason} />;
        }
        return (
          <MSticker
            content={getContent()}
            renderImageContent={(props) => (
              <ImageContent
                {...props}
                autoPlay={mediaAutoLoad}
                senderId={event.getSender()}
                renderImage={(p) => <Image {...p} />}
                renderViewer={(p) => <ImageViewer {...p} />}
              />
            )}
          />
        );
      },
      [MessageEvent.PollStart]: (event) =>
        event.isRedacted() ? (
          <RedactedContent reason={event.getUnsigned().redacted_because?.content.reason} />
        ) : (
          <PollSummary event={event} />
        ),
      [StablePollStart]: (event) =>
        event.isRedacted() ? (
          <RedactedContent reason={event.getUnsigned().redacted_because?.content.reason} />
        ) : (
          <PollSummary event={event} />
        ),
    },
    undefined,
    (event) => {
      if (event.isRedacted()) {
        return <RedactedContent reason={event.getUnsigned().redacted_because?.content.reason} />;
      }
      return (
        <Box grow="Yes" direction="Column">
          <Text size="T400" priority="300">
            <code className={customHtmlCss.Code}>{event.getType()}</code>
            {' event'}
          </Text>
        </Box>
      );
    }
  );

  return {
    renderMatrixEvent,
    getMemberPowerTag,
    accessibleTagColors,
    legacyUsernameColor: legacyUsernameColor || direct,
    hour24Clock,
    dateFormatString,
  };
}

type RoomEventSummaryCardProps = {
  room: Room;
  eventId: string;
  renderContent: RenderMatrixEvent<[MatrixEvent, string, GetContentCallback]>;
  onOpen: (roomId: string, eventId: string, threadRootId?: string) => void;
  action?: ReactNode;
  getMemberPowerTag: GetMemberPowerTag;
  accessibleTagColors: Map<string, string>;
  legacyUsernameColor: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};

export function RoomEventSummaryCard({
  room,
  eventId,
  renderContent,
  onOpen,
  action,
  getMemberPowerTag,
  accessibleTagColors,
  legacyUsernameColor,
  hour24Clock,
  dateFormatString,
}: RoomEventSummaryCardProps) {
  const summaryEvent = useRoomEvent(room, eventId);
  const useAuthentication = useMediaAuthentication();
  const mx = useMatrixClient();

  const handleOpenClick: MouseEventHandler = (evt) => {
    evt.stopPropagation();
    const summaryEventId = summaryEvent?.getId();
    const threadRootId =
      summaryEvent?.threadRootId ??
      (room.getThread(eventId) ? eventId : undefined) ??
      (summaryEventId && room.getThread(summaryEventId) ? summaryEventId : undefined);
    onOpen(room.roomId, eventId, threadRootId);
  };

  if (summaryEvent === undefined) return <DefaultPlaceholder variant="Secondary" />;
  if (summaryEvent === null)
    return (
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center">
        <Box>
          <Text style={{ color: color.Critical.Main }}>Failed to load message!</Text>
        </Box>
        <Box shrink="No" gap="200" alignItems="Center">
          <Chip onClick={handleOpenClick} variant="Secondary" radii="Pill">
            <Text size="T200">Open</Text>
          </Chip>
          {action}
        </Box>
      </Box>
    );

  const sender = summaryEvent.getSender();
  if (!sender) {
    return (
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center">
        <Box>
          <Text style={{ color: color.Critical.Main }}>Failed to load message sender!</Text>
        </Box>
        <Box shrink="No" gap="200" alignItems="Center">
          <Chip onClick={handleOpenClick} variant="Secondary" radii="Pill">
            <Text size="T200">Open</Text>
          </Chip>
          {action}
        </Box>
      </Box>
    );
  }
  const displayName = getMemberDisplayName(room, sender) ?? getMxIdLocalPart(sender) ?? sender;
  const senderAvatarMxc = getMemberAvatarMxc(room, sender);
  const getContent = (() => summaryEvent.getContent()) as GetContentCallback;

  const memberPowerTag = getMemberPowerTag(sender);
  const tagColor = memberPowerTag?.color
    ? accessibleTagColors?.get(memberPowerTag.color)
    : undefined;
  const tagIconSrc = memberPowerTag?.icon
    ? getPowerTagIconSrc(mx, useAuthentication, memberPowerTag.icon)
    : undefined;

  const usernameColor = legacyUsernameColor ? colorMXID(sender) : tagColor;

  return (
    <ModernLayout
      before={
        <AvatarBase>
          <Avatar size="300">
            <UserAvatar
              userId={sender}
              src={
                senderAvatarMxc
                  ? mxcUrlToHttp(mx, senderAvatarMxc, useAuthentication, 48, 48, 'crop') ??
                    undefined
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
            ts={summaryEvent.getTs()}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </Box>
        <Box shrink="No" gap="200" alignItems="Center">
          <Chip onClick={handleOpenClick} variant="Secondary" radii="Pill">
            <Text size="T200">Open</Text>
          </Chip>
          {action}
        </Box>
      </Box>
      {summaryEvent.replyEventId && !isThreadFallbackRelation(summaryEvent) && (
        <Reply
          room={room}
          replyEventId={summaryEvent.replyEventId}
          threadRootId={summaryEvent.threadRootId}
          onClick={handleOpenClick}
          getMemberPowerTag={getMemberPowerTag}
          accessibleTagColors={accessibleTagColors}
          legacyUsernameColor={legacyUsernameColor}
        />
      )}
      {renderContent(summaryEvent.getType(), false, summaryEvent, displayName, getContent)}
    </ModernLayout>
  );
}
