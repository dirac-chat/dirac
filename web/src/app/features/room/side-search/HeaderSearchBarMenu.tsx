import React, { KeyboardEvent, MouseEventHandler, ReactNode, RefObject } from 'react';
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
import {
  DatePicker,
  FromPicker,
  KindPicker,
  MentionPicker,
  PickerTrigger,
  ReactionPicker,
  RoomsPicker,
  SitePicker,
} from '../../message-search/filters';
import { FILTER_MENU } from '../../message-search/filters/PickBox';
import * as css from '../../message-search/filters/pick.css';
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

/** A row that opens a box beside the menu, with how many are chosen in it. */
const boxRow = (
  label: string,
  icon: IconSrc,
  on: boolean,
  count: number,
  { onOpen, open }: Parameters<PickerTrigger>[0]
): ReactNode => (
  <MenuItem
    size="300"
    radii="300"
    variant={open || on || count > 0 ? 'Secondary' : 'Surface'}
    aria-haspopup="dialog"
    aria-expanded={open}
    onClick={onOpen}
    before={<Icon size="100" src={icon} />}
    after={
      <span className={css.Opens}>
        {count > 0 && (
          <Text as="span" size="T200" priority="300">
            {count}
          </Text>
        )}
        <Icon size="50" src={Icons.ChevronRight} />
      </span>
    }
  >
    <Text size="T300" truncate style={{ flexGrow: 1 }}>
      {label}
    </Text>
  </MenuItem>
);

export type HeaderSearchBarMenuProps = {
  anchor: RectCords;
  popRef: RefObject<HTMLDivElement | null>;
  roomName: string;
  everywhere: string;
  inSpace: boolean;
  scope: 'room' | 'all' | 'global';
  roomList: string[];
  /** The rooms picked, or all of `roomList`. */
  searched: string[];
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
  roomName,
  everywhere,
  inSpace,
  scope,
  roomList,
  searched,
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

  const row = (
    label: string,
    icon: IconSrc,
    onClick: MouseEventHandler<HTMLButtonElement>,
    on: boolean
  ): ReactNode => (
    <MenuItem
      key={label}
      size="300"
      radii="300"
      variant={on ? 'Secondary' : 'Surface'}
      aria-pressed={on}
      onClick={onClick}
      before={<Icon size="100" src={icon} />}
      after={on ? <Icon size="100" src={Icons.Check} /> : undefined}
    >
      <Text size="T300" truncate style={{ flexGrow: 1 }}>
        {label}
      </Text>
    </MenuItem>
  );

  const opens =
    (label: string, icon: IconSrc, chosen = 0, on = chosen > 0): PickerTrigger =>
    (box) =>
      boxRow(label, icon, on, box.count ?? chosen, box);

  const date = (
    word: string,
    title: string,
    key: 'afterTs' | 'beforeTs',
    limits: { min?: string; max?: string }
  ) => {
    const ts = filters[key];
    const label = ts === undefined ? title : `${word} ${shortDate(ts)}`;
    return (
      <DatePicker
        title={title}
        value={formatDateTimeLocal(ts, timeZone) || undefined}
        {...limits}
        onChange={(value) => set(key, timeParam(value, timeZone))}
        trigger={opens(label, Icons.RecentClock, 0, ts !== undefined)}
      />
    );
  };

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
      <Menu
        ref={popRef}
        variant="Surface"
        data-testid={FILTER_MENU}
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
          <FromPicker
            scope={searched}
            chosen={filters.senders}
            onChange={(next) => set('senders', listParam(next))}
            trigger={opens(FILTER_NAMES.senders, Icons.User, filters.senders?.length)}
          />
          <MentionPicker
            scope={searched}
            chosen={filters.mentionedUserIds}
            onChange={(next) => set('mentions', listParam(next))}
            trigger={opens(FILTER_NAMES.mentions, Icons.Mention, filters.mentionedUserIds?.length)}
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
          <KindPicker
            chosen={filters.hasTypes}
            onChange={(next) => set('has', listParam(next))}
            trigger={opens(FILTER_NAMES.has, Icons.Attachment, filters.hasTypes?.length)}
          />
          <SitePicker
            scope={searched}
            chosen={filters.domains}
            onChange={(next) => set('domains', listParam(next))}
            trigger={opens(FILTER_NAMES.domains, Icons.Link, filters.domains?.length)}
          />
          <ReactionPicker
            scope={searched}
            filters={filters.reactions}
            onChange={(next) => set('reactions', stringifyReactionSearchParam(next))}
            trigger={opens(
              FILTER_NAMES.reactions,
              Icons.Smile,
              filters.reactions?.predicates.length
            )}
          />
          {scope !== 'room' && (
            <RoomsPicker
              offered={roomList}
              chosen={pickedRooms}
              onChange={(next) => set('rooms', listParam(next))}
              trigger={opens(FILTER_NAMES.rooms, Icons.Hash, pickedRooms.length)}
            />
          )}
          {date('After', FILTER_NAMES.after, 'afterTs', {
            max: formatDateTimeLocal(filters.beforeTs, timeZone),
          })}
          {date('Before', FILTER_NAMES.before, 'beforeTs', {
            min: formatDateTimeLocal(filters.afterTs, timeZone),
          })}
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
          {row(
            'All filters…',
            Icons.Filter,
            (event) => {
              // The bar would take the focus for the click, and open the menu again.
              event.stopPropagation();
              submit(true);
            },
            false
          )}
        </Box>
      </Menu>
    </div>,
    document.getElementById('portalContainer') ?? document.body
  );
}
