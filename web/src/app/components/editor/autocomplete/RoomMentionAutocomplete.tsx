import React, {
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import { Editor, Element, Transforms } from 'slate';
import { HistoryEditor } from 'slate-history';
import { Avatar, Icon, Icons, MenuItem, Text } from 'folds';
import { useAtomValue } from 'jotai';

import { createMentionElement, moveCursor, replaceWithElement } from '../utils';
import { BlockType } from '../types';
import { rememberMentionServers } from '../mentionServers';
import { useRooms } from '../../../hooks/useRooms';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useAccount, useCommand } from '../../../../backend/hooks';
import { byActivity, roomAvatarMxc } from '../../../state/rooms';
import { AutocompleteQuery } from './autocompleteQuery';
import { AutocompleteMenu } from './AutocompleteMenu';
import { getMxIdServer, isRoomAlias } from '../../../utils/matrix';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../../hooks/useAsyncSearch';
import { onTabPress } from '../../../utils/keyboard';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { mDirectAtom } from '../../../state/mDirectList';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { RoomAvatar, RoomIcon } from '../../room-avatar';

type MentionAutoCompleteHandler = (roomAliasOrId: string, name: string) => void;

const roomAliasFromQueryText = (ownUserId: string, text: string) =>
  isRoomAlias(`#${text}`)
    ? `#${text}`
    : `#${text}${text.endsWith(':') ? '' : ':'}${getMxIdServer(ownUserId)}`;

function UnknownRoomMentionItem({
  query,
  handleAutocomplete,
}: {
  query: AutocompleteQuery<string>;
  handleAutocomplete: MentionAutoCompleteHandler;
}) {
  const ownUserId = useAccount();
  const roomAlias: string = roomAliasFromQueryText(ownUserId, query.text);

  const handleSelect = () => handleAutocomplete(roomAlias, roomAlias);

  return (
    <MenuItem
      as="button"
      radii="300"
      onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) => onTabPress(evt, handleSelect)}
      onClick={handleSelect}
      before={
        <Avatar size="200">
          <Icon src={Icons.Hash} size="100" />
        </Avatar>
      }
    >
      <Text style={{ flexGrow: 1 }} size="B400">
        {roomAlias}
      </Text>
    </MenuItem>
  );
}

type RoomMentionAutocompleteProps = {
  roomId: string;
  editor: Editor;
  query: AutocompleteQuery<string>;
  requestClose: () => void;
};

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: {
    contain: true,
  },
};

export function RoomMentionAutocomplete({
  roomId,
  editor,
  query,
  requestClose,
}: RoomMentionAutocompleteProps) {
  const ownUserId = useAccount();
  const command = useCommand();
  const rooms = useRooms();
  const mediaUrl = useMediaUrl();
  const mDirects = useAtomValue(mDirectAtom);

  const joinedRooms = useAtomValue(allRoomsAtom);
  const allRooms = useMemo(() => [...joinedRooms].sort(byActivity(rooms)), [joinedRooms, rooms]);

  const [result, search, resetSearch] = useAsyncSearch(
    allRooms,
    useCallback(
      (rId) => {
        const r = rooms.get(rId);
        if (!r) return 'Unknown Room';
        if (r.canonicalAlias) return [r.name, r.canonicalAlias];
        return r.name;
      },
      [rooms]
    ),
    SEARCH_OPTIONS
  );

  const autoCompleteRoomIds = result ? result.items.slice(0, 20) : allRooms.slice(0, 20);

  // The servers that can find each room offered by its ID, asked for while
  // the list is open, so that a room picked is linked with them at once.
  const viaOf = useRef(new Map<string, string[]>());
  const idOnly = autoCompleteRoomIds
    .filter((id) => rooms.get(id) && !rooms.get(id)?.canonicalAlias)
    .join(' ');
  useEffect(() => {
    idOnly
      .split(' ')
      .filter((id) => id && !viaOf.current.has(id))
      .forEach((id) => {
        command('room.via', { roomId: id })
          .then((via) => viaOf.current.set(id, via))
          .catch(() => undefined);
      });
  }, [idOnly, command]);

  useEffect(() => {
    if (query.text) search(query.text);
    else resetSearch();
  }, [query.text, search, resetSearch]);

  const handleAutocomplete: MentionAutoCompleteHandler = (roomAliasOrId, name) => {
    const known = viaOf.current.get(roomAliasOrId);
    const mentionEl = createMentionElement(
      roomAliasOrId,
      name.startsWith('#') ? name : `#${name}`,
      roomId === roomAliasOrId || rooms.get(roomId)?.canonicalAlias === roomAliasOrId,
      undefined,
      known && known.length > 0 ? known : undefined
    );
    replaceWithElement(editor, query.range, mentionEl);
    moveCursor(editor, true);
    requestClose();
    // A room known only by its ID is linked with the servers that can find
    // it. Picked before the backend named them, the mention is in the
    // composer at once and the servers join it as soon as they are known,
    // without a step of its own to undo.
    if (known || !rooms.get(roomAliasOrId)) return;
    command('room.via', { roomId: roomAliasOrId })
      .then((via) => {
        if (via.length === 0) return;
        rememberMentionServers(roomAliasOrId, via);
        HistoryEditor.withoutSaving(editor, () =>
          Transforms.setNodes(
            editor,
            { viaServers: via },
            {
              at: [],
              mode: 'all',
              match: (node) =>
                Element.isElement(node) &&
                node.type === BlockType.Mention &&
                node.id === roomAliasOrId &&
                !node.viaServers,
            }
          )
        );
      })
      .catch(() => undefined);
  };

  useKeyDown(window, (evt: KeyboardEvent) => {
    onTabPress(evt, () => {
      if (autoCompleteRoomIds.length === 0) {
        const alias = roomAliasFromQueryText(ownUserId, query.text);
        handleAutocomplete(alias, alias);
        return;
      }
      const rId = autoCompleteRoomIds[0];
      const r = rooms.get(rId);
      const name = r?.name ?? rId;
      handleAutocomplete(r?.canonicalAlias ?? rId, name);
    });
  });

  return (
    <AutocompleteMenu headerContent={<Text size="L400">Rooms</Text>} requestClose={requestClose}>
      {autoCompleteRoomIds.length === 0 ? (
        <UnknownRoomMentionItem query={query} handleAutocomplete={handleAutocomplete} />
      ) : (
        autoCompleteRoomIds.map((rId) => {
          const room = rooms.get(rId);
          if (!room) return null;
          const dm = mDirects.has(room.roomId);

          const handleSelect = () => handleAutocomplete(room.canonicalAlias ?? rId, room.name);

          return (
            <MenuItem
              key={rId}
              as="button"
              radii="300"
              onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
                onTabPress(evt, handleSelect)
              }
              onClick={handleSelect}
              after={
                <Text size="T200" priority="300" truncate>
                  {room.canonicalAlias ?? ''}
                </Text>
              }
              before={
                <Avatar size="200">
                  {dm ? (
                    <RoomAvatar
                      roomId={room.roomId}
                      src={mediaUrl(roomAvatarMxc(room, true), 32)}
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
                  ) : (
                    <RoomIcon size="100" joinRule={room.joinRule} roomType={room.roomType} />
                  )}
                </Avatar>
              }
            >
              <Text style={{ flexGrow: 1 }} size="B400" truncate>
                {room.name}
              </Text>
            </MenuItem>
          );
        })
      )}
    </AutocompleteMenu>
  );
}
