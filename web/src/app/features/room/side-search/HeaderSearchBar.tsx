import classNames from 'classnames';
import React, {
  ComponentProps,
  FocusEvent,
  KeyboardEvent,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  PlaceholderField,
  RectCords,
  Text,
  color,
  config,
  placeholderInputClass,
  toRem,
} from 'folds';
import { useSetAtom } from 'jotai';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAccount } from '../../../../backend/hooks';
import { useComposingCheck } from '../../../hooks/useComposingCheck';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { SearchFieldText } from '../../message-search/searchField.css';
import { aliasOrRoomId } from '../../../state/rooms';
import {
  getHomeSearchPath,
  getSpaceSearchPath,
  decodeSearchParamValueArray,
  encodeSearchParamValueArray,
} from '../../../pages/pathUtils';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import {
  FILTER_PARAMS,
  HAS_OPTIONS,
  listParam,
  readFilters,
  stringifyReactionSearchParam,
  withParam,
} from '../../message-search/filterValues';
import { SearchHostProvider, useHostingSearch } from '../../message-search/filters/SearchHost';
import { usePeopleNamed } from '../../message-search/filters/usePeopleNamed';
import { SearchOrderBy, SearchOrderOldest } from '../../message-search/useMessageSearch';
import { CURSOR_PARAM } from '../../message-search/searchPlace';
import { keepUnsentSearch, unsentSearch } from '../../message-search/unsentSearch';
import { takeEscape } from '../../../utils/escapeTaken';
import { useTimeZone } from '../../../state/hooks/settings';
import { timeShortDate } from '../../../utils/time';
import {
  FILTERS_PARAM,
  SIDE_PARAM,
  chipsFitting,
  focusComposer,
  fullPageSearch,
  resultsToFocusAtom,
  searchAgainAtom,
  sideSearchFits,
  sideSearchId,
  useGlobalRooms,
  useRoomWidth,
  useSideSearchRooms,
  withoutSideSearch,
} from './sideSearch';
import { BESIDE_PARAM, besideOf, withBeside } from '../beside/besideAddress';
import type { HeaderSearchBarMenu as HeaderSearchBarMenuComponent } from './HeaderSearchBarMenu';
import { LazyPartBoundary, lazyPart } from '../../../components/lazy-part';
import { TouchReach } from '../../../styles/TouchReach.css';

/** What of the address the bar edits before a search is sent: its scope, filters and order. */
const DRAFT_PARAMS = ['rooms', 'global', 'order', ...FILTER_PARAMS];

const draftOf = (params: URLSearchParams): URLSearchParams => {
  const draft = new URLSearchParams();
  DRAFT_PARAMS.forEach((key) => {
    const value = params.get(key);
    if (value) draft.set(key, value);
  });
  return draft;
};

type HeaderSearchBarProps = {
  room: RoomSummary;
  direct: boolean;
  /** Focused when it shows, as when a narrow window opens it from its button. */
  autoFocus?: boolean;
  /** After a search was sent or the bar was left. */
  onDone?: () => void;
};

const HeaderSearchBarMenu = lazyPart<ComponentProps<typeof HeaderSearchBarMenuComponent>>(() =>
  import('./HeaderSearchBarMenu').then((module) => module.HeaderSearchBarMenu)
);

/**
 * The search bar of a room's header, above the member list. In a space it
 * searches the whole space by default, else the room it is in. Focus opens
 * the filters below it, every filter of the full-page search; a filter
 * chosen shows as a chip in the bar. Enter opens the results in a column
 * beside the room. Once results show, a filter changed here applies to them
 * at once.
 */
