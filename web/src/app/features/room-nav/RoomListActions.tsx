import React, { useState } from 'react';
import { Avatar, Box, Icon, IconSrc, Icons, Text } from 'folds';
import { useNavigate } from 'react-router-dom';
import { NavButton, NavItem, NavItemContent } from '../../components/nav';
import { JoinAddressPrompt } from '../../components/join-address-prompt';
import { encodeSearchParamValueArray, withSearchParam } from '../../pages/pathUtils';
import { _RoomSearchParams } from '../../pages/paths';

type ActionNavItemProps = {
  label: string;
  icon: IconSrc;
  selected?: boolean;
  onClick: () => void;
};
/** A row at the top of a room list that does something instead of opening a room. */
export function ActionNavItem({ label, icon, selected, onClick }: ActionNavItemProps) {
  return (
    <NavItem variant="Background" radii="400" aria-selected={selected}>
      <NavButton onClick={onClick}>
        <NavItemContent>
          <Box as="span" grow="Yes" alignItems="Center" gap="200">
            <Avatar size="200" radii="400">
              <Icon src={icon} size="100" />
            </Avatar>
            <Box as="span" grow="Yes">
              <Text as="span" size="Inherit" truncate>
                {label}
              </Text>
            </Box>
          </Box>
        </NavItemContent>
      </NavButton>
    </NavItem>
  );
}

/**
 * Asks for the address of a room and opens it. `getPath` says where a room
 * opens from this list; a room the account is not in shows its Join button
 * there.
 */
export const useJoinAddressPrompt = (
  getPath: (roomIdOrAlias: string, eventId?: string) => string
): [() => void, React.ReactNode] => {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  const prompt = open ? (
    <JoinAddressPrompt
      onCancel={() => setOpen(false)}
      onOpen={(roomIdOrAlias, viaServers, eventId) => {
        setOpen(false);
        const path = getPath(roomIdOrAlias, eventId);
        navigate(
          viaServers
            ? withSearchParam<_RoomSearchParams>(path, {
                viaServers: encodeSearchParamValueArray(viaServers),
              })
            : path
        );
      }}
    />
  ) : null;

  return [() => setOpen(true), prompt];
};

type JoinAddressNavItemProps = {
  getPath: (roomIdOrAlias: string, eventId?: string) => string;
};
export function JoinAddressNavItem({ getPath }: JoinAddressNavItemProps) {
  const [openPrompt, prompt] = useJoinAddressPrompt(getPath);

  return (
    <>
      <ActionNavItem label="Join with Address" icon={Icons.Link} onClick={openPrompt} />
      {prompt}
    </>
  );
}
