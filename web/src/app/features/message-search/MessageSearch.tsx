import React, { RefObject, useEffect, useMemo, useRef } from 'react';
import { Box, Button, Text, config } from 'folds';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAccount } from '../../../backend/hooks';
import { SearchInput } from './SearchInput';
import { CURSOR_PARAM, shouldAutoFocusSearch } from './searchPlace';
import { keepUnsentSearch, unsentSearch } from './unsentSearch';
import { HOMESERVER_NO_OLDEST, anyFilter, readFilters, withParam } from './filterValues';
import {
  FiltersButton,
  MergedSearch,
  RANK_NOTE,
  pickedFilters,
} from '../room/side-search/MergedSearch';
import { OrderButton, SearchHostProvider, useHostingSearch } from './filters';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import * as css from './MessageSearch.css';
import { ColumnFilters } from '../room/side-search/ColumnFilters';
import { useGlobalRooms } from '../room/side-search/sideSearch';
import { useRooms } from '../../hooks/useRooms';

type MessageSearchProps = {
  defaultRoomsFilterName: string;
  /** The joined rooms of the page's scope: the space's or Home's. */
  rooms: string[];
  /**
   * Names the scope as the search beside a room does (`space:<id>` or
   * `home`), so that the page goes on with the same results.
   */
  scope: string;
  scrollRef: RefObject<HTMLDivElement | null>;
};

/**
 * The full-page message search, as a phone and a narrow window show it: the
 * same one list as the search beside a room, encrypted rooms through this
 * device's index and the others through the homeserver, with every filter
 * shown above it.
 */
export function MessageSearch({
  defaultRoomsFilterName,
  rooms,
  scope: scopeKey,
  scrollRef,
}: MessageSearchProps) {
  const [params, setParams] = useSearchParams();
  const globalRooms = useGlobalRooms();
  const scope = params.get('global') === 'true' ? globalRooms : rooms;
  const roomStore = useRooms();
  const someEncrypted = scope.some((roomId) => roomStore.get(roomId)?.encrypted === true);
  const someOther = scope.some((roomId) => roomStore.get(roomId)?.encrypted !== true);
  const term = params.get('term') ?? undefined;
  const filtered = useMemo(() => anyFilter(readFilters(params)), [params]);

  // The field shows the address's words, as Back and Forward change them,
  // unless words are being typed into it: those are kept, also while the
  // field is gone for a moment, as when the window's width makes it a phone's.
  const inputRef = useRef<HTMLInputElement>(null);
  const account = useAccount();
  const { pathname } = useLocation();
  const place = `${pathname}\n${term ?? ''}`;
  const shown = useRef<{ term?: string; place?: string }>({ term });
  const keepTyped = () => {
    const text = inputRef.current?.value ?? '';
    keepUnsentSearch(account, place, text.trim() === (term ?? '') ? undefined : { text });
  };
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const before = shown.current;
    shown.current = { term, place };
    if (before.place === undefined) {
      input.value = unsentSearch(account, place)?.text ?? input.value;
      return;
    }
    if (input.value === (before.term ?? '')) input.value = term ?? '';
    keepUnsentSearch(account, before.place);
    keepTyped();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, place]);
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

  const asked = !!term || filtered;
  const [filtersOpen, setFiltersOpen] = React.useState(false);
  const host = useHostingSearch();
  // The window of the filters stays while its last one is taken off.
  const [folded, setFolded] = React.useState(asked);
  if (folded !== asked && (asked || !filtersOpen)) setFolded(asked);
  const rankNote = someEncrypted && someOther ? RANK_NOTE : undefined;
  const oldestNote = someOther ? HOMESERVER_NO_OLDEST : undefined;
  const filterChoices = (inWindow: boolean) => (
    <div className={css.FilterChoices}>
      <SearchHostProvider value={host}>
        <ColumnFilters
          params={params}
          onChange={changeSearch}
          roomList={scope}
          defaultRoomsFilterName={defaultRoomsFilterName}
          allowOldest={someEncrypted}
          rankNote={rankNote}
          oldestNote={oldestNote}
          // The folded row above the results has the order's own button.
          showOrder={!inWindow}
        />
      </SearchHostProvider>
    </div>
  );

  return (
    <Box direction="Column" gap="400">
      <SearchInput
        active={!!term}
        value={term}
        autoFocus={autoFocus}
        searchInputRef={inputRef}
        onTyped={keepTyped}
        onSearch={(next) => setTerm(next)}
        onReset={() => {
          if (inputRef.current) inputRef.current.value = '';
          setTerm(undefined);
        }}
      />
      {folded ? (
        // Once a search is asked its results come first, on a phone too: the
        // filters fold into one row, as beside a room.
        <Box alignItems="Center" gap="200" wrap="Wrap" data-testid="search-page-controls">
          <FiltersButton count={pickedFilters(params)} onClick={() => setFiltersOpen(true)} />
          <OrderButton
            order={params.get('order') ?? undefined}
            onChange={(next) => changeSearch(withParam(params, 'order', next))}
            allowOldest={someEncrypted}
            rankNote={rankNote}
            oldestNote={oldestNote}
            asButton
          />
        </Box>
      ) : (
        <Box direction="Column" gap="100" data-testid="search-page-filters">
          {filterChoices(false)}
        </Box>
      )}
      <DrawerOrModal
        open={folded && filtersOpen}
        requestClose={() => setFiltersOpen(false)}
        scope="search-filters"
        label="Search filters"
        modalSize="500"
        modalFlexHeight
      >
        <Box
          direction="Column"
          gap="300"
          style={{ padding: config.space.S400 }}
          data-testid="search-page-filters-window"
        >
          <Text size="H4">Search filters</Text>
          {filterChoices(true)}
          <Box justifyContent="End">
            <Button size="300" radii="300" onClick={() => setFiltersOpen(false)}>
              <Text size="B300">Done</Text>
            </Button>
          </Box>
        </Box>
      </DrawerOrModal>
      <MergedSearch
        // Another search shows in the same list, which keeps the one before
        // on screen until it answers.
        rooms={scope}
        scope={scopeKey}
        defaultRoomsFilterName={defaultRoomsFilterName}
        scrollRef={scrollRef}
        asPage
        again={again}
      />
    </Box>
  );
}
