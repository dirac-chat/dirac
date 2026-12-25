import {
  Avatar,
  Box,
  Button,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  Scroll,
  Spinner,
  Text,
} from 'folds';
import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtomValue } from 'jotai';
import { isKeyHotkey } from 'is-hotkey';
import { useVirtualizer } from '@tanstack/react-virtual';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { mDirectAtom } from '../../state/mDirectList';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { VirtualTile } from '../../components/virtualizer';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { nameInitials } from '../../utils/common';
import {
  SearchItemStrGetter,
  useAsyncSearch,
  UseAsyncSearchOptions,
} from '../../hooks/useAsyncSearch';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import { useAccount, useCommand } from '../../../backend/hooks';
import { getMxIdServer } from '../../utils/matrix';
import { useLastingFailure } from '../../hooks/useLastingFailure';
import { useSpaceChildState } from '../space-rooms/spaceChildren';
import { addChildren } from './addChildren';
import { RoomSummary } from '../../../backend/protocol.gen';
import { useRooms } from '../../hooks/useRooms';
import { byName, isChatRoom, isSpaceRoom, roomAvatarMxc } from '../../state/rooms';
import { nameInWords } from '../../utils/nameInWords';
import { belongsToComposing } from '../../utils/keyboard';

const SEARCH_OPTS: UseAsyncSearchOptions = {
  limit: 500,
  matchOptions: {
    contain: true,
  },
  normalizeOptions: {
    ignoreWhitespace: false,
  },
};

