import React, { KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import {
  Button,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Scroll,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  config,
} from 'folds';
import { Announced } from '../../components/Announced';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { useDepartedMembers } from '../../hooks/useDepartedMembers';
import { useMembers, useMembersKnown } from '../../hooks/useMembers';
import { useGetPowerTag } from '../../hooks/usePowerTags';
import { levelsOf, usePrivilegedCreators, useRoomDetails } from '../../hooks/useRoomDetails';
import { useRoomSummary } from '../../hooks/useRooms';
import { millify } from '../../plugins/millify';
import { useSetting } from '../../state/preferences';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { RunsOn } from '../../styles/RunsOn.css';
import { TouchReach } from '../../styles/TouchReach.css';
import { takeEscape } from '../../utils/escapeTaken';
import { belongsToComposing } from '../../utils/keyboard';
import { ChoiceButton } from './member-list/ChoiceButton';
import { MemberRows } from './member-list/MemberRows';
import { useLookedAt } from './member-list/useLookedAt';
import { NameSearch, useNameSearch } from './member-list/useNameSearch';
import { usePresenceGroups } from './member-list/usePresenceGroups';
import { MEMBER_FILTERS, MEMBER_ORDERS, memberListItems } from './memberList';
import * as css from './MembersDrawer.css';

/** How many have joined, as the list's heading; without a number while none is known. */
function MemberCount({ roomId, className }: { roomId: string; className?: string }) {
  const details = useRoomDetails(roomId);
  const known = useRoomSummary(roomId)?.joinedCount;
  const count = details?.summary.joinedCount ?? known;
  const noun = count === 1 ? 'Member' : 'Members';
  return (
    <Text
      as="h2"
      size="H5"
      className={className}
      title={count ? `${count} ${noun}` : undefined}
      truncate
    >
      {count ? `${millify(count)} ${noun}` : noun}
    </Text>
  );
}

function Bar({ roomId, onClose }: { roomId: string; onClose: () => void }) {
  return (
    <Header className={css.Bar} variant="Background" size="600">
      <MemberCount roomId={roomId} className={css.BarTitle} />
      <TooltipProvider
        position="Bottom"
        align="End"
        offset={4}
        tooltip={
          <Tooltip>
            <Text>Close</Text>
          </Tooltip>
        }
      >
        {(hinted) => (
          <IconButton
            ref={hinted}
            variant="Background"
            aria-label="Close members"
            onClick={onClose}
          >
            <Icon src={Icons.Cross} />
          </IconButton>
        )}
      </TooltipProvider>
    </Header>
  );
}

/** The field a member is looked for in; `onLeave` where it stands in another's place. */
function NameField({ search, onLeave }: { search: NameSearch; onLeave?: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const { text, type, clear, found } = search;
  const handleKeyDown = (evt: KeyboardEvent) => {
    if (evt.key !== 'Escape' || !onLeave || belongsToComposing(evt.nativeEvent)) return;
    evt.preventDefault();
    // Else the room takes it too, and the focus with it.
    evt.stopPropagation();
    takeEscape(evt.nativeEvent);
    onLeave();
  };
  const words = found && `${found.length || 'No'} ${found.length === 1 ? 'Result' : 'Results'}`;

  return (
    <Input
      ref={field}
      id="members-drawer-search"
      name="members-drawer-search"
      autoComplete="off"
      autoFocus={!!onLeave}
      placeholder="Type name..."
      variant="Surface"
      size="400"
      radii="400"
      style={{ paddingRight: config.space.S200 }}
      value={text}
      onChange={(evt) => type(evt.currentTarget.value)}
      onKeyDown={handleKeyDown}
      before={<Icon size="50" src={Icons.Search} />}
      after={
        <>
          <Announced>
            {found && (
              <Chip
                type="button"
                variant={found.length > 0 ? 'Success' : 'Critical'}
                size="400"
                radii="Pill"
                className={found.length > 0 ? css.Some : css.None}
                after={<Icon size="50" src={Icons.Cross} />}
                onClick={() => {
                  clear();
                  field.current?.focus();
                }}
              >
                <Text size="B300">{words}</Text>
              </Chip>
            )}
          </Announced>
          {!found && onLeave && (
            <IconButton
              type="button"
              size="300"
              radii="300"
              variant="Surface"
              aria-label="Show the member count"
              onClick={onLeave}
            >
              <Icon size="50" src={Icons.Cross} />
            </IconButton>
          )}
        </>
      }
    />
  );
}

/** The count with the way to the field, which takes its place while somebody is looked for. */
function CountOrField({ roomId, search }: { roomId: string; search: NameSearch }) {
  const [finding, setFinding] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const left = useRef(false);
  useLayoutEffect(() => {
    if (finding || !left.current) return;
    left.current = false;
    // The list stays as it is scrolled.
    opener.current?.focus({ preventScroll: true });
  }, [finding]);

  if (finding) {
    return (
      <NameField
        search={search}
        onLeave={() => {
          left.current = true;
          search.clear();
          setFinding(false);
        }}
      />
    );
  }
  return (
    <div className={css.Count}>
      <MemberCount roomId={roomId} />
      <IconButton
        ref={opener}
        className={TouchReach}
        size="300"
        radii="300"
        variant="Background"
        aria-label="Find a member"
        onClick={() => setFinding(true)}
      >
        <Icon size="100" src={Icons.Search} />
      </IconButton>
    </div>
  );
}

const NOBODY: string[] = [];
const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** The members of one room, from the count or the field down. */
function MembersOf({ roomId, underRoomHeader }: { roomId: string; underRoomHeader?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // The rows are drawn by how high it is, as soon as it is there.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => setScroller(scrollRef.current), []);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [filterAt, setFilterAt] = useState(0);
  const [sortSetting, setSort] = useSetting('memberSort');
  const orderAt = MEMBER_ORDERS[sortSetting] ? sortSetting : 0;
  const filter = MEMBER_FILTERS[filterAt];
  const { compare } = MEMBER_ORDERS[orderAt];

  const details = useRoomDetails(roomId);
  const members = useMembers(roomId);
  const membersKnown = useMembersKnown(roomId);
  const departed = useDepartedMembers(roomId, !!filter.departed);

  const listed = useMemo(
    () => members.filter(filter.matches).sort(compare),
    [members, filter, compare]
  );
  const search = useNameSearch(listed);
  const { found } = search;

  const { held, pointerY } = useLookedAt(scrollRef);
  const [inView, setInView] = useState<string[]>(NOBODY);
  const seeIds = useRef((ids: string[]) =>
    setInView((last) => (sameIds(last, ids) ? last : ids))
  ).current;
  const { presence, groupOf } = usePresenceGroups(roomId, inView, held, filterAt === 0);

  const creators = usePrivilegedCreators(details);
  const getTag = useGetPowerTag(roomId, creators, levelsOf(details));
  const items = useMemo(
    () => memberListItems(found ?? listed, creators, getTag, groupOf, compare),
    [found, listed, creators, getTag, groupOf, compare]
  );

  const mayBeMore =
    !details?.membersLoaded ||
    (members.length === 0 && !membersKnown) ||
    departed.state === 'loading';
  const failed = departed.state === 'failed';
  const nobody = listed.length === 0 && !found && !mayBeMore && !failed;

  const choices = (
    <div className={css.Choices}>
      <ChoiceButton
        label="Filter"
        options={MEMBER_FILTERS}
        chosen={filterAt}
        onChoose={setFilterAt}
        align="Start"
        before={<Icon size="50" src={Icons.Filter} />}
      />
      <ChoiceButton
        label="Sort"
        options={MEMBER_ORDERS}
        chosen={orderAt}
        onChoose={setSort}
        align="End"
        after={<Icon size="50" src={Icons.Sort} />}
      />
    </div>
  );

  return (
    <div className={css.Body}>
      <ScrollTopContainer scrollRef={scrollRef} anchorRef={toolsRef}>
        <IconButton
          variant="Surface"
          radii="Pill"
          size="300"
          outlined
          aria-label="Scroll to Top"
          onClick={() => scrollRef.current?.scrollTo({ top: 0 })}
        >
          <Icon size="300" src={Icons.ChevronTop} />
        </IconButton>
      </ScrollTopContainer>
      <Scroll
        ref={scrollRef}
        className={classNames(css.Scroller, RunsOn)}
        variant="Background"
        size="300"
        visibility="Hover"
        hideTrack
      >
        <div className={css.Contents}>
          <div ref={toolsRef} className={css.Tools}>
            {!underRoomHeader && choices}
            {underRoomHeader ? (
              <CountOrField roomId={roomId} search={search} />
            ) : (
              <NameField search={search} />
            )}
            {underRoomHeader && choices}
          </div>
          <MemberRows
            roomId={roomId}
            items={items}
            picked={`${filterAt} ${orderAt} ${search.query ?? ''}`}
            presence={presence}
            scroller={scroller}
            pointerY={pointerY}
            onInView={seeIds}
          />
          {mayBeMore && (
            <div className={css.Below}>
              <Spinner variant="Secondary" />
            </div>
          )}
          {failed && (
            <div className={css.Below}>
              <Button
                size="300"
                radii="300"
                variant="Secondary"
                fill="Soft"
                onClick={departed.retry}
              >
                <Text size="B300">Could not load more. Try again</Text>
              </Button>
            </div>
          )}
          {nobody && (
            <Text className={css.Nobody} align="Center">
              {`No "${filter.name}" Members`}
            </Text>
          )}
        </div>
      </Scroll>
    </div>
  );
}

type MembersDrawerProps = {
  roomId: string;
  onClose: () => void;
  /** As wide as what it is in, over the room, instead of a column of its own. */
  fill?: boolean;
  /** Beside a room, whose header closes it: it has no bar of its own. */
  underRoomHeader?: boolean;
};

/** Who is in a room or space. */
export function MembersDrawer({ roomId, onClose, fill, underRoomHeader }: MembersDrawerProps) {
  return (
    <div
      className={classNames(css.Column, ContainerColor({ variant: 'Background' }))}
      data-testid="members-drawer"
      data-fill={fill || undefined}
    >
      {!underRoomHeader && <Bar roomId={roomId} onClose={onClose} />}
      {/* Another room starts with everybody, from the top. */}
      <MembersOf key={roomId} roomId={roomId} underRoomHeader={underRoomHeader} />
    </div>
  );
}
