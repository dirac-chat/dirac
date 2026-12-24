import React, { ReactNode, RefObject, useEffect, useRef } from 'react';
import { Icon, Icons, Spinner, Text } from 'folds';
import { Announced } from '../../components/Announced';
import { useClientConfig } from '../../hooks/useClientConfig';
import { ListedRoom, Listing, countOf, countWords, matchesAsked } from './listing';
import { Failed, WaitingRows } from './parts';
import { Asked, Kind, Place, placeId } from './place';
import { reasonOf } from '../../utils/reasonOf';
import { RoomAddress } from './roomAddress';
import { RoomRow } from './RoomRow';
import { Joins } from './useJoins';
import { useListing } from './useListing';
import { useSummaries } from './useSummaries';
import * as css from './explore.css';

/** How far from its end the list reads on. */
const NEAR_PX = 400;

const KINDS: Array<[Kind, string]> = [
  [undefined, 'All'],
  ['rooms', 'Rooms'],
  ['spaces', 'Spaces'],
];

function Tools({
  kind,
  onKind,
  children,
}: {
  kind: Kind;
  onKind: (kind: Kind) => void;
  /** How many there are, unless there are none. */
  children?: string;
}) {
  return (
    <div className={css.Tools}>
      <div role="group" aria-label="Show" className={css.Kinds}>
        {KINDS.map(([one, words]) => (
          <button
            key={words}
            type="button"
            className={css.KindOne}
            aria-pressed={one === kind}
            onClick={() => one !== kind && onKind(one)}
          >
            <Text as="span" size="T300" className={css.KindName}>
              {words}
            </Text>
          </button>
        ))}
      </div>
      <Text as="span" size="T200" className={css.Number} role="status" data-count>
        {children}
      </Text>
    </div>
  );
}

/** A screen reader says it: it stands there empty while there is something. */
function Nothing({ children }: { children?: string | false }) {
  return (
    <Announced>
      {children && (
        <Text size="T400" className={css.Alone}>
          {children}
        </Text>
      )}
    </Announced>
  );
}

/**
 * Under the list: reads the next page once this comes near, and says so when
 * that failed.
 */
