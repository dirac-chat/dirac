import React, { KeyboardEventHandler, useMemo, useState } from 'react';
import { isKeyHotkey } from 'is-hotkey';
import {
  Box,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  MenuItem,
  Scroll,
  Spinner,
  Text,
  config,
  toRem,
} from 'folds';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { getRoomIconSrc } from '../../../utils/room';
import { useAccount, useStreamItems } from '../../../../backend/hooks';

const PLACEHOLDER = 'Search encrypted rooms and DMs…';

export type IndexRoomPick = { roomId: string; roomName: string; error?: string };

function PickerHeader({ pick }: { pick?: IndexRoomPick }) {
  let content: React.ReactNode;
  if (pick && !pick.error) {
    content = (
      <Box alignItems="Center" gap="200">
        <Spinner size="100" variant="Secondary" />
        <Text size="T300" truncate>
          Starting to index {pick.roomName}…
        </Text>
      </Box>
    );
  } else if (pick?.error) {
    content = (
      <Box alignItems="Start" gap="200">
        <Icon size="100" src={Icons.Warning} />
        <Text size="T300">
          Couldn&apos;t index {pick.roomName}: {pick.error}
        </Text>
      </Box>
    );
  } else {
    content = (
      <Text size="T300" priority="300">
        Pick a room to fetch and index its full message history on this device.
      </Text>
    );
  }

  return <Box style={{ padding: `0 ${config.space.S400}` }}>{content}</Box>;
}

type IndexRoomPickerProps = {
  /** The pick in progress, or the last one that failed. Owned by the page so a
   * pick keeps running (and can report a failure) after the picker is closed. */
  pick?: IndexRoomPick;
  onPick: (roomId: string) => void;
  requestClose: () => void;
};

/**
 * Picks a room whose history is to be indexed, from the Search settings
 * page: the account's encrypted rooms and direct chats, narrowed by name.
 */
export function IndexRoomPicker({ pick, onPick, requestClose }: IndexRoomPickerProps) {
  const rooms = useStreamItems('rooms', {}, useAccount());
  const [query, setQuery] = useState('');
  const picking = !!pick && !pick.error;

  const matches = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    return rooms
      .filter((room) => room.encrypted && !room.isSpace && room.membership === 'joined')
      .filter((room) => !wanted || room.name.toLowerCase().includes(wanted))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [rooms, query]);

  /** Enter picks the first room that matches what was typed. */
  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    if (!isKeyHotkey('enter', evt)) return;
    evt.preventDefault();
    if (query.trim() && matches.length > 0 && !picking) onPick(matches[0].roomId);
  };

  return (
    <DrawerOrModal open desktopContent scope="index-room-picker" requestClose={requestClose}>
      <Dialog variant="Surface" data-testid="index-room-picker">
        <Header
          style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
          variant="Surface"
          size="500"
        >
          <Box grow="Yes">
            <Text size="H4">Index a Room</Text>
          </Box>
          <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box direction="Column" gap="300" style={{ paddingBottom: config.space.S300 }}>
          <PickerHeader pick={pick} />
          <Box style={{ padding: `0 ${config.space.S400}` }} direction="Column">
            <Input
              name="roomQueryInput"
              variant="Background"
              size="400"
              placeholder={PLACEHOLDER}
              value={query}
              onChange={(evt) => setQuery(evt.currentTarget.value)}
              onKeyDown={handleKeyDown}
              autoFocus
            />
          </Box>
          <Scroll size="300" hideTrack style={{ maxHeight: toRem(320) }}>
            <Box direction="Column" style={{ padding: `0 ${config.space.S200}` }}>
              {matches.length === 0 && (
                <Text size="T300" priority="300" style={{ padding: config.space.S200 }}>
                  No encrypted rooms match.
                </Text>
              )}
              {matches.map((room) => (
                <MenuItem
                  key={room.roomId}
                  size="300"
                  radii="300"
                  disabled={picking}
                  data-room-id={room.roomId}
                  before={
                    <Icon size="100" src={getRoomIconSrc(Icons, room.roomType, room.joinRule)} />
                  }
                  onClick={() => onPick(room.roomId)}
                >
                  <Text size="T300" truncate>
                    {room.name}
                  </Text>
                </MenuItem>
              ))}
            </Box>
          </Scroll>
        </Box>
      </Dialog>
    </DrawerOrModal>
  );
}
