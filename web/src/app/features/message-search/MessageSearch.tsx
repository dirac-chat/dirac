import React, { RefObject, useMemo, useState } from 'react';
import { Box, Button, Text, config } from 'folds';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useRooms } from '../../hooks/useRooms';
import { ColumnFilters } from '../room/side-search/ColumnFilters';
import {
  FiltersButton,
  MergedSearch,
  RANK_NOTE,
  pickedFilters,
} from '../room/side-search/MergedSearch';
import { FILTERS_PARAM, useGlobalRooms } from '../room/side-search/sideSearch';
import { SearchField } from './SearchField';
import { HOMESERVER_NO_OLDEST, anyFilter, readFilters, withParam } from './filterValues';
import { OrderButton, SearchHostProvider, useHostingSearch } from './filters';
import { CURSOR_PARAM, searchStart, shouldAutoFocusSearch } from './searchPlace';

type MessageSearchProps = {
  /** What the page's own rooms are called among the filters. */
  defaultRoomsFilterName: string;
  rooms: string[];
  /** Names the search's place, as the search beside a room does. */
  scope: string;
  scrollRef: RefObject<HTMLDivElement | null>;
};

const without = (params: URLSearchParams, ...keys: string[]): URLSearchParams => {
  const next = new URLSearchParams(params);
  keys.forEach((key) => next.delete(key));
  return next;
};

/** A message search on a page of its own, all of it kept in the address: field, filters, results. */
export function MessageSearch({
  defaultRoomsFilterName,
  rooms: ownRooms,
  scope,
  scrollRef,
}: MessageSearchProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const everyRoom = useGlobalRooms();
  const rooms = params.get('global') === 'true' ? everyRoom : ownRooms;
  const roomStore = useRooms();
  const [encrypted, open] = useMemo(() => {
    const isEncrypted = (roomId: string) => roomStore.get(roomId)?.encrypted === true;
    return [rooms.some(isEncrypted), !rooms.every(isEncrypted)];
  }, [rooms, roomStore]);

  const term = params.get('term') ?? '';
  const filtered = useMemo(() => anyFilter(readFilters(params)), [params]);
  const [fresh] = useState(() =>
    shouldAutoFocusSearch({
      term,
      hasFilters: filtered,
      restored: false,
      cursor: params.get(CURSOR_PARAM) ?? undefined,
    })
  );
  const [choosing, setChoosing] = useState(false);
  const host = useHostingSearch();

  const go = (next: URLSearchParams, options?: { replace?: boolean; state?: unknown }) => {
    const query = next.toString();
    navigate({ pathname, search: query && `?${query}` }, options);
  };
  const send = (words: string) => {
    const state = searchStart();
    if (words === term) go(without(params, CURSOR_PARAM), { replace: true, state });
    else go(withParam(without(params, CURSOR_PARAM, 'mode'), 'term', words), { state });
  };
  const change = (next: URLSearchParams) => go(without(next, CURSOR_PARAM, 'mode', FILTERS_PARAM));

  const orders = {
    allowOldest: encrypted,
    rankNote: encrypted && open ? RANK_NOTE : undefined,
    oldestNote: open ? HOMESERVER_NO_OLDEST : undefined,
  };
  const filters = (showOrder: boolean) => (
    <SearchHostProvider value={host}>
      <ColumnFilters
        {...orders}
        params={params}
        onChange={change}
        roomList={rooms}
        defaultRoomsFilterName={defaultRoomsFilterName}
        showOrder={showOrder}
      />
    </SearchHostProvider>
  );

  return (
    <Box direction="Column" gap="400">
      <SearchField
        term={term}
        autoFocus={fresh}
        onSend={send}
        onClear={() => go(without(params, 'term', CURSOR_PARAM, 'mode'))}
      />
      {term || filtered || choosing ? (
        <Box alignItems="Center" gap="200" wrap="Wrap" data-testid="search-page-controls">
          <FiltersButton count={pickedFilters(params)} onClick={() => setChoosing(true)} />
          <OrderButton
            {...orders}
            order={params.get('order') ?? undefined}
            onChange={(order) => change(withParam(params, 'order', order))}
            asButton
          />
        </Box>
      ) : (
        <div data-testid="search-page-filters">{filters(true)}</div>
      )}
      <DrawerOrModal
        open={choosing}
        requestClose={() => setChoosing(false)}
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
          {filters(false)}
          <Box justifyContent="End">
            <Button size="300" radii="300" onClick={() => setChoosing(false)}>
              <Text size="B300">Done</Text>
            </Button>
          </Box>
        </Box>
      </DrawerOrModal>
      <MergedSearch
        asPage
        rooms={rooms}
        scope={scope}
        defaultRoomsFilterName={defaultRoomsFilterName}
        scrollRef={scrollRef}
      />
    </Box>
  );
}