type AddExistingModalProps = {
  parentId: string;
  space?: boolean;
  requestClose: () => void;
};
export function AddExistingModal({ parentId, space, requestClose }: AddExistingModalProps) {
  const command = useCommand();
  const { io } = useSpaceChildState();
  const ownUserId = useAccount();
  const alive = useAlive();
  const reportFailure = useLastingFailure();

  const mDirects = useAtomValue(mDirectAtom);
  const rooms = useRooms();
  const allRooms = useAtomValue(allRoomsAtom);
  const roomIdToParents = useAtomValue(roomToParentsAtom);
  const scrollRef = useRef<HTMLDivElement>(null);

  const [selected, setSelected] = useState<string[]>([]);

  const getRoom = useCallback(
    (rId: string): RoomSummary | undefined => (allRooms.includes(rId) ? rooms.get(rId) : undefined),
    [rooms, allRooms]
  );

  const allItems: string[] = useMemo(() => {
    // Spaces, or the rooms and direct chats.
    const rIds = allRooms.filter((rId) =>
      space ? isSpaceRoom(rooms.get(rId)) : isChatRoom(rooms.get(rId))
    );

    return rIds
      .filter((rId) => rId !== parentId && !roomIdToParents.get(rId)?.has(parentId))
      .sort(byName(rooms));
  }, [allRooms, rooms, space, parentId, roomIdToParents]);

  const getRoomNameStr: SearchItemStrGetter<string> = useCallback(
    (rId) => getRoom(rId)?.name ?? rId,
    [getRoom]
  );

  const [searchResult, searchRoom, resetSearch] = useAsyncSearch(
    allItems,
    getRoomNameStr,
    SEARCH_OPTS
  );
  const queryHighlighRegex = searchResult?.query
    ? makeHighlightRegex(searchResult.query.split(' '))
    : undefined;

  const items = searchResult ? searchResult.items : allItems;

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    getItemKey: (index) => items[index],
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    if (!value) {
      resetSearch();
      return;
    }
    searchRoom(value);
  };

  const spaceName = rooms.get(parentId)?.name;
  const [applyState, applyChanges] = useAsyncCallback<undefined, Error, [RoomSummary[]]>(
    useCallback(
      async (selectedRooms) => {
        const add = (those: RoomSummary[]) =>
          addChildren(
            {
              readChild: (roomId) => io.read(parentId, roomId),
              via: (roomId) => command('room.via', { roomId }),
              writeChild: (roomId, content) => io.write(parentId, roomId, content),
            },
            those,
            getMxIdServer(ownUserId)
          );
        const failures = await add(selectedRooms);
        if (failures.length === 0) return;
        const namesOf = (failed: typeof failures) =>
          failed.map(({ room }) => nameInWords(room.name)).join(', ');
        if (!alive()) {
          // The box is closed: it is told outside of it.
          const key = JSON.stringify(['add', parentId, ...selectedRooms.map((one) => one.roomId)]);
          const tell = (failed: typeof failures) =>
            reportFailure(key, {
              message: `Not added to ${spaceName ? nameInWords(spaceName) : 'the space'}: ${namesOf(
                failed
              )}.`,
              retry: async () => {
                reportFailure(key);
                const again = await add(failed.map(({ room }) => room));
                if (again.length > 0) tell(again);
              },
            });
          tell(failures);
          return;
        }
        // What was added is done; what failed stays selected to try again.
        setSelected(failures.map(({ room }) => room.roomId));
        throw new Error(
          `${failures.length} of ${selectedRooms.length} could not be added: ${namesOf(failures)}.`
        );
      },
      [command, parentId, io, ownUserId, alive, reportFailure, spaceName]
    )
  );
  const applyingChanges = applyState.status === AsyncStatus.Loading;

  const handleRoomClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const roomId = evt.currentTarget.getAttribute('data-room-id');
    if (!roomId) return;
    if (selected?.includes(roomId)) {
      setSelected(selected?.filter((rId) => rId !== roomId));
      return;
    }
    const addedRooms = [...(selected ?? [])];
    addedRooms.push(roomId);
    setSelected(addedRooms);
  };

  const handleApplyChanges = () => {
    // A room that left the list since it was picked is still tried, under its ID.
    const selectedRooms = selected.map(
      (rId) => getRoom(rId) ?? ({ roomId: rId, name: rId } as RoomSummary)
    );
    applyChanges(selectedRooms).then(
      () => {
        if (alive()) {
          setSelected([]);
          requestClose();
        }
      },
      // The failure shows from the state.
      () => undefined
    );
  };

  const handleSearchKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    if (!isKeyHotkey('enter', evt) || belongsToComposing(evt.nativeEvent)) return;
    evt.preventDefault();
    if (selected.length > 0 && !applyingChanges) handleApplyChanges();
  };

  const resetChanges = () => {
    setSelected([]);
  };

  return (
    <DrawerOrModal
      open
      mobilePresentation="fullscreen"
      scope="add-existing"
      requestClose={requestClose}
    >
      <Box grow="Yes" direction="Column">
        <Header
          size="500"
          style={{
            padding: config.space.S200,
            paddingLeft: config.space.S400,
          }}
        >
          <Box grow="Yes">
            <Text size="H4">Add Existing</Text>
          </Box>
          <Box shrink="No">
            <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Header>
        <Box grow="Yes">
          <Scroll ref={scrollRef} size="300" hideTrack>
            <Box
              style={{ padding: config.space.S300, paddingRight: 0 }}
              direction="Column"
              gap="500"
            >
              <Box
                direction="Column"
                style={{ position: 'sticky', top: config.space.S300, zIndex: 1 }}
              >
                <Input
                  onChange={handleSearchChange}
                  onKeyDown={handleSearchKeyDown}
                  before={<Icon size="200" src={Icons.Search} />}
                  placeholder="Search"
                  size="400"
                  variant="Background"
                  outlined
                />
              </Box>
              {vItems.length === 0 && (
                <Box
                  style={{ paddingTop: config.space.S700 }}
                  grow="Yes"
                  alignItems="Center"
                  justifyContent="Center"
                  direction="Column"
                  gap="100"
                >
                  <Text size="H6" align="Center">
                    {searchResult ? 'No Match Found' : `No ${space ? 'Spaces' : 'Rooms'}`}
                  </Text>
                  <Text size="T200" align="Center">
                    {searchResult
                      ? `No match found for "${searchResult.query}".`
                      : `You do not have any ${space ? 'Spaces' : 'Rooms'} to display yet.`}
                  </Text>
                </Box>
              )}
              <Box
                style={{
                  position: 'relative',
                  height: virtualizer.getTotalSize(),
                }}
              >
                {vItems.map((vItem) => {
                  const roomId = items[vItem.index];
                  const room = getRoom(roomId);
                  if (!room) return null;
                  const selectedItem = selected?.includes(roomId);
                  const dm = mDirects.has(room.roomId);

                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      style={{ paddingBottom: config.space.S100 }}
                      ref={virtualizer.measureElement}
                      key={roomId}
                    >
                      <MenuItem
                        data-room-id={roomId}
                        onClick={handleRoomClick}
                        variant={selectedItem ? 'Success' : 'Surface'}
                        size="400"
                        radii="400"
                        disabled={applyingChanges}
                        aria-pressed={selectedItem}
                        before={
                          <Avatar size="200" radii={dm ? '400' : '300'}>
                            {dm || room.isSpace ? (
                              <RoomAvatar
                                roomId={room.roomId}
                                src={roomAvatarMxc(room, dm)}
                                alt={room.name}
                                renderFallback={() => (
                                  <Text as="span" size="H6">
                                    {nameInitials(room.name)}
                                  </Text>
                                )}
                              />
                            ) : (
                              <RoomIcon
                                size="200"
                                joinRule={room.joinRule}
                                roomType={room.roomType}
                              />
                            )}
                          </Avatar>
                        }
                        after={selectedItem && <Icon size="200" src={Icons.Check} />}
                      >
                        <Box grow="Yes">
                          <Text truncate size="T400">
                            {queryHighlighRegex
                              ? highlightText(queryHighlighRegex, [room.name])
                              : room.name}
                          </Text>
                        </Box>
                      </MenuItem>
                    </VirtualTile>
                  );
                })}
              </Box>
              {selected.length > 0 && (
                <Menu
                  style={{
                    position: 'sticky',
                    padding: config.space.S200,
                    paddingLeft: config.space.S400,
                    bottom: config.space.S400,
                    left: config.space.S400,
                    right: 0,
                    zIndex: 1,
                  }}
                  variant="Success"
                >
                  <Box alignItems="Center" gap="400">
                    <Box grow="Yes" direction="Column">
                      {applyState.status === AsyncStatus.Error ? (
                        <Text size="T200">
                          <b>{applyState.error.message} Please try again.</b>
                        </Text>
                      ) : (
                        <Text size="T200">
                          <b>Apply when ready. ({selected.length} Selected)</b>
                        </Text>
                      )}
                    </Box>
                    <Box shrink="No" gap="200">
                      <Button
                        size="300"
                        variant="Success"
                        fill="None"
                        radii="300"
                        disabled={applyingChanges}
                        onClick={resetChanges}
                      >
                        <Text size="B300">Reset</Text>
                      </Button>
                      <Button
                        size="300"
                        variant="Success"
                        radii="300"
                        disabled={applyingChanges}
                        before={
                          applyingChanges && <Spinner variant="Success" fill="Solid" size="100" />
                        }
                        onClick={handleApplyChanges}
                      >
                        <Text size="B300">Apply Changes</Text>
                      </Button>
                    </Box>
                  </Box>
                </Menu>
              )}
            </Box>
          </Scroll>
        </Box>
      </Box>
    </DrawerOrModal>
  );
}
