import React, { useMemo } from 'react';
import { Chip, Icon, Icons, Text } from 'folds';
import {
  FILTER_NAMES,
  HAS_OPTIONS,
  formatDateTimeLocal,
  listParam,
  readFilters,
  stringifyReactionSearchParam,
  timeParam,
  withParam,
} from '../../message-search/filterValues';
import {
  DatePicker,
  FromPicker,
  KindPicker,
  MentionPicker,
  OrderButton,
  ReactionPicker,
  RoomsPicker,
  SitePicker,
  reactionFilterKey,
  usePeopleNamed,
} from '../../message-search/filters';
import { Chosen } from '../../message-search/filters/Chosen';
import { EmojiPicture, PersonPicture, RoomPicture } from '../../message-search/filters/pictures';
import { toggled } from '../../message-search/filters/pickOrder';
import * as css from '../../message-search/filters/pick.css';
import { useRooms } from '../../../hooks/useRooms';
import { decodeSearchParamValueArray } from '../../../pages/pathUtils';
import { useSetting, useTimeZone } from '../../../state/preferences';
import { timeDateAndTime } from '../../../utils/time';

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

/** The pictures on a filter that is on. */
const SMALL = 16;
/** So many of a filter's emoji show on it. */
const MOST_EMOJI = 4;

/** A filter with nothing to choose: a click turns it on and off. */
function Switch({ children, on, onTurn }: { children: string; on: boolean; onTurn: () => void }) {
  return (
    <Chip
      variant={on ? 'Success' : 'Surface'}
      radii="Pill"
      outlined
      aria-pressed={on}
      before={on && <Icon size="100" src={Icons.Check} />}
      onClick={onTurn}
    >
      <Text size="T200">{children}</Text>
    </Chip>
  );
}

