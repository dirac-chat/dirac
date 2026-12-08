import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { useRooms } from '../../../hooks/useRooms';
import { useSelectedSpace, useSpaceSearchSelected } from '../../../hooks/router/useSelectedSpace';
import { useHomeSearchSelected } from '../../../hooks/router/useHomeSelected';
import { aliasOrRoomId } from '../../../state/rooms';
import { getHomeSearchPath, getSpaceSearchPath } from '../../pathUtils';

/** Opens the message search of the open space, or of the home list. */
export function MessageSearchTab() {
  const navigate = useNavigate();
  const rooms = useRooms();
  const selectedSpaceId = useSelectedSpace();
  const selectedSpaceIdOrAlias =
    selectedSpaceId && rooms.get(selectedSpaceId)
      ? aliasOrRoomId(rooms, selectedSpaceId)
      : undefined;
  const homeSearchSelected = useHomeSearchSelected();
  const spaceSearchSelected = useSpaceSearchSelected(selectedSpaceIdOrAlias ?? '');
  const active = homeSearchSelected || spaceSearchSelected;

  const handleClick = () => {
    const path = selectedSpaceIdOrAlias
      ? getSpaceSearchPath(selectedSpaceIdOrAlias)
      : getHomeSearchPath();
    navigate(path);
  };

  return (
    <SidebarItem
      active={active}
      as="button"
      type="button"
      onClick={handleClick}
      data-testid="search-tab"
      aria-label="Search Messages"
    >
      <SidebarItemTooltip tooltip="Search Messages">
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} outlined>
            <Icon src={Icons.MessageSearch} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
