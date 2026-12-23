import React, {
  ChangeEventHandler,
  FormEventHandler,
  KeyboardEventHandler,
  useCallback,
  useMemo,
  useRef,
  useState,
  useId,
} from 'react';
import {
  Overlay,
  OverlayBackdrop,
  Box,
  Header,
  config,
  Text,
  IconButton,
  Icon,
  Icons,
  Input,
  Button,
  Spinner,
  color,
  TextArea,
  Dialog,
  Menu,
  toRem,
  Scroll,
  MenuItem,
} from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { FocusTrap } from 'focus-trap-react';
import { OverlayCenter } from '../OverlayCenter';
import { stopPropagation } from '../../utils/keyboard';
import { useDirectUsers } from '../../hooks/useDirectUsers';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../utils/matrix';
import { useAsyncSearch, UseAsyncSearchOptions } from '../../hooks/useAsyncSearch';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useCommand } from '../../../backend/hooks';
import { useMembers } from '../../hooks/useMembers';
import { BreakWord } from '../../styles/Text.css';
import { useAlive } from '../../hooks/useAlive';
import { Drawer } from '../drawer/Drawer';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { HistoryShareNotice } from './HistoryShareNotice';
import { useSendInvite } from '../../state/hooks/historyShare';

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  limit: 1000,
  matchOptions: {
    contain: true,
  },
};
const getUserIdString = (userId: string) => getMxIdLocalPart(userId) ?? userId;

