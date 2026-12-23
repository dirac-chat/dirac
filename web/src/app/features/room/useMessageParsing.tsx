import React, { useMemo } from 'react';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { useAccount } from '../../../backend/hooks';
import type { Member } from '../../../backend/protocol.gen';
import { MentionMemberName } from '../../components/MentionMemberName';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useRooms } from '../../hooks/useRooms';
import {
  LINKIFY_OPTS,
  MessageRenderContext,
  factoryRenderLinkifyWithMention,
  getHtmlParser,
  makeMentionCustomProps,
  renderMention,
} from '../../plugins/react-custom-html-parser';
import { roomIdForAlias } from '../../state/rooms';
import { isRoomAlias } from '../../utils/matrix';

/** How the messages of a room are read, plain and formatted: the same for all of them. */
export const useMessageParsing = (
  roomId: string,
  memberOf: (userId: string) => Member | undefined
): { linkifyOpts: LinkifyOpts; htmlReactParserOptions: HTMLReactParserOptions } => {
  const account = useAccount();
  const rooms = useRooms();
  const media = useMediaClient();
  const handleMentionClick = useMentionClickHandler(roomId);

  return useMemo(() => {
    const context: MessageRenderContext = {
      userId: account,
      room: (roomIdOrAlias) => {
        const id = isRoomAlias(roomIdOrAlias)
          ? roomIdForAlias(rooms, roomIdOrAlias)
          : roomIdOrAlias;
        const room = id ? rooms.get(id) : undefined;
        return room && { roomId: room.roomId, name: room.name };
      },
      memberName: (userId) => memberOf(userId)?.displayName ?? undefined,
      liveMemberName: (userId, fallback) => (
        <MentionMemberName roomId={roomId} userId={userId} fallback={fallback} />
      ),
      mediaUrl: (mxc) => media.mxcUrlToHttp(mxc),
    };
    const mentionProps = makeMentionCustomProps(handleMentionClick);
    const linkifyOpts: LinkifyOpts = {
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(context, roomId, href, mentionProps)
      ),
    };
    return {
      linkifyOpts,
      htmlReactParserOptions: getHtmlParser(context, roomId, { linkifyOpts, handleMentionClick }),
    };
  }, [account, rooms, media, roomId, memberOf, handleMentionClick]);
};
