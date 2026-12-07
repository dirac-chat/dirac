import React, { useMemo } from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import {
  factoryRenderLinkifyWithMention,
  getHtmlParser,
  LINKIFY_OPTS,
  makeMentionCustomProps,
  MessageRenderContext,
  renderMention,
} from '../../plugins/react-custom-html-parser';
import { useAccount } from '../../../backend/hooks';
import { Member } from '../../../backend/protocol.gen';
import { useRooms } from '../../hooks/useRooms';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useSpoilerClickHandler } from '../../hooks/useSpoilerClickHandler';
import { roomIdForAlias } from '../../state/rooms';
import { isRoomAlias } from '../../utils/matrix';
import { MentionMemberName } from '../../components/MentionMemberName';

/**
 * How the messages of a room turn into what is shown: names and links inside
 * them, mentions as pills, spoilers. The timeline and the lists of a room's
 * messages (pinned, recent mentions) share it.
 */
export const useMessageParsing = (
  roomId: string,
  memberOf: (userId: string) => Member | undefined
): { linkifyOpts: LinkifyOpts; htmlReactParserOptions: HTMLReactParserOptions } => {
  const account = useAccount();
  const rooms = useRooms();
  const media = useMediaClient();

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
      memberName: (userId) => memberOf(userId)?.displayName ?? undefined,
      renderMemberName: (userId, fallback) => (
        <MentionMemberName roomId={roomId} userId={userId} fallback={fallback} />
      ),
      mediaUrl: (mxcUrl) => media.mxcUrlToHttp(mxcUrl),
    }),
    [account, rooms, memberOf, media, roomId]
  );
  const mentionClickHandler = useMentionClickHandler(roomId);
  const spoilerClickHandler = useSpoilerClickHandler();
  const linkifyOpts = useMemo<LinkifyOpts>(
    () => ({
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(renderContext, roomId, href, makeMentionCustomProps(mentionClickHandler))
      ),
    }),
    [renderContext, roomId, mentionClickHandler]
  );
  const htmlReactParserOptions = useMemo<HTMLReactParserOptions>(
    () =>
      getHtmlParser(renderContext, roomId, {
        linkifyOpts,
        handleSpoilerClick: spoilerClickHandler,
        handleMentionClick: mentionClickHandler,
      }),
    [renderContext, roomId, linkifyOpts, spoilerClickHandler, mentionClickHandler]
  );

  return { linkifyOpts, htmlReactParserOptions };
};
