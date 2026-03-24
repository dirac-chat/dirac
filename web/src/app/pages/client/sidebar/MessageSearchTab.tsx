import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon, Icons } from 'folds';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useSelectedSpace, useSpaceSearchSelected } from '../../../hooks/router/useSelectedSpace';
import { useHomeSearchSelected } from '../../../hooks/router/useHomeSelected';
import { getCanonicalAliasOrRoomId } from '../../../utils/matrix';
import { getHomeSearchPath, getSpaceSearchPath } from '../../pathUtils';

export function MessageSearchTab() {
  const navigate = useNavigate();
  const mx = useMatrixClient();
  const selectedSpaceId = useSelectedSpace();
  const selectedSpace = selectedSpaceId ? mx.getRoom(selectedSpaceId) : undefined;
  const selectedSpaceIdOrAlias = selectedSpace
    ? getCanonicalAliasOrRoomId(mx, selectedSpace.roomId)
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
    <SidebarItem active={active} as="button" type="button" onClick={handleClick}>
      <SidebarItemTooltip tooltip="Search Messages">
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} outlined>
            <Icon src={Icons.Message} filled={active} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
