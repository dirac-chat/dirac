import React, { useMemo } from 'react';
import { SearchFilters } from '../../message-search/SearchFilters';
import {
  formatDateTimeLocal,
  listParam,
  readFilters,
  stringifyReactionSearchParam,
  timeParam,
  withParam,
} from '../../message-search/filterValues';
import { decodeSearchParamValueArray } from '../../../pages/pathUtils';
import { useTimeZone } from '../../../state/hooks/settings';

type ColumnFiltersProps = {
  params: URLSearchParams;
  onChange: (next: URLSearchParams) => void;
  /** The rooms that can be picked: the scope's. */
  roomList: string[];
  defaultRoomsFilterName: string;
  allowOldest: boolean;
  rankNote?: string;
  oldestNote?: string;
  /** False where the order has its own button beside the filters. */
  showOrder?: boolean;
};

/**
 * Every filter of the full-page search, for a search beside the room: the
 * scope, the rooms, the people, the kinds, the sites, the reactions, the
 * dates and the order, read from and written to the search's address.
 */
export function ColumnFilters({
  params,
  onChange,
  roomList,
  defaultRoomsFilterName,
  allowOldest,
  rankNote,
  oldestNote,
  showOrder = true,
}: ColumnFiltersProps) {
  const filters = useMemo(() => readFilters(params), [params]);
  const selectedRooms = useMemo(() => {
    const value = params.get('rooms');
    const rooms = value
      ? decodeSearchParamValueArray(value).filter((r) => roomList.includes(r))
      : [];
    return rooms.length > 0 ? rooms : undefined;
  }, [params, roomList]);
  const set = (key: string, value?: string) => onChange(withParam(params, key, value));
  // The dates entered are the chosen zone's.
  const timeZone = useTimeZone();
  return (
    <SearchFilters
      defaultRoomsFilterName={defaultRoomsFilterName}
      allowGlobal
      roomList={roomList}
      selectedRooms={selectedRooms}
      onSelectedRoomsChange={(rooms) => set('rooms', listParam(rooms))}
      global={params.get('global') === 'true'}
      onGlobalChange={(global) => {
        const next = withParam(withParam(params, 'rooms'), 'global', global ? 'true' : undefined);
        onChange(next);
      }}
      order={params.get('order') ?? undefined}
      onOrderChange={(order) => set('order', order)}
      allowOldest={allowOldest}
      showOrder={showOrder}
      rankNote={rankNote}
      oldestNote={oldestNote}
      encryptedFilters
      selectedSenders={filters.senders}
      onSelectedSendersChange={(senders) => set('senders', listParam(senders))}
      selectedMentionedUserIds={filters.mentionedUserIds}
      onSelectedMentionedUserIdsChange={(ids) => set('mentions', listParam(ids))}
      selectedDomains={filters.domains}
      onSelectedDomainsChange={(domains) => set('domains', listParam(domains))}
      reactionFilters={filters.reactions}
      onReactionFiltersChange={(reactions) =>
        set('reactions', stringifyReactionSearchParam(reactions))
      }
      mentionedUser={filters.mentionedUser}
      onMentionedUserChange={(on) => set('mentionedUser', on ? 'true' : undefined)}
      mentionedRoom={filters.mentionedRoom}
      onMentionedRoomChange={(on) => set('mentionedRoom', on ? 'true' : undefined)}
      selectedHasTypes={filters.hasTypes}
      onSelectedHasTypesChange={(kinds) => set('has', listParam(kinds))}
      afterDateTime={formatDateTimeLocal(filters.afterTs, timeZone)}
      onAfterDateTimeChange={(value) => set('afterTs', timeParam(value, timeZone))}
      beforeDateTime={formatDateTimeLocal(filters.beforeTs, timeZone)}
      onBeforeDateTimeChange={(value) => set('beforeTs', timeParam(value, timeZone))}
    />
  );
}
