import classNames from 'classnames';
import React, {
  FocusEvent,
  KeyboardEvent,
  MouseEventHandler,
  ReactNode,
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
  IconSrc,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { memberName, useMembers } from '../../../hooks/useMembers';
import { DrawnPlaceholder, SearchFieldText } from '../../message-search/searchField.css';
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
  HAS_OPTIONS,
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
  FILTER_PARAMS,
  allOfScope,
  formatDateTimeLocal,
  listParam,
  readFilters,
  stringifyReactionSearchParam,
  timeParam,
  withParam,
} from '../../message-search/filterValues';
import { SearchOrderBy, SearchOrderOldest } from '../../message-search/useMessageSearch';
import { CURSOR_PARAM } from '../../message-search/searchPlace';
import { takeEscape } from '../../../utils/escapeTaken';
import { useTimeZone } from '../../../state/hooks/settings';
import { timeShortDate } from '../../../utils/time';
import {
  FILTERS_PARAM,
  SIDE_PARAM,
  chipsFitting,
  focusComposer,
  fullPageSearch,
  sideSearchFits,
  useGlobalRooms,
  useRoomWidth,
  useSideSearchRooms,
  withoutSideSearch,
} from './sideSearch';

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
  const members = useMembers(room.roomId);
  const people = useMemo(() => members.map((member) => member.userId), [members]);
  // A person as the room calls them, for the chips.
  const nameOf = (userId: string) =>
    memberName(
      members.find((m) => m.userId === userId),
      userId
    );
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
  const [draft, setDraft] = useState<URLSearchParams>(initialDraft);
  const [text, setText] = useState(open ? params.get('term') ?? '' : '');
  // The address changed (a search sent, a filter changed in the column):
  // the bar shows it.
  const [anchor, setAnchor] = useState<RectCords>();
  // Closed, the search leaves the bar as a new one finds it.
  const { search } = location;
  const lastSearch = useRef(search);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (lastSearch.current === search) return;
    lastSearch.current = search;
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (sent) {
      setDraft(draftOf(params));
      setText(params.get('term') ?? '');
    } else if (closed) {
      setDraft(initialDraft());
      setText('');
      setAnchor(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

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
  const submit = (withFilters = false) => {
    const next = searchParamsOf(draft, withFilters);
    setAnchor(undefined);
    inputRef.current?.blur();
    onDone?.();
    // Where the column does not fit beside the timeline, the search opens
    // in the full page, as the header's button does there.
    if (!sideSearchFits(roomWidth)) {
      const path = spaceId
        ? getSpaceSearchPath(aliasOrRoomId(roomStore, spaceId))
        : getHomeSearchPath();
      navigate(`${path}?${fullPageSearch(next)}`);
      return;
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
    if (open) {
      navigate(
        { pathname: location.pathname, search: `?${withoutSideSearch(params).toString()}` },
        { replace: true }
      );
    }
    focusComposer();
  };
  const showFilters = () => {
    if (quietFocus.current) return;
    const rect = barRef.current?.getBoundingClientRect();
    if (rect) setAnchor(rect);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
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
    if (next && (next as Element).closest?.('[data-search-picker]')) return;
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
      label: `has: ${(HAS_OPTIONS.find((o) => o.key === kind)?.label ?? kind)
        .replace(' Attachment', '')
        .toLowerCase()}`,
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

  /** A row of the menu: a choice that is on or off, or one that opens a picker. */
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
  const popTop = anchor ? anchor.y + anchor.height + 6 : 0;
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
      {/* The placeholder is drawn here and not by the field: browsers stop
          ending a field's placeholder in an ellipsis while the field has focus. */}
      <span
        style={{
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          // What is typed keeps room to be read beside the chips.
          flex: `1 0 ${toRem(96)}`,
          minWidth: toRem(96),
          width: 0,
        }}
      >
        {!text && (
          <span
            aria-hidden
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              pointerEvents: 'none',
              userSelect: 'none',
              fontSize: toRem(14),
              opacity: 0.55,
            }}
          >
            {placeholder}
          </span>
        )}
        <input
          ref={inputRef}
          className={classNames(SearchFieldText, DrawnPlaceholder)}
          aria-label="Search messages"
          placeholder={placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onFocus={showFilters}
          onKeyDown={onKeyDown}
          style={{
            flex: '1 1 auto',
            minWidth: 0,
            width: '100%',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: toRem(14),
          }}
        />
      </span>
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
      {anchor &&
        createPortal(
          // Not a modal popout: the bar, its chips and the page stay usable beside it.
          <div
            style={{
              position: 'fixed',
              top: popTop,
              right: Math.max(8, window.innerWidth - (anchor.x + anchor.width)),
              zIndex: 1000,
            }}
          >
            <SearchPeopleContext.Provider value={people}>
              <Menu
                ref={popRef}
                variant="Surface"
                data-testid="header-search-filters"
                onKeyDown={onMenuKeyDown}
                style={{
                  width: toRem(296),
                  maxHeight: `calc(100vh - ${popTop + 12}px)`,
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
                  {row(
                    `This room, ${roomName}`,
                    Icons.Hash,
                    () => setScope('room'),
                    scope === 'room'
                  )}
                  {row(
                    allOfScope(everywhere),
                    space ? Icons.Space : Icons.Home,
                    () => setScope('all'),
                    scope === 'all'
                  )}
                  {row(
                    FILTER_NAMES.global,
                    Icons.Globe,
                    () => setScope('global'),
                    scope === 'global'
                  )}
                  <Line variant="Surface" size="300" />
                  {heading('Filters')}
                  <SelectAuthorButton
                    roomScope={roomList}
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
                    roomScope={roomList}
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
                    roomScope={roomList}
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
                    roomScope={roomList}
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
                        row(
                          FILTER_NAMES.rooms,
                          Icons.Hash,
                          openPicker,
                          undefined,
                          pickedRooms.length
                        )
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
            </SearchPeopleContext.Provider>
          </div>,
          document.getElementById('portalContainer') ?? document.body
        )}
    </Box>
  );
}
