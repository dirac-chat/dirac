import React, { MouseEventHandler, useCallback, useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  IconButton,
  Icon,
  Icons,
  Menu,
  MenuItem,
  Text,
  RectCords,
  config,
  Line,
  Spinner,
  toRem,
  color,
} from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { HierarchyItem } from '../../hooks/useSpaceHierarchy';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { UseStateProvider } from '../../components/UseStateProvider';
import { LeaveSpacePrompt } from '../../components/leave-space-prompt';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { stopPropagation } from '../../utils/keyboard';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { useOpenSpaceSettings } from '../../state/hooks/spaceSettings';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { PopOut } from '../../components/popout';
import { useSpaceChildState } from './spaceChildren';

type HierarchyItemWithParent = HierarchyItem & {
  parentId: string;
};

function SuggestMenuItem({
  item,
  requestClose,
}: {
  item: HierarchyItemWithParent;
  requestClose: () => void;
}) {
  const { updateChild } = useSpaceChildState();
  const { roomId, parentId, content } = item;

  const [toggleState, handleToggleSuggested] = useAsyncCallback(
    useCallback(
      () => updateChild(parentId, roomId, { suggested: !content.suggested }),
      [updateChild, parentId, roomId, content]
    )
  );

  useEffect(() => {
    if (toggleState.status === AsyncStatus.Success) {
      requestClose();
    }
  }, [requestClose, toggleState]);

  return (
    <>
      <MenuItem
        onClick={() => handleToggleSuggested().catch(() => undefined)}
        size="300"
        radii="300"
        before={toggleState.status === AsyncStatus.Loading && <Spinner size="100" />}
        disabled={toggleState.status === AsyncStatus.Loading}
      >
        <Text as="span" size="T300" truncate>
          {content.suggested ? 'Unset Suggested' : 'Set Suggested'}
        </Text>
      </MenuItem>
      {toggleState.status === AsyncStatus.Error && (
        <Text
          size="T200"
          style={{
            color: color.Critical.Main,
            padding: `0 ${config.space.S200}`,
            maxWidth: toRem(200),
          }}
        >
          {toggleState.error instanceof Error
            ? toggleState.error.message
            : 'It could not be changed.'}
        </Text>
      )}
    </>
  );
}

function RemoveMenuItem({
  item,
  requestClose,
}: {
  item: HierarchyItemWithParent;
  requestClose: () => void;
}) {
  const { removeChild } = useSpaceChildState();
  const { roomId, parentId } = item;

  const [removeState, handleRemove] = useAsyncCallback(
    useCallback(() => removeChild(parentId, roomId), [removeChild, parentId, roomId])
  );

  useEffect(() => {
    if (removeState.status === AsyncStatus.Success) {
      requestClose();
    }
  }, [requestClose, removeState]);

  return (
    <>
      <MenuItem
        onClick={() => handleRemove().catch(() => undefined)}
        variant="Critical"
        fill="None"
        size="300"
        radii="300"
        before={
          removeState.status === AsyncStatus.Loading && (
            <Spinner variant="Critical" fill="Soft" size="100" />
          )
        }
        disabled={removeState.status === AsyncStatus.Loading}
      >
        <Text as="span" size="T300" truncate>
          Remove
        </Text>
      </MenuItem>
      {removeState.status === AsyncStatus.Error && (
        <Text
          role="alert"
          size="T200"
          style={{
            color: color.Critical.Main,
            padding: `0 ${config.space.S200}`,
            maxWidth: toRem(200),
          }}
        >
          {`It could not be removed. ${
            removeState.error instanceof Error ? removeState.error.message : ''
          }`.trim()}
        </Text>
      )}
    </>
  );
}

// The menu exists only while it is open, so the room's details are read
// only then, not for every row of the lobby.
function InviteMenuItem({ item }: { item: HierarchyItemWithParent }) {
  const [invitePrompt, setInvitePrompt] = useState(false);
  const disabled = !useOwnPermissions(useRoomDetails(item.roomId)).action('invite');

  const handleInvite = () => {
    setInvitePrompt(true);
  };

  return (
    <>
      <MenuItem
        onClick={handleInvite}
        size="300"
        radii="300"
        variant="Primary"
        fill="None"
        aria-pressed={invitePrompt}
        disabled={disabled}
      >
        <Text as="span" size="T300" truncate>
          Invite
        </Text>
      </MenuItem>
      {invitePrompt && (
        <InviteUserPrompt roomId={item.roomId} requestClose={() => setInvitePrompt(false)} />
      )}
    </>
  );
}