export function HeaderSearchBar({ room, direct, autoFocus, onDone }: HeaderSearchBarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const spaceId = useSpaceIdOptionally();
  const space = useRoomSummary(spaceId ?? '');
  const roomStore = useRooms();
  const roomWidth = useRoomWidth();
  const { rooms: scopeRooms } = useSideSearchRooms();
  const globalRooms = useGlobalRooms();
  const open = params.get(SIDE_PARAM) === '1';
  const sent = open && params.has('mode');

  // A room in a space searches the whole space, as a server is searched;
  // the room is one choice away. A room in no space searches itself.
  const initialDraft = () => {
    if (sent) return draftOf(params);
    const draft = new URLSearchParams();
    if (!spaceId) draft.set('rooms', encodeSearchParamValueArray([room.roomId]));
    return draft;
  };
  // What was typed or chosen here and not sent, before the bar went for a
  // while: the window was too narrow for it, or another room was open. It
  // belongs to the search it was typed over.
  const account = useAccount();
  const search = sideSearchId(location.search);
  const place = `${room.roomId}\n${search}`;
  const [unsent] = useState(() => unsentSearch(account, place));
  const [draft, setDraft] = useState<URLSearchParams>(() =>
    unsent?.draft === undefined ? initialDraft() : new URLSearchParams(unsent.draft)
  );
  const [text, setText] = useState(unsent?.text ?? (open ? params.get('term') ?? '' : ''));
  const [anchor, setAnchor] = useState<RectCords>();
  // The search changed (one sent, a filter changed in the column): the bar
  // shows it. Closed, the search leaves the bar as a new one finds it. Words
  // typed and not sent yet stay, whatever changes in the address.
  const term = sent ? params.get('term') ?? '' : '';
  const lastSearch = useRef(search);
  const lastTerm = useRef(term);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (lastSearch.current === search) return;
    lastSearch.current = search;
    const typed = text.trim() !== lastTerm.current;
    lastTerm.current = term;
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (sent) {
      setDraft(draftOf(params));
      if (!typed) setText(term);
    } else if (closed) {
      setDraft(initialDraft());
      if (!typed) setText('');
      setAnchor(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);
  const lastPlace = useRef(place);
  useEffect(() => {
    if (lastPlace.current !== place) keepUnsentSearch(account, lastPlace.current);
    lastPlace.current = place;
    const typed = text.trim() !== term;
    const chosen = !sent && draft.toString() !== initialDraft().toString();
    keepUnsentSearch(
      account,
      place,
      typed || chosen ? { text, ...(sent ? {} : { draft: draft.toString() }) } : undefined
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, place, text, draft]);

  const barRef = useRef<HTMLDivElement>(null);
  // The bar's width, for the chips it has room for.
  const [barWidth, setBarWidth] = useState(0);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return undefined;
    const observer = new ResizeObserver(([entry]) => setBarWidth(entry.contentRect.width));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const roomName = `${direct ? '@' : '#'}${room.name || room.roomId}`;
  const everywhere = space ? space.name || 'this space' : 'Home';
  const thisRoomOnly = draft.get('rooms') === encodeSearchParamValueArray([room.roomId]);
  const global = draft.get('global') === 'true';
  const pickedRooms = useMemo(() => {
    const value = draft.get('rooms');
    return value ? decodeSearchParamValueArray(value) : [];
  }, [draft]);
  let scope: 'room' | 'all' | 'global' = 'all';
  if (thisRoomOnly) scope = 'room';
  else if (global) scope = 'global';
  const roomList = useMemo(() => {
    const within = global ? globalRooms : scopeRooms;
    return within.includes(room.roomId) ? within : [...within, room.roomId];
  }, [global, globalRooms, scopeRooms, room.roomId]);
  const filters = useMemo(() => readFilters(draft), [draft]);
  // The rooms picked, this room alone among them, or all of the scope.
  const searched = pickedRooms.length > 0 ? pickedRooms : roomList;
  const personOf = usePeopleNamed(filters, searched);
  const nameOf = (userId: string) => personOf(userId).name;
  const host = useHostingSearch();
  const order = draft.get('order') ?? SearchOrderBy.Recent;

  const searchParamsOf = (scoped: URLSearchParams, withFilters = false): URLSearchParams => {
    const next = withoutSideSearch(params);
    next.set(SIDE_PARAM, '1');
    if (text.trim()) next.set('term', text.trim());
    next.set('mode', room.encrypted ? 'encrypted' : 'unencrypted');
    scoped.forEach((value, key) => next.set(key, value));
    if (withFilters) next.set(FILTERS_PARAM, '1');
    return next;
  };
  const askAgain = useSetAtom(searchAgainAtom);
  const focusResults = useSetAtom(resultsToFocusAtom);
  const submit = (withFilters = false) => {
    const next = searchParamsOf(draft, withFilters);
    setAnchor(undefined);
    inputRef.current?.blur();
    onDone?.();
    // Where the column does not fit beside the timeline, the search opens
    // in the full page, as the header's button does there.
    if (!sideSearchFits(roomWidth)) {
      keepUnsentSearch(account, place);
      const path = spaceId
        ? getSpaceSearchPath(aliasOrRoomId(roomStore, spaceId))
        : getHomeSearchPath();
      navigate(`${path}?${fullPageSearch(next)}`);
      return;
    }
    if (!withFilters) focusResults(true);
    // The same search once more: what came since is found.
    if (sent && !withFilters && sideSearchId(`?${next.toString()}`) === search) {
      askAgain((count) => count + 1);
    }
    navigate({ pathname: location.pathname, search: `?${next.toString()}` }, { replace: true });
  };
  // A filter chosen: a chip, and, once results show, a new search at once.
  const change = (next: URLSearchParams) => {
    setDraft(next);
    if (!sent) return;
    const applied = new URLSearchParams(params);
    DRAFT_PARAMS.forEach((key) => applied.delete(key));
    next.forEach((value, key) => applied.set(key, value));
    applied.delete(CURSOR_PARAM);
    // The results show, whatever lies over them.
    applied.delete(BESIDE_PARAM);
    navigate({ pathname: location.pathname, search: `?${applied.toString()}` }, { replace: true });
  };
  const set = (key: string, value?: string) => change(withParam(draft, key, value));
  // The dates shown and entered are the chosen zone's.
  const timeZone = useTimeZone();
  const shortDate = (ts: number): string => timeShortDate(ts, timeZone);
  const setScope = (next: 'room' | 'all' | 'global') => {
    let scoped = withParam(withParam(draft, 'rooms'), 'global');
    if (next === 'room') scoped = withParam(scoped, 'rooms', listParam([room.roomId]));
    if (next === 'global') scoped = withParam(scoped, 'global', 'true');
    change(scoped);
  };

  // The menu's choices, in order, for the arrow keys.
  const menuButtons = (): HTMLElement[] =>
    Array.from(popRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []);
  const focusChoice = (index: number) => {
    const choices = menuButtons();
    if (choices.length === 0) return;
    const choice = choices[(index + choices.length) % choices.length];
    choice.focus();
    choice.scrollIntoView({ block: 'nearest' });
  };
  // The focus back in the field without the menu opening again for it.
  const quietFocus = useRef(false);
  const backToField = () => {
    quietFocus.current = true;
    inputRef.current?.focus();
    quietFocus.current = false;
  };
  // Escape closes the menu first; then the column, if one is open; the
  // focus goes back to the composer.
  const escape = () => {
    if (anchor) {
      setAnchor(undefined);
      backToField();
      return;
    }
    inputRef.current?.blur();
    onDone?.();
    // The mentions or pins lie over the results, and go first.
    const over = besideOf(params);
    if (over || open) {
      const next = over ? withBeside(params) : withoutSideSearch(params);
      navigate({ pathname: location.pathname, search: `?${next.toString()}` }, { replace: true });
    }
    focusComposer();
  };
  const showFilters = () => {
    if (quietFocus.current) return;
    const rect = barRef.current?.getBoundingClientRect();
    if (rect) setAnchor(rect);
  };
  const isComposing = useComposingCheck();
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // The keys choose among the words an input method offers.
    if (isComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      takeEscape(event.nativeEvent);
      escape();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const first = event.key === 'ArrowDown' ? 0 : -1;
      if (anchor) focusChoice(first);
      else {
        showFilters();
        requestAnimationFrame(() => focusChoice(first));
      }
    }
  };
  // In the menu: the arrows move between its choices, Enter or Space picks
  // one (they are buttons), Escape goes back to the field. A picker a choice
  // opened has keys of its own.
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (!popRef.current?.contains(target) || target.tagName === 'INPUT') return;
    const choices = menuButtons();
    const at = choices.indexOf(target);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusChoice(at + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusChoice(event.key === 'Home' ? 0 : -1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      takeEscape(event.nativeEvent);
      setAnchor(undefined);
      backToField();
    }
  };
  // The filters stay open while the focus is in the bar, in them, or in a
  // picker one of them opened (React carries its events up to the bar).
  const onBlur = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (next && (barRef.current?.contains(next) || popRef.current?.contains(next))) return;
    if (next && document.getElementById('portalContainer')?.contains(next)) return;
    setAnchor(undefined);
  };
  // Opened from a narrow window's button: focused with its filters showing.
  useEffect(() => {
    if (!autoFocus) return;
    inputRef.current?.focus();
    showFilters();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const placeholder =
    scope === 'room' ? 'Search' : `Search ${scope === 'global' ? 'every room' : everywhere}`;
  // The chips: the scope, each filter, and an order other than the newest first.
  const chips: Array<{ label: string; remove: () => void }> = [];
  if (scope === 'room') chips.push({ label: roomName, remove: () => setScope('all') });
  if (scope === 'global') chips.push({ label: 'every room', remove: () => setScope('all') });
  if (scope !== 'room') {
    pickedRooms.forEach((roomId) =>
      chips.push({
        label: `in: ${roomStore.get(roomId)?.name ?? roomId}`,
        remove: () => set('rooms', listParam(pickedRooms.filter((picked) => picked !== roomId))),
      })
    );
  }
  filters.senders?.forEach((userId) =>
    chips.push({
      label: `from: ${nameOf(userId)}`,
      remove: () => set('senders', listParam(filters.senders?.filter((s) => s !== userId))),
    })
  );
  filters.mentionedUserIds?.forEach((userId) =>
    chips.push({
      label: `mentions: ${nameOf(userId)}`,
      remove: () =>
        set('mentions', listParam(filters.mentionedUserIds?.filter((s) => s !== userId))),
    })
  );
  if (filters.mentionedUser) {
    chips.push({ label: 'mentions you', remove: () => set('mentionedUser') });
  }
  if (filters.mentionedRoom) {
    chips.push({ label: 'mentions @room', remove: () => set('mentionedRoom') });
  }
  filters.hasTypes?.forEach((kind) =>
    chips.push({
      label: `has: ${(HAS_OPTIONS.find((o) => o.key === kind)?.label ?? kind).toLowerCase()}`,
      remove: () => set('has', listParam(filters.hasTypes?.filter((k) => k !== kind))),
    })
  );
  filters.domains?.forEach((domain) =>
    chips.push({
      label: `link: ${domain}`,
      remove: () => set('domains', listParam(filters.domains?.filter((d) => d !== domain))),
    })
  );
  filters.reactions?.predicates.forEach((predicate, index) => {
    const emoji = (predicate.reactions ?? [])
      .map((reaction) => reaction.reactionUnicode ?? reaction.shortcode ?? '')
      .join(' ');
    const by = predicate.sender ? ` by ${nameOf(predicate.sender)}` : '';
    chips.push({
      label: `reacted: ${emoji || 'any'}${by}`,
      remove: () => {
        const rest = filters.reactions?.predicates.filter((_, i) => i !== index) ?? [];
        set(
          'reactions',
          stringifyReactionSearchParam(rest.length > 0 ? { predicates: rest } : undefined)
        );
      },
    });
  });
  if (filters.afterTs !== undefined) {
    chips.push({ label: `after: ${shortDate(filters.afterTs)}`, remove: () => set('afterTs') });
  }
  if (filters.beforeTs !== undefined) {
    chips.push({ label: `before: ${shortDate(filters.beforeTs)}`, remove: () => set('beforeTs') });
  }
  if (order === SearchOrderOldest)
    chips.push({ label: 'oldest first', remove: () => set('order') });
  if (order === SearchOrderBy.Rank)
    chips.push({ label: 'by relevance', remove: () => set('order') });

  const chip = (label: string, remove: () => void) => (
    <Chip
      key={label}
      size="400"
      radii="Pill"
      variant="Secondary"
      fill="Soft"
      onMouseDown={(event) => event.preventDefault()}
      onClick={remove}
      after={<Icon size="50" src={Icons.Cross} />}
      aria-label={`Remove ${label}`}
      // Whole or not at all: a chip that does not fit goes into "+N".
      data-search-chip
      style={{ flexShrink: 0 }}
    >
      <Text size="B300" truncate style={{ maxWidth: toRem(96) }}>
        {label}
      </Text>
    </Chip>
  );

  const chipsShown = chipsFitting(barWidth);

  return (
    <Box
      ref={barRef}
      grow="Yes"
      alignItems="Center"
      gap="100"
      data-testid="header-search-bar"
      onBlur={onBlur}
      style={{
        minWidth: 0,
        height: toRem(32),
        padding: `0 ${config.space.S100} 0 ${config.space.S200}`,
        borderRadius: config.radii.R400,
        backgroundColor: color.SurfaceVariant.Container,
        boxShadow: anchor ? `0 0 0 ${config.borderWidth.B400} ${color.Primary.Main}` : undefined,
      }}
      onClick={() => inputRef.current?.focus()}
    >
      <Icon size="100" src={Icons.Search} style={{ opacity: config.opacity.P400, flexShrink: 0 }} />
      {chipsShown > 0 && chips.length > 0 && (
        <Box alignItems="Center" gap="100" shrink="Yes" style={{ minWidth: 0, overflow: 'hidden' }}>
          {chips.slice(0, chipsShown).map(({ label, remove }) => chip(label, remove))}
        </Box>
      )}
      {chips.length > chipsShown && (
        <Chip
          className={TouchReach}
          size="400"
          radii="Pill"
          variant="Secondary"
          fill="Soft"
          aria-label={`${chips.length - chipsShown} more filters`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            inputRef.current?.focus();
            showFilters();
          }}
          style={{ flexShrink: 0 }}
        >
          <Text size="B300">{`+${chips.length - chipsShown}`}</Text>
        </Chip>
      )}
      {/* The placeholder is drawn over the field: browsers stop ending a
          field's own placeholder in an ellipsis while the field has focus. */}
      <PlaceholderField
        placeholder={placeholder}
        style={{
          // What is typed keeps room to be read beside the chips.
          flex: `1 0 ${toRem(96)}`,
          minWidth: toRem(96),
          width: 0,
          fontSize: toRem(14),
        }}
      >
        <input
          ref={inputRef}
          className={classNames(SearchFieldText, placeholderInputClass)}
          aria-label="Search messages"
          placeholder={placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onFocus={showFilters}
          // Escape closed them, and left the focus here.
          onClick={() => {
            if (!anchor) showFilters();
          }}
          onKeyDown={onKeyDown}
          style={{
            minWidth: 0,
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
          }}
        />
      </PlaceholderField>
      {text && (
        <IconButton
          size="300"
          radii="300"
          variant="SurfaceVariant"
          aria-label="Clear"
          style={{ flexShrink: 0 }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setText('')}
        >
          <Icon size="50" src={Icons.Cross} />
        </IconButton>
      )}
      {anchor && (
        // Filters that could not be loaded stay closed and say so; the bar
        // stays, and opening the filters again loads them again.
        <LazyPartBoundary label="Search filters" onFailed={() => setAnchor(undefined)}>
          <Suspense fallback={null}>
            <SearchHostProvider value={host}>
              <HeaderSearchBarMenu
                anchor={anchor}
                popRef={popRef}
                roomName={roomName}
                everywhere={everywhere}
                inSpace={!!space}
                scope={scope}
                roomList={roomList}
                searched={searched}
                pickedRooms={pickedRooms}
                filters={filters}
                order={order}
                timeZone={timeZone}
                shortDate={shortDate}
                onMenuKeyDown={onMenuKeyDown}
                setScope={setScope}
                set={set}
                submit={submit}
              />
            </SearchHostProvider>
          </Suspense>
        </LazyPartBoundary>
      )}
    </Box>
  );
}
