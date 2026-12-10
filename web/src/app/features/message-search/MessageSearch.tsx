import React, { RefObject, useEffect, useMemo, useRef } from 'react';
import { Box } from 'folds';
import { useSearchParams } from 'react-router-dom';
import { SearchInput } from './SearchInput';
import { CURSOR_PARAM, shouldAutoFocusSearch } from './searchPlace';
import { HOMESERVER_NO_OLDEST, anyFilter, readFilters } from './filterValues';
import { MergedSearch, RANK_NOTE } from '../room/side-search/MergedSearch';
import { ColumnFilters } from '../room/side-search/ColumnFilters';
import { useGlobalRooms } from '../room/side-search/sideSearch';
import { useRooms } from '../../hooks/useRooms';

type MessageSearchProps = {
  defaultRoomsFilterName: string;
  /** The joined rooms of the page's scope: the space's or Home's. */
  rooms: string[];
  scrollRef: RefObject<HTMLDivElement | null>;
};

/**
 * The full-page message search, as a phone and a narrow window show it: the
 * same one list as the search beside a room, encrypted rooms through this
 * device's index and the others through the homeserver, with every filter
 * shown above it.
 */
export function MessageSearch({ defaultRoomsFilterName, rooms, scrollRef }: MessageSearchProps) {
  const [params, setParams] = useSearchParams();
  const globalRooms = useGlobalRooms();
  const scope = params.get('global') === 'true' ? globalRooms : rooms;
  const roomStore = useRooms();
  const someEncrypted = scope.some((roomId) => roomStore.get(roomId)?.encrypted === true);
  const someOther = scope.some((roomId) => roomStore.get(roomId)?.encrypted !== true);
  const term = params.get('term') ?? undefined;
  const filtered = useMemo(() => anyFilter(readFilters(params)), [params]);
  const searchIdentity = useMemo(() => {
    const identity = new URLSearchParams(params);
    [CURSOR_PARAM, 'mode', 'filters'].forEach((key) => identity.delete(key));
    identity.sort();
    return identity.toString();
  }, [params]);

  // The field shows the address's words, as Back and Forward change them,
  // unless words are being typed into it: those are kept.
  const inputRef = useRef<HTMLInputElement>(null);
  const shownTerm = useRef(term);
  useEffect(() => {
    const input = inputRef.current;
    if (input && input.value === (shownTerm.current ?? '')) input.value = term ?? '';
    shownTerm.current = term;
  }, [term]);
  // Focused on a fresh search only: coming back to results does not bring a
  // phone's keyboard up over them.
  const [autoFocus] = React.useState(() =>
    shouldAutoFocusSearch({
      term,
      hasFilters: filtered,
      restored: false,
      cursor: params.get(CURSOR_PARAM) ?? undefined,
    })
  );

  // The same words asked again: the search is read anew.
  const [again, setAgain] = React.useState(0);
  // New words are a new search: it starts at its top. The search of before
  // is one step back.
  const setTerm = (next?: string) => {
    if (next && next === term) {
      setAgain((count) => count + 1);
      return;
    }
    setParams((prev) => {
      const changed = new URLSearchParams(prev);
      changed.delete(CURSOR_PARAM);
      changed.delete('mode');
      changed.delete('term');
      if (next) changed.set('term', next);
      return changed;
    });
  };

  // A filter changed is a new search, from its top; the one before is a
  // step back.
  const changeSearch = (next: URLSearchParams) => {
    const changed = new URLSearchParams(next);
    [CURSOR_PARAM, 'mode', 'filters'].forEach((key) => changed.delete(key));
    setParams(changed);
  };

  return (
    <Box direction="Column" gap="400">
      <SearchInput
        active={!!term}
        value={term}
        autoFocus={autoFocus}
        searchInputRef={inputRef}
        onSearch={(next) => setTerm(next)}
        onReset={() => setTerm(undefined)}
      />
      <Box direction="Column" gap="100" data-testid="search-page-filters">
        <ColumnFilters
          params={params}
          onChange={changeSearch}
          roomList={scope}
          defaultRoomsFilterName={defaultRoomsFilterName}
          allowOldest={someEncrypted}
          rankNote={someEncrypted && someOther ? RANK_NOTE : undefined}
          oldestNote={someOther ? HOMESERVER_NO_OLDEST : undefined}
        />
      </Box>
      <MergedSearch
        // Another search is another list, from its top (or from its own
        // place, on the way back to it).
        key={searchIdentity}
        rooms={scope}
        defaultRoomsFilterName={defaultRoomsFilterName}
        scrollRef={scrollRef}
        asPage
        again={again}
      />
    </Box>
  );
}