function SettingsMenuItem({
  item,
  requestClose,
  disabled,
}: {
  item: HierarchyItemWithParent;
  requestClose: () => void;
  disabled?: boolean;
}) {
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  const spaceId = useSpaceIdOptionally();

  const handleSettings = () => {
    if ('space' in item) {
      openSpaceSettings(item.roomId, item.parentId);
    } else {
      openRoomSettings(item.roomId, spaceId ?? undefined);
    }
    requestClose();
  };

  return (
    <MenuItem onClick={handleSettings} size="300" radii="300" disabled={disabled}>
      <Text as="span" size="T300" truncate>
        Settings
      </Text>
    </MenuItem>
  );
}

type HierarchyItemMenuProps = {
  item: HierarchyItem & {
    parentId: string;
  };
  joined: boolean;
  canEditChild: boolean;
  pinned?: boolean;
  onTogglePin?: (roomId: string) => void;
};
export function HierarchyItemMenu({
  item,
  joined,
  canEditChild,
  pinned,
  onTogglePin,
}: HierarchyItemMenuProps) {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleRequestClose = useCallback(() => setMenuAnchor(undefined), []);

  if (!joined && !canEditChild) {
    return null;
  }

  return (
    <Box gap="200" alignItems="Center" shrink="No">
      <IconButton
        onClick={handleOpenMenu}
        size="300"
        variant="SurfaceVariant"
        fill="None"
        radii="300"
        aria-pressed={!!menuAnchor}
        aria-label="More options"
      >
        <Icon size="50" src={Icons.VerticalDots} />
      </IconButton>
      {menuAnchor && (
        <PopOut
          anchor={menuAnchor}
          position="Bottom"
          align="End"
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                returnFocusOnDeactivate: false,
                onDeactivate: () => setMenuAnchor(undefined),
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
                // Suggest and Remove can both be disabled while their requests are pending.
                fallbackFocus: () => menuRef.current as HTMLDivElement,
              }}
            >
              <Menu ref={menuRef} tabIndex={-1} style={{ maxWidth: toRem(150), width: '100vw' }}>
                {joined && (
                  <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                    {onTogglePin && (
                      <MenuItem
                        size="300"
                        radii="300"
                        onClick={() => {
                          onTogglePin(item.roomId);
                          handleRequestClose();
                        }}
                      >
                        <Text as="span" size="T300" truncate>
                          {pinned ? 'Remove from Sidebar' : 'Add to Sidebar'}
                        </Text>
                      </MenuItem>
                    )}
                    <InviteMenuItem item={item} />
                    <SettingsMenuItem item={item} requestClose={handleRequestClose} />
                    <UseStateProvider initial={false}>
                      {(promptLeave, setPromptLeave) => (
                        <>
                          <MenuItem
                            onClick={() => setPromptLeave(true)}
                            variant="Critical"
                            fill="None"
                            size="300"
                            after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                            radii="300"
                            aria-pressed={promptLeave}
                          >
                            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                              Leave
                            </Text>
                          </MenuItem>
                          {promptLeave &&
                            ('space' in item ? (
                              <LeaveSpacePrompt
                                roomId={item.roomId}
                                onDone={handleRequestClose}
                                onCancel={() => setPromptLeave(false)}
                              />
                            ) : (
                              <LeaveRoomPrompt
                                roomId={item.roomId}
                                onDone={handleRequestClose}
                                onCancel={() => setPromptLeave(false)}
                              />
                            ))}
                        </>
                      )}
                    </UseStateProvider>
                  </Box>
                )}
                {(joined || canEditChild) && (
                  <Line size="300" variant="Surface" direction="Horizontal" />
                )}
                {canEditChild && (
                  <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                    <SuggestMenuItem item={item} requestClose={handleRequestClose} />
                    <RemoveMenuItem item={item} requestClose={handleRequestClose} />
                  </Box>
                )}
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </Box>
  );
}
