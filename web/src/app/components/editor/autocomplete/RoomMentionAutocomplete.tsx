import React, { useCallback, useMemo } from 'react';
import { Avatar, Icon, Icons } from 'folds';
import { useAtomValue } from 'jotai';
import { useAccount } from '../../../../backend/hooks';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { SearchItemStrGetter, UseAsyncSearchOptions } from '../../../hooks/useAsyncSearch';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useRooms } from '../../../hooks/useRooms';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { byActivity, roomAvatarMxc, chatPerson } from '../../../state/rooms';
import { getMxIdServer } from '../../../utils/matrix';
import { RoomAvatar, RoomIcon } from '../../room-avatar';
import { createMentionElement } from '../utils';
import {
  MOST_OFFERED,
  Suggestion,
  SuggestionList,
  SuggestionsProps,
  idFromText,
  useSuggested,
  useTake,
} from './suggestions';
import { useRoomServers } from './useRoomServers';

const SEARCH: UseAsyncSearchOptions = { matchOptions: { contain: true } };

const nameOf = (room: RoomSummary | undefined): string => room?.name ?? 'Unknown Room';

type RoomPictureProps = { roomId: string; room?: RoomSummary; isDirect: boolean };
function RoomPicture({ roomId, room, isDirect }: RoomPictureProps) {
  const mediaUrl = useMediaUrl();
  const kind = { joinRule: room?.joinRule, roomType: room?.roomType };
  return (
    <Avatar size="200">
      {isDirect ? (
        <RoomAvatar
          roomId={roomId}
          src={room && mediaUrl(roomAvatarMxc(room, true), 32)}
          person={chatPerson(room, true)}
          alt={nameOf(room)}
          renderFallback={() => <RoomIcon size="50" filled {...kind} />}
        />
      ) : (
        <RoomIcon size="100" {...kind} />
      )}
    </Avatar>
  );
}

/** The rooms that `#` and what follows it may mean. */
export function RoomMentionAutocomplete(props: SuggestionsProps) {
  const {
    roomId: openRoomId,
    editor,
    query: { text },
    requestClose,
  } = props;
  const account = useAccount();
  const rooms = useRooms();
  const joined = useAtomValue(allRoomsAtom);
  const directs = useAtomValue(mDirectAtom);
  const take = useTake(props);

  const latestFirst = useMemo(() => [...joined].sort(byActivity(rooms)), [joined, rooms]);
  const textsOf: SearchItemStrGetter<string> = useCallback(
    (roomId) => {
      const room = rooms.get(roomId);
      return room?.canonicalAlias ? [nameOf(room), room.canonicalAlias] : nameOf(room);
    },
    [rooms]
  );
  const { found, findNow } = useSuggested(latestFirst, textsOf, text, SEARCH);
  const offered = (found ?? latestFirst).slice(0, MOST_OFFERED);
  const serversOf = useRoomServers(
    editor,
    offered.filter((roomId) => !rooms.get(roomId)?.canonicalAlias)
  );

  const mention = (id: string, name: string, highlight: boolean, viaServers?: string[]) =>
    take(
      createMentionElement(
        id,
        // An address or an ID has its own sign.
        name === id || name.startsWith('#') ? name : `#${name}`,
        highlight,
        undefined,
        viaServers
      )
    );
  const takeRoom = (roomId: string) => {
    const room = rooms.get(roomId);
    const id = room?.canonicalAlias || roomId;
    const servers = room?.canonicalAlias ? undefined : serversOf(roomId);
    // Others may know the name of a room that is not known here yet.
    mention(id, room?.name || id, roomId === openRoomId, servers);
  };
  const unknownAlias = idFromText('#', text, getMxIdServer(account) ?? '');
  const takeUnknown = () => mention(unknownAlias, unknownAlias, false);

  const takeFirst = () => {
    const [first] = findNow() ?? latestFirst;
    if (first) takeRoom(first);
    else takeUnknown();
  };

  return (
    <SuggestionList heading="Rooms" requestClose={requestClose} onTab={takeFirst}>
      {offered.map((roomId) => {
        const room = rooms.get(roomId);
        return (
          <Suggestion
            key={roomId}
            onTake={() => takeRoom(roomId)}
            before={<RoomPicture roomId={roomId} room={room} isDirect={directs.has(roomId)} />}
            detail={room?.canonicalAlias ?? ''}
          >
            {nameOf(room)}
          </Suggestion>
        );
      })}
      {offered.length === 0 && (
        <Suggestion
          onTake={takeUnknown}
          before={
            <Avatar size="200">
              <Icon size="100" src={Icons.Hash} />
            </Avatar>
          }
        >
          {unknownAlias}
        </Suggestion>
      )}
    </SuggestionList>
  );
}