function ListEnd({
  scrollRef,
  listing,
  readMore,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  listing: Listing;
  readMore: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const { more } = listing;
  const problem = more?.problem;
  const idle = more === undefined;

  useEffect(() => {
    const view = scrollRef.current;
    if (!view || !idle) return undefined;
    const look = () => {
      const top = end.current?.getBoundingClientRect().top;
      if (top !== undefined && top < view.getBoundingClientRect().bottom + NEAR_PX) readMore();
    };
    look();
    view.addEventListener('scroll', look, { passive: true });
    const observer = new ResizeObserver(look);
    observer.observe(view);
    return () => {
      view.removeEventListener('scroll', look);
      observer.disconnect();
    };
  }, [scrollRef, idle, readMore, listing]);

  return (
    <div ref={end} data-list-end>
      {problem === undefined ? (
        <div className={css.End}>
          <Spinner size="400" variant="Secondary" aria-label="Loading more rooms" />
        </div>
      ) : (
        <Failed onRetry={readMore}>{problem}</Failed>
      )}
    </div>
  );
}

type ListsProps = {
  asked: Asked;
  joins: Joins;
  onKind: (kind: Kind) => void;
};

/** What a server lists, or a network behind it. */
export function ServerRooms({
  place,
  asked,
  joins,
  onKind,
  scrollRef,
  own,
  suggestions,
}: ListsProps & {
  place: Exclude<Place, { suggested: true }>;
  scrollRef: RefObject<HTMLElement | null>;
  /** Whether it is the list of the account's own server. */
  own: boolean;
  /** The way to the suggestions, when there are any. */
  suggestions?: ReactNode;
}) {
  const { data, error, refreshing, refetch, readMore } = useListing(place, asked);
  // Another search of the same server starts from the list that is there.
  const last = useRef<{ place: string; asked: Asked; listing: Listing }>(undefined);
  const id = placeId(place);
  if (data) last.current = { place: id, asked, listing: data };
  const shown = last.current?.place === id ? last.current : undefined;
  const dim = shown !== undefined && !data;

  const { rooms = [], next } = shown?.listing ?? {};
  const few = own && !asked.term && !asked.kind && data && next === undefined && rooms.length < 4;
  const nothing = asked.kind === 'spaces' ? 'No public spaces' : 'No public rooms';
  return (
    <>
      <Tools kind={asked.kind} onKind={onKind}>
        {shown && rooms.length > 0
          ? countWords(countOf(shown.listing), shown.asked, rooms)
          : undefined}
      </Tools>
      {error !== undefined && (
        <Failed busy={refreshing} onRetry={refetch}>
          This server did not give its list. {reasonOf(error)}
        </Failed>
      )}
      {!shown && error === undefined && <WaitingRows />}
      <Nothing>
        {data && rooms.length === 0 && next === undefined
          ? (asked.term && 'No rooms found') || nothing
          : undefined}
      </Nothing>
      {rooms.length > 0 && (
        <ul className={css.List} data-dim={dim} aria-busy={dim || undefined}>
          {rooms.map((room) => {
            // A server that only collects lists is not in the room itself:
            // the room's address leads to one that is.
            const address = room.alias ?? room.roomId ?? '';
            return (
              <RoomRow
                key={room.roomId}
                room={room}
                address={address}
                via={room.alias ? undefined : place.server}
                joining={joins.of(address)}
                join={joins.join}
                done={joins.done}
              />
            );
          })}
        </ul>
      )}
      {data && next !== undefined && (
        <ListEnd scrollRef={scrollRef} listing={data} readMore={readMore} />
      )}
      {few && suggestions}
    </>
  );
}

/** A room of which only the address is known. */
const unknownRoom = (address: string, space = false): ListedRoom =>
  address.startsWith('!') ? { roomId: address, space } : { alias: address, space };

const NO_VIA: string[] = [];

/** The rooms the app's configuration names, searched on the device. */
export function SuggestedRooms({ asked, joins, onKind }: ListsProps) {
  const { spaces = [], rooms = [] } = useClientConfig().featuredCommunities ?? {};
  const named = [...new Set([...spaces, ...rooms])];
  const summaries = useSummaries(named.map((address) => ({ address, via: NO_VIA })));
  const all = named.map((address, index) => ({
    address,
    room: summaries[index] ?? unknownRoom(address, spaces.includes(address)),
  }));
  const found = all.filter(({ room }) => matchesAsked(room, asked));
  return (
    <>
      <Tools kind={asked.kind} onKind={onKind}>
        {found.length > 0
          ? countWords(
              found.length,
              asked,
              found.map(({ room }) => room)
            )
          : undefined}
      </Tools>
      <Nothing>{found.length === 0 && 'No rooms found'}</Nothing>
      <ul className={css.List}>
        {found.map(({ address, room }) => (
          <RoomRow
            key={address}
            room={room}
            address={address}
            joining={joins.of(address)}
            join={joins.join}
            done={joins.done}
          />
        ))}
      </ul>
    </>
  );
}

/** The one room of an address. */
export function RoomAt({ target, joins }: { target: RoomAddress; joins: Joins }) {
  const { address, via } = target;
  const [summary] = useSummaries([target]);
  return (
    <ul className={css.List} data-room-at>
      <RoomRow
        key={address}
        room={summary ?? unknownRoom(address)}
        address={address}
        via={via.join(' ')}
        joining={joins.of(address)}
        join={joins.join}
        done={joins.done}
      />
    </ul>
  );
}

/** Leads from a server that lists next to nothing to the suggestions. */
export function SuggestionsRow({ name, onOpen }: { name: string; onOpen: () => void }) {
  return (
    <div className={css.Row} data-opens data-suggestions>
      <span className={css.Lamp}>
        <Icon src={Icons.Bulb} size="200" />
      </span>
      <div className={css.RowText}>
        <button type="button" className={css.RowOpen} onClick={onOpen}>
          {name}
        </button>
      </div>
      <Icon src={Icons.ChevronRight} size="100" />
    </div>
  );
}
