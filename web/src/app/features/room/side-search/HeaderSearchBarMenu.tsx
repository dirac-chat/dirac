import React, { KeyboardEvent, MouseEventHandler, ReactNode, RefObject, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  Box,
  Chip,
  Icon,
  Icons,
  IconSrc,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { useMembers } from '../../../hooks/useMembers';
import {
  DateFilterButton,
  HasButton,
  ReactionFilterButton,
  SearchPeopleContext,
  SelectAuthorButton,
  SelectDomainButton,
  SelectMentionButton,
  SelectRoomButton,
} from '../../message-search/SearchFilters';
import {
  FILTER_NAMES,
  SearchFilterValues,
  allOfScope,
  formatDateTimeLocal,
  listParam,
  stringifyReactionSearchParam,
  timeParam,
} from '../../message-search/filterValues';
import { SearchOrderBy, SearchOrderOldest } from '../../message-search/useMessageSearch';
import { TimeZone } from '../../../utils/time';

/**
 * Subscribes to the room's full member list only while the filter popover is
 * open, avoiding per-room member-stream subscriptions while the search bar is idle.
 */
function RoomSearchPeopleProvider({ roomId, children }: { roomId: string; children: ReactNode }) {
  const members = useMembers(roomId);
  const people = useMemo(() => members.map((member) => member.userId), [members]);
  return <SearchPeopleContext.Provider value={people}>{children}</SearchPeopleContext.Provider>;
}

export type HeaderSearchBarMenuProps = {
  anchor: RectCords;
  popRef: RefObject<HTMLDivElement | null>;
  roomId: string;
  roomName: string;
  everywhere: string;
  inSpace: boolean;
  scope: 'room' | 'all' | 'global';
  roomList: string[];
  pickedRooms: string[];
  filters: SearchFilterValues;
  order: string;
  timeZone: TimeZone;
  shortDate: (ts: number) => string;
  onMenuKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  setScope: (next: 'room' | 'all' | 'global') => void;
  set: (key: string, value?: string) => void;
  submit: (withFilters?: boolean) => void;
};

export function HeaderSearchBarMenu({
  anchor,
  popRef,
  roomId,
  roomName,
  everywhere,
  inSpace,
  scope,
  roomList,
  pickedRooms,
  filters,
  order,
  timeZone,
  shortDate,
  onMenuKeyDown,
  setScope,
  set,
  submit,
}: HeaderSearchBarMenuProps) {
  const popTop = anchor.y + anchor.height + 6;
  // Suggested is what the rooms searched have: this room's alone, or the picked ones'.
  const searchedRooms = pickedRooms.length > 0 ? pickedRooms : roomList;

  const row = (
    label: string,
    icon: IconSrc,
    onClick: MouseEventHandler<HTMLButtonElement>,
    on?: boolean,
    count?: number
  ): ReactNode => (
    <MenuItem
      key={label}
      size="300"
      radii="300"
      variant={on || count ? 'Secondary' : 'Surface'}
      aria-pressed={on ?? (count ? true : undefined)}
      onClick={onClick}
      before={<Icon size="100" src={icon} />}
      after={(() => {
        if (count) {
          return (
            <Text size="T200" priority="300">
              {count}
            </Text>
          );
        }
        return on ? <Icon size="100" src={Icons.Check} /> : undefined;
      })()}
    >
      <Text size="T300" truncate style={{ flexGrow: 1 }}>
        {label}
      </Text>
    </MenuItem>
  );

  const heading = (label: string) => (
    <Box style={{ padding: `${config.space.S100} ${config.space.S200} 0` }}>
      <Text size="L400" priority="300">
        {label}
      </Text>
    </Box>
  );

  const sortChip = (label: string, value: string | undefined) => {
    const on = (value ?? SearchOrderBy.Recent) === order;
    return (
      <Chip
        key={label}
        size="400"
        radii="Pill"
        variant={on ? 'Secondary' : 'SurfaceVariant'}
        fill={on ? 'Soft' : 'None'}
        aria-pressed={on}
        onClick={() => set('order', value)}
        before={on ? <Icon size="50" src={Icons.Check} /> : undefined}
      >
        <Text size="B300">{label}</Text>
      </Chip>
    );
  };

  return createPortal(
    // Not a modal popout: the bar, its chips and the page stay usable beside it.
    <div
      style={{
        position: 'fixed',
        top: popTop,
        right: Math.max(8, window.innerWidth - (anchor.x + anchor.width)),
        zIndex: 1000,
      }}
    >
      <RoomSearchPeopleProvider roomId={roomId}>
        <Menu
          ref={popRef}
          variant="Surface"
          data-testid="header-search-filters"
          onKeyDown={onMenuKeyDown}
          style={{
            width: toRem(296),
            maxHeight: `calc(100vh - var(--keyboard-cover, 0px) - ${popTop + 12}px)`,
            overflowY: 'auto',
            padding: config.space.S100,
          }}
          onMouseDown={(event) => {
            // Keeps the focus in the bar, but lets the pickers' fields take it.
            if (!(event.target as Element).closest('input')) event.preventDefault();
          }}
        >
          <Box direction="Column" gap="100">
            {heading('Search in')}
            {row(`This room, ${roomName}`, Icons.Hash, () => setScope('room'), scope === 'room')}
            {row(
              allOfScope(everywhere),
              inSpace ? Icons.Space : Icons.Home,
              () => setScope('all'),
              scope === 'all'
            )}
            {row(FILTER_NAMES.global, Icons.Globe, () => setScope('global'), scope === 'global')}
            <Line variant="Surface" size="300" />
            {heading('Filters')}
            <SelectAuthorButton
              roomScope={searchedRooms}
              selectedSenders={filters.senders}
              onChange={(next) => set('senders', listParam(next))}
              trigger={(openPicker) =>
                row(
                  FILTER_NAMES.senders,
                  Icons.User,
                  openPicker,
                  undefined,
                  filters.senders?.length
                )
              }
            />
            <SelectMentionButton
              roomScope={searchedRooms}
              selectedMentionedUserIds={filters.mentionedUserIds}
              onChange={(next) => set('mentions', listParam(next))}
              trigger={(openPicker) =>
                row(
                  FILTER_NAMES.mentions,
                  Icons.Mention,
                  openPicker,
                  undefined,
                  filters.mentionedUserIds?.length
                )
              }
            />
            {row(
              FILTER_NAMES.mentionedUser,
              Icons.Mention,
              () => set('mentionedUser', filters.mentionedUser ? undefined : 'true'),
              !!filters.mentionedUser
            )}
            {row(
              FILTER_NAMES.mentionedRoom,
              Icons.Mention,
              () => set('mentionedRoom', filters.mentionedRoom ? undefined : 'true'),
              !!filters.mentionedRoom
            )}
            <HasButton
              selectedHasTypes={filters.hasTypes}
              onChange={(next) => set('has', listParam(next))}
              trigger={(openPicker) =>
                row(
                  FILTER_NAMES.has,
                  Icons.Attachment,
                  openPicker,
                  undefined,
                  filters.hasTypes?.length
                )
              }
            />
            <SelectDomainButton
              roomScope={searchedRooms}
              selectedDomains={filters.domains}
              onChange={(next) => set('domains', listParam(next))}
              trigger={(openPicker) =>
                row(
                  FILTER_NAMES.domains,
                  Icons.Link,
                  openPicker,
                  undefined,
                  filters.domains?.length
                )
              }
            />
            <ReactionFilterButton
              roomScope={searchedRooms}
              reactionFilters={filters.reactions}
              onChange={(next) => set('reactions', stringifyReactionSearchParam(next))}
              trigger={(openPicker) =>
                row(
                  FILTER_NAMES.reactions,
                  Icons.Smile,
                  openPicker,
                  undefined,
                  filters.reactions?.predicates.length
                )
              }
            />
            {scope !== 'room' && (
              <SelectRoomButton
                roomList={roomList}
                selectedRooms={pickedRooms.length > 0 ? pickedRooms : undefined}
                onChange={(next) => set('rooms', listParam(next))}
                trigger={(openPicker) =>
                  row(FILTER_NAMES.rooms, Icons.Hash, openPicker, undefined, pickedRooms.length)
                }
              />
            )}
            <DateFilterButton
              label={FILTER_NAMES.after}
              value={formatDateTimeLocal(filters.afterTs, timeZone) || undefined}
              max={formatDateTimeLocal(filters.beforeTs, timeZone) || undefined}
              onChange={(value) => set('afterTs', timeParam(value, timeZone))}
              trigger={(openPicker) =>
                row(
                  filters.afterTs !== undefined
                    ? `After ${shortDate(filters.afterTs)}`
                    : FILTER_NAMES.after,
                  Icons.RecentClock,
                  openPicker,
                  filters.afterTs !== undefined
                )
              }
            />
            <DateFilterButton
              label={FILTER_NAMES.before}
              value={formatDateTimeLocal(filters.beforeTs, timeZone) || undefined}
              min={formatDateTimeLocal(filters.afterTs, timeZone) || undefined}
              onChange={(value) => set('beforeTs', timeParam(value, timeZone))}
              trigger={(openPicker) =>
                row(
                  filters.beforeTs !== undefined
                    ? `Before ${shortDate(filters.beforeTs)}`
                    : FILTER_NAMES.before,
                  Icons.RecentClock,
                  openPicker,
                  filters.beforeTs !== undefined
                )
              }
            />
            <Line variant="Surface" size="300" />
            {heading('Sort by')}
            <Box
              gap="100"
              wrap="Wrap"
              style={{ padding: `${config.space.S100} ${config.space.S200}` }}
            >
              {sortChip('Newest', undefined)}
              {sortChip('Oldest', SearchOrderOldest)}
              {sortChip('Relevance', SearchOrderBy.Rank)}
            </Box>
            <Line variant="Surface" size="300" />
            {row('All filters…', Icons.Filter, () => submit(true))}
          </Box>
        </Menu>
      </RoomSearchPeopleProvider>
    </div>,
    document.getElementById('portalContainer') ?? document.body
  );
}