/**
 * Every filter of a search, read from and written to its address: what is on,
 * with its picture and a cross, before the chip that adds more of its kind,
 * in the order of the search bar's menu.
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
  const picked = useMemo(() => {
    const value = params.get('rooms');
    return value ? decodeSearchParamValueArray(value).filter((r) => roomList.includes(r)) : [];
  }, [params, roomList]);
  const searched = picked.length > 0 ? picked : roomList;
  const rooms = useRooms();
  const personOf = usePeopleNamed(filters, searched);
  // The dates shown and entered are the chosen zone's.
  const timeZone = useTimeZone();
  const [dateFormat] = useSetting('dateFormat');
  const [hour24] = useSetting('clock24');

  const set = (key: string, value?: string) => onChange(withParam(params, key, value));
  const global = params.get('global') === 'true';
  const setGlobal = (on: boolean) =>
    onChange(withParam(withParam(params, 'rooms'), 'global', on ? 'true' : undefined));

  const people = (key: string, chosen: string[] = []) =>
    chosen.map(personOf).map((person) => (
      <Chosen
        key={`${key} ${person.userId}`}
        title={person.userId}
        userId={person.shared ? person.userId : undefined}
        picture={<PersonPicture person={person} size={SMALL} />}
        onOff={() => set(key, listParam(toggled(chosen, person.userId)))}
      >
        {person.name}
      </Chosen>
    ));
  const reactions = filters.reactions?.predicates ?? [];
  const date = (
    title: string,
    key: 'afterTs' | 'beforeTs',
    limits: { min?: string; max?: string }
  ) => {
    const ts = filters[key];
    if (ts !== undefined) {
      return (
        <Chosen onOff={() => set(key)}>
          {`${title}: ${timeDateAndTime(ts, dateFormat, hour24, timeZone)}`}
        </Chosen>
      );
    }
    return (
      <DatePicker
        title={title}
        {...limits}
        onChange={(value) => set(key, timeParam(value, timeZone))}
      />
    );
  };

  return (
    <div>
      <Text as="h2" size="L400" style={{ paddingBottom: 4 }}>
        Filter
      </Text>
      <div className={css.ChipsBar}>
        <div className={css.Chips}>
          <Switch on={!global} onTurn={() => setGlobal(false)}>
            {defaultRoomsFilterName}
          </Switch>
          <Switch on={global} onTurn={() => setGlobal(true)}>
            {FILTER_NAMES.global}
          </Switch>
          {people('senders', filters.senders)}
          <FromPicker
            scope={searched}
            chosen={filters.senders}
            onChange={(next) => set('senders', listParam(next))}
          />
          {people('mentions', filters.mentionedUserIds)}
          <MentionPicker
            scope={searched}
            chosen={filters.mentionedUserIds}
            onChange={(next) => set('mentions', listParam(next))}
          />
          <Switch
            on={!!filters.mentionedUser}
            onTurn={() => set('mentionedUser', filters.mentionedUser ? undefined : 'true')}
          >
            {FILTER_NAMES.mentionedUser}
          </Switch>
          <Switch
            on={!!filters.mentionedRoom}
            onTurn={() => set('mentionedRoom', filters.mentionedRoom ? undefined : 'true')}
          >
            {FILTER_NAMES.mentionedRoom}
          </Switch>
          {HAS_OPTIONS.filter(({ key }) => filters.hasTypes?.includes(key)).map(
            ({ key, label }) => (
              <Chosen key={key} onOff={() => set('has', listParam(toggled(filters.hasTypes, key)))}>
                {label}
              </Chosen>
            )
          )}
          <KindPicker chosen={filters.hasTypes} onChange={(next) => set('has', listParam(next))} />
          {filters.domains?.map((site) => (
            <Chosen
              key={site}
              onOff={() => set('domains', listParam(toggled(filters.domains, site)))}
            >
              {site}
            </Chosen>
          ))}
          <SitePicker
            scope={searched}
            chosen={filters.domains}
            onChange={(next) => set('domains', listParam(next))}
          />
          {reactions.map((predicate) => {
            const key = reactionFilterKey(predicate);
            const by = predicate.sender ? personOf(predicate.sender) : undefined;
            const emoji = predicate.reactions ?? [];
            const rest = reactions.filter((one) => reactionFilterKey(one) !== key);
            return (
              <Chosen
                key={key}
                userId={by?.shared ? by.userId : undefined}
                title={[...emoji.map((one) => `:${one.shortcode ?? ''}:`), by?.userId]
                  .filter(Boolean)
                  .join(' ')}
                picture={
                  emoji.length > 0
                    ? emoji
                        .slice(0, MOST_EMOJI)
                        .map((one) => <EmojiPicture key={one.canonicalKey} emoji={one} size={18} />)
                    : by && <PersonPicture person={by} size={SMALL} />
                }
                onOff={() => set('reactions', stringifyReactionSearchParam({ predicates: rest }))}
              >
                {`${emoji.length > 0 ? '' : 'Any emoji '}by ${by ? by.name : 'anyone'}`}
              </Chosen>
            );
          })}
          <ReactionPicker
            scope={searched}
            filters={filters.reactions}
            onChange={(next) => set('reactions', stringifyReactionSearchParam(next))}
          />
          {picked.map((roomId) => {
            const room = rooms.get(roomId);
            return (
              room && (
                <Chosen
                  key={roomId}
                  picture={<RoomPicture room={room} size={SMALL} />}
                  onOff={() => set('rooms', listParam(toggled(picked, roomId)))}
                >
                  {room.name}
                </Chosen>
              )
            );
          })}
          <RoomsPicker
            offered={roomList}
            chosen={picked}
            onChange={(next) => set('rooms', listParam(next))}
          />
          {date(FILTER_NAMES.after, 'afterTs', {
            max: formatDateTimeLocal(filters.beforeTs, timeZone),
          })}
          {date(FILTER_NAMES.before, 'beforeTs', {
            min: formatDateTimeLocal(filters.afterTs, timeZone),
          })}
        </div>
        {showOrder && (
          <OrderButton
            order={params.get('order') ?? undefined}
            onChange={(order) => set('order', order)}
            allowOldest={allowOldest}
            rankNote={rankNote}
            oldestNote={oldestNote}
          />
        )}
      </div>
    </div>
  );
}
