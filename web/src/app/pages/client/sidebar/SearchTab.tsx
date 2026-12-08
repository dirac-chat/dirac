import React from 'react';
import { Icon, Icons } from 'folds';
import { useAtom } from 'jotai';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { searchModalAtom } from '../../../state/searchModal';

export function SearchTab() {
  const [opened, setOpen] = useAtom(searchModalAtom);

  const open = () => setOpen(true);

  return (
    <SidebarItem
      active={opened}
      as="button"
      type="button"
      onClick={open}
      data-testid="find-rooms-tab"
      aria-label="Find Rooms"
    >
      <SidebarItemTooltip tooltip="Find Rooms">
        {(triggerRef) => (
          <SidebarAvatar ref={triggerRef} outlined>
            <Icon src={Icons.RoomJump} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
