import React, { useCallback } from 'react';
import { Box, config, Icon, Icons, Spinner, Text } from 'folds';
import { Search as RoomSearch, SearchContent } from '../../search';
import { FullScreenView } from '../../../components/FullScreenView';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useModalHistoryClose } from '../../../hooks/useModalHistoryClose';
import { useMatrixClient } from '../../../hooks/useMatrixClient';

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

  return <Box style={{ padding: config.space.S400 }}>{content}</Box>;
}

type IndexRoomPickerProps = {
  /** The pick in progress, or the last one that failed. Owned by the page so a
   * pick keeps running (and can report a failure) after the picker is closed. */
  pick?: IndexRoomPick;
  onPick: (roomId: string) => void;
  requestClose: () => void;
};

/**
 * Room picker for enabling backfetch from the Search settings page. Desktop
 * uses the quick-search modal; mobile uses a full-screen view closed by its
 * header button or the Android back button, like the share picker.
 */
export function IndexRoomPicker({ pick, onPick, requestClose }: IndexRoomPickerProps) {
  const mx = useMatrixClient();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const picking = !!pick && !pick.error;

  useModalHistoryClose('index-room-picker', requestClose);

  const filterRoom = useCallback(
    (roomId: string) => {
      const room = mx.getRoom(roomId);
      return !!room && room.hasEncryptionStateEvent() && !room.isSpaceRoom();
    },
    [mx]
  );

  const handleSelectRoom = (roomId: string, isSpace: boolean) => {
    if (isSpace || picking) return;
    onPick(roomId);
  };

  const header = <PickerHeader pick={pick} />;

  if (!mobile) {
    return (
      <RoomSearch
        requestClose={requestClose}
        onSelectRoom={handleSelectRoom}
        placeholder={PLACEHOLDER}
        header={header}
        filterRoom={filterRoom}
        footer={
          <>
            Type <b>#</b> for rooms and <b>@</b> for DMs.
          </>
        }
      />
    );
  }

  return (
    <FullScreenView
      title="Index a Room"
      scope="index-room-picker"
      requestClose={requestClose}
      manageHistory={false}
    >
      <SearchContent
        requestClose={requestClose}
        onSelectRoom={handleSelectRoom}
        placeholder={PLACEHOLDER}
        header={header}
        filterRoom={filterRoom}
      />
    </FullScreenView>
  );
}
