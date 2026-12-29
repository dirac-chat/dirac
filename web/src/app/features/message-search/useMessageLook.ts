import { useMemo } from 'react';
import { useAccount } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useMentionClickHandler } from '../../hooks/useMentionClickHandler';
import { useRooms } from '../../hooks/useRooms';
import {
  LINKIFY_OPTS,
  MessageRenderContext,
  factoryRenderLinkifyWithMention,
  getHtmlParser,
  makeHighlightRegex,
  makeMentionCustomProps,
  renderMention,
} from '../../plugins/react-custom-html-parser';
import { useLinkPreviews } from '../../state/hooks/encUrlPreview';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { roomIdForAlias } from '../../state/rooms';
import { isRoomAlias } from '../../utils/matrix';
import type { MessageLook } from './ResultMessage';
import type { SearchProfile } from './useMessageSearch';

/**
 * How the messages found in a room are drawn. The same object until something
 * of it changes: with another one every message is parsed again.
 */
export const useMessageLook = (
  room: RoomSummary,
  highlights: string[],
  profiles: ReadonlyMap<string, SearchProfile>
): MessageLook => {
  const { roomId } = room;
  const account = useAccount();
  const rooms = useRooms();
  const mediaUrl = useMediaUrl();
  const onMention = useMentionClickHandler(roomId);
  const mediaAutoLoad = useRoomMediaAutoLoad(roomId);
  const urlPreview = useLinkPreviews(room);

  const words = highlights.join('\n');
  const highlightRegex = useMemo(
    () => (words ? makeHighlightRegex(words.split('\n')) : undefined),
    [words]
  );
  const context = useMemo<MessageRenderContext>(
    () => ({
      userId: account,
      room: (idOrAlias) => {
        const id = isRoomAlias(idOrAlias) ? roomIdForAlias(rooms, idOrAlias) : idOrAlias;
        const found = id ? rooms.get(id) : undefined;
        return found && { roomId: found.roomId, name: found.name };
      },
      memberName: (userId) => profiles.get(userId)?.displayname,
      mediaUrl: (mxc) => mediaUrl(mxc),
    }),
    [account, rooms, profiles, mediaUrl]
  );
  const [linkifyOpts, htmlReactParserOptions] = useMemo(() => {
    const mentionProps = makeMentionCustomProps(onMention);
    const links = {
      ...LINKIFY_OPTS,
      render: factoryRenderLinkifyWithMention((href) =>
        renderMention(context, roomId, href, mentionProps)
      ),
    };
    return [
      links,
      getHtmlParser(context, roomId, {
        linkifyOpts: links,
        highlightRegex,
        handleMentionClick: onMention,
      }),
    ] as const;
  }, [context, roomId, highlightRegex, onMention]);

  return useMemo(
    () => ({ htmlReactParserOptions, linkifyOpts, highlightRegex, mediaAutoLoad, urlPreview }),
    [htmlReactParserOptions, linkifyOpts, highlightRegex, mediaAutoLoad, urlPreview]
  );
};