type InviteUserProps = {
  roomId: string;
  requestClose: () => void;
};
export function InviteUserPrompt({ roomId, requestClose }: InviteUserProps) {
  const id = useId();
  const command = useCommand();
  const members = useMembers(roomId);
  const alive = useAlive();

  const screenSize = useScreenSizeContext();
  const useDrawer = screenSize === ScreenSize.Mobile || mobileOrTablet();

  const inputRef = useRef<HTMLInputElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  const directUsers = useDirectUsers();
  const [validUserId, setValidUserId] = useState<string>();

  // The people the account talks to who are not in the room yet.
  const filteredUsers = useMemo(() => {
    const joined = new Set(
      members.filter((member) => member.membership === 'joined').map((member) => member.userId)
    );
    return directUsers.filter((userId) => !joined.has(userId));
  }, [directUsers, members]);
  const [result, search, resetSearch] = useAsyncSearch(
    filteredUsers,
    getUserIdString,
    SEARCH_OPTIONS
  );
  const queryHighlighRegex = result?.query
    ? makeHighlightRegex(result.query.split(' '))
    : undefined;

  // The last user invited from here, whose history keys the notice follows.
  const [invited, setInvited] = useState<string>();
  const sendInvite = useSendInvite();
  const [inviteState, invite] = useAsyncCallback<void, Error, [string, string | undefined]>(
    useCallback(
      async (userId, reason) => {
        setInvited(undefined);
        await sendInvite(
          roomId,
          userId,
          async () => (await command('room.invite', { roomId, userId, reason })).history
        );
        setInvited(userId);
      },
      [command, roomId, sendInvite]
    )
  );

  const inviting = inviteState.status === AsyncStatus.Loading;

  const handleReset = () => {
    if (inputRef.current) inputRef.current.value = '';
    setValidUserId(undefined);
    resetSearch();
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const target = evt.target as HTMLFormElement | undefined;

    if (inviting || !validUserId) return;

    const reasonInput = target?.reasonInput as HTMLTextAreaElement | undefined;
    const reason = reasonInput?.value.trim();

    invite(validUserId, reason || undefined).then(
      () => {
        if (alive()) {
          handleReset();
          if (reasonInput) reasonInput.value = '';
        }
      },
      // The failure shows from the state.
      () => undefined
    );
  };

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    if (isUserId(value)) {
      setValidUserId(value);
    } else {
      setValidUserId(undefined);
      const term = getMxIdLocalPart(value) ?? (value.startsWith('@') ? value.slice(1) : value);
      if (term) {
        search(term);
      } else {
        resetSearch();
      }
    }
  };

  const handleUserId = (userId: string) => {
    if (inputRef.current) {
      inputRef.current.value = userId;
      setValidUserId(userId);
      resetSearch();
      inputRef.current.focus();
    }
  };

  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    // Escape closes the open suggestions first, and the dialog only then.
    if (isKeyHotkey('escape', evt)) {
      if (result && result.items.length > 0) evt.stopPropagation();
      resetSearch();
      return;
    }
    if (isKeyHotkey('tab', evt) && result && result.items.length > 0) {
      evt.preventDefault();
      const userId = result.items[0];
      handleUserId(userId);
    }
  };

  const content = (
    <Box grow="Yes" direction="Column">
      <Header size="500" style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}>
        <Box grow="Yes">
          <Text size="H4" truncate>
            Invite
          </Text>
        </Box>
        <Box shrink="No">
          <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Box>
      </Header>
      <Box
        as="form"
        onSubmit={handleSubmit}
        shrink="No"
        style={{ padding: config.space.S400 }}
        direction="Column"
        gap="400"
      >
        <Box direction="Column" gap="100">
          <Text id={`${id}user`} size="L400">
            User ID
          </Text>
          <div>
            <Input
              aria-labelledby={`${id}user`}
              size="500"
              ref={inputRef}
              onChange={handleSearchChange}
              onKeyDown={handleKeyDown}
              placeholder="@username:server"
              name="userIdInput"
              variant="Background"
              disabled={inviting}
              autoComplete="off"
              required
            />
            {result && result.items.length > 0 && (
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: resetSearch,
                  returnFocusOnDeactivate: false,
                  clickOutsideDeactivates: true,
                  allowOutsideClick: true,
                  isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
                  isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
                  escapeDeactivates: stopPropagation,
                  // Every suggestion is disabled while inviting.
                  fallbackFocus: () => suggestionsRef.current as HTMLDivElement,
                }}
              >
                <Box ref={suggestionsRef} tabIndex={-1} style={{ position: 'relative' }}>
                  <Menu style={{ position: 'absolute', top: 0, zIndex: 1, width: '100%' }}>
                    <Scroll size="300" style={{ maxHeight: toRem(100) }}>
                      <div style={{ padding: config.space.S100 }}>
                        {result.items.map((userId) => {
                          const username = `${getMxIdLocalPart(userId)}`;
                          const userServer = getMxIdServer(userId);

                          return (
                            <MenuItem
                              key={userId}
                              type="button"
                              size="300"
                              variant="Surface"
                              radii="300"
                              onClick={() => handleUserId(userId)}
                              after={
                                <Text size="T200" truncate>
                                  {userServer}
                                </Text>
                              }
                              disabled={inviting}
                            >
                              <Box grow="Yes">
                                <Text size="T300" truncate>
                                  <b>
                                    {queryHighlighRegex
                                      ? highlightText(queryHighlighRegex, [username ?? userId])
                                      : username}
                                  </b>
                                </Text>
                              </Box>
                            </MenuItem>
                          );
                        })}
                      </div>
                    </Scroll>
                  </Menu>
                </Box>
              </FocusTrap>
            )}
          </div>
        </Box>
        <Box direction="Column" gap="100">
          <Text id={`${id}reason`} size="L400">
            Reason (Optional)
          </Text>
          <TextArea
            aria-labelledby={`${id}reason`}
            size="500"
            name="reasonInput"
            variant="Background"
            rows={4}
            resize="None"
          />
        </Box>
        {inviteState.status === AsyncStatus.Error && (
          <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
            <b>{inviteState.error.message}</b>
          </Text>
        )}
        {invited && <HistoryShareNotice key={invited} roomId={roomId} userId={invited} />}
        <Button
          type="submit"
          disabled={!validUserId || inviting}
          before={inviting && <Spinner size="200" variant="Primary" fill="Solid" />}
        >
          <Text size="B400">Invite</Text>
        </Button>
      </Box>
    </Box>
  );

  if (useDrawer) {
    return (
      <Drawer open requestClose={requestClose} scope="invite-user" label="Invite">
        {content}
      </Drawer>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => inputRef.current,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog>{content}</Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
