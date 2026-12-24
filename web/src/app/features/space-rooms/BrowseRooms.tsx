import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAtom } from 'jotai';
import classNames from 'classnames';
import { Box, Button, Icon, IconButton, Icons, Line, Scroll, Text } from 'folds';
import { useAccount } from '../../../backend/hooks';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSetting } from '../../state/preferences';
import { focusLost } from '../../utils/dom';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { useClosedLobbyCategoriesAtom } from '../../state/hooks/closedLobbyCategories';
import { makeLobbyCategoryId } from '../../state/closedLobbyCategories';
import { useOpenCreateBox } from '../../state/createBox';
import { Page, PageHeader } from '../../components/page';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { WhosePage } from '../../components/whose-page';
import { InvitePeople } from '../invite-people';
import { LeavePrompt } from '../../components/leave-prompt';
import { AddExistingModal } from '../add-existing';
import { MembersDrawer } from '../room/MembersDrawer';
import { LeftOversOfSpaces } from '../create/LeftOverNotice';
import { Act, Segments } from '../preferences/controls';
import { useOpenSettings } from '../preferences/useSettingsPlace';
import * as frame from '../preferences/frame.css';
import * as rows from '../preferences/rows.css';
import { BrowseRoomsIcon } from './BrowseRoomsIcon';
import { GroupSection } from './GroupSection';
import { Option, OptionGroup, OptionLine, OptionsButton } from './Options';
import { SpaceHead } from './SpaceHead';
import type { Move } from './arrange';
import { PageActs, PageActsProvider } from './pageActs';
import { useDragging } from './useDragging';
import { useSidebarPlace } from './useSidebarPlace';
import { useSpacePage } from './useSpacePage';
import { GroupView, notJoinedCount, roomCount, search } from './view';
import * as css from './page.css';

/** From this many rooms on there is a field to find one. */
const MANY_ROOMS = 8;

/** How far down the page was, by its history entry: Back returns to that. */
const scrolledTo = new Map<string, number>();

function FindField({
  name,
  query,
  onQuery,
}: {
  name: string;
  query: string;
  onQuery: (query: string) => void;
}) {
  const words = `Find a room in ${name}`;
  return (
    <div className={css.Find}>
      <Icon src={Icons.Search} size="100" style={{ opacity: 0.7 }} />
      <input
        className={css.FindInput}
        value={query}
        placeholder={words}
        aria-label={words}
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        onChange={(evt) => onQuery(evt.target.value)}
        onKeyDown={(evt) => {
          if (evt.key !== 'Escape' || !query || evt.nativeEvent.isComposing) return;
          evt.stopPropagation();
          onQuery('');
        }}
      />
      {query && (
        <IconButton
          size="300"
          radii="300"
          variant="SurfaceVariant"
          fill="None"
          onClick={() => onQuery('')}
          aria-label="Clear the search"
        >
          <Icon src={Icons.Cross} size="100" />
        </IconButton>
      )}
    </div>
  );
}

/** What holds "Arrange" or "Done", and the three dots, which begin it too. */
const ARRANGING = '[data-arrange-act]';
const OPTIONS = '[aria-label="More options"]';

/** "Not joined 7", where the page is too narrow for both choices side by side. */
function NotJoinedFilter({
  count,
  on,
  onChange,
}: {
  count: number;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <Button
      size="300"
      radii="400"
      variant={on ? 'Primary' : 'Secondary'}
      fill={on ? 'Solid' : 'Soft'}
      aria-pressed={on}
      onClick={() => onChange(!on)}
    >
      <Text size="B300">Not joined {count}</Text>
    </Button>
  );
}

function NoRooms({ spaceId, may }: { spaceId: string; may: boolean }) {
  const create = useOpenCreateBox();
  const [adding, setAdding] = useState(false);
  return (
    <div className={css.Empty} data-empty-space>
      <Text size="H5">No rooms yet</Text>
      {may && (
        <div className={classNames(css.EmptyActs, css.Reach)}>
          <Act tone="Primary" icon={Icons.Plus} onClick={() => create({ kind: 'room', spaceId })}>
            Create a room
          </Act>
          <Act icon={Icons.Hash} onClick={() => setAdding(true)}>
            Add an existing room
          </Act>
        </div>
      )}
      {adding && <AddExistingModal parentId={spaceId} requestClose={() => setAdding(false)} />}
    </div>
  );
}

function NothingFound({ everywhere }: { everywhere: boolean }) {
  return (
    <div className={css.Empty} role="status">
      <Text size="H5">{everywhere ? 'You are in every room here' : 'No rooms found'}</Text>
    </div>
  );
}

/** What an arrow did, in words, for a screen reader. */
const placeWords = (groups: readonly GroupView[], move: Move): string => {
  if (move.group) {
    const at = groups.findIndex(({ spaceId }) => spaceId === move.roomId);
    return `${groups[at]?.space.name}: group ${at} of ${groups.length - 1}`;
  }
  const group = groups.find(({ spaceId }) => spaceId === move.to);
  const at = group?.rooms.findIndex(({ roomId }) => roomId === move.roomId) ?? -1;
  if (!group || at < 0) return '';
  const name = group.top ? 'Rooms' : group.space.name;
  return `${group.rooms[at].name}: ${at + 1} of ${group.rooms.length} in ${name}`;
};

function BrowseRoomsPage({ spaceId }: { spaceId: string }) {
  const screen = useScreenSizeContext();
  const phone = screen === ScreenSize.Mobile;
  const desktop = screen === ScreenSize.Desktop;
  const { key } = useLocation();
  const openNav = useSetMobileNavOpen();
  const openSettings = useOpenSettings();
  const { navigateRoom } = useRoomNavigate();
  const { space, groups, may, mayInvite, mayArrange, retry, arranging, acts } =
    useSpacePage(spaceId);
  const sidebar = useSidebarPlace();

  const [query, setQuery] = useState('');
  const [notJoined, setNotJoined] = useState(false);
  const [prompt, setPrompt] = useState<'invite' | 'leave'>();
  const [membersBeside, setMembersBeside] = useSetting('memberColumn');
  const [membersOver, setMembersOver] = useState(false);
  const [folded, setFolded] = useAtom(useClosedLobbyCategoriesAtom());

  const scroll = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const entry = useRef(key);
  entry.current = key;
  useLayoutEffect(() => {
    const at = scrolledTo.get(entry.current);
    if (at && scroll.current) scroll.current.scrollTop = at;
  }, []);

  // An arrow that was pressed keeps the focus wherever its row went, and what
  // it did is said.
  const pressed = useRef<{ move: Move; down: boolean }>(undefined);
  const lastArrow = useRef<string>(undefined);
  const [said, setSaid] = useState('');
  // Whoever went on to something else does not get the focus back at it.
  useEffect(() => {
    const wentOn = ({ type, target }: Event) => {
      const arrow = target instanceof Element && target.closest('[data-arrow]');
      const name = arrow && CSS.escape(arrow.getAttribute('data-arrow') ?? '');
      if (type === 'pointerdown' || name !== lastArrow.current) lastArrow.current = undefined;
    };
    document.addEventListener('pointerdown', wentOn, true);
    document.addEventListener('focusin', wentOn, true);
    return () => {
      document.removeEventListener('pointerdown', wentOn, true);
      document.removeEventListener('focusin', wentOn, true);
    };
  }, []);
  useLayoutEffect(() => {
    const last = pressed.current;
    if (!scroll.current) return;
    if (!last) {
      // A move that was refused takes its row back to where it was.
      if (!lastArrow.current || !focusLost()) return;
      scroll.current
        .querySelector<HTMLElement>(`[data-arrow="${lastArrow.current}"]`)
        ?.focus({ preventScroll: true });
      return;
    }
    pressed.current = undefined;
    const name = CSS.escape(`${last.move.roomId} ${last.down ? 'down' : 'up'}`);
    lastArrow.current = name;
    // A room can stand in several groups: the one it was put into.
    const arrow =
      scroll.current.querySelector<HTMLElement>(
        `[data-group="${CSS.escape(last.move.to)}"] [data-row] [data-arrow="${name}"]`
      ) ?? scroll.current.querySelector<HTMLElement>(`[data-arrow="${name}"]`);
    arrow?.focus({ preventScroll: true });
    arrow?.scrollIntoView({ block: 'nearest' });
    setSaid(placeWords(groups, last.move));
  }, [groups]);

  const { move, step, on, hold, mayLeave } = arranging;
  // "Arrange" and "Done" go away as they are pressed, and hand the focus on.
  const wasOn = useRef(on);
  useLayoutEffect(() => {
    if (wasOn.current === on) return;
    wasOn.current = on;
    lastArrow.current = undefined;
    if (!focusLost()) return;
    const page = scroll.current?.closest('[data-testid="browse-rooms"]');
    const buttons = page?.querySelectorAll<HTMLElement>(`${ARRANGING} button, ${OPTIONS}`);
    const shows = Array.from(buttons ?? []).filter((one) => one.getClientRects().length > 0);
    // The three dots, where they alone lead to it.
    const next = shows.find((one) => one.matches(`${ARRANGING} *`)) ?? shows[0];
    next?.focus({ preventScroll: true });
  }, [on]);
  const dragging = useDragging({ scroll, mayLeave, onHold: hold, onDrop: move });
  const { grab } = dragging;
  const open = useCallback((roomId: string) => navigateRoom(roomId), [navigateRoom]);
  // Outside of arranging nothing asks for a step: the rows stay as they are.
  const stepNow = on ? step : undefined;
  const pageActs = useMemo<PageActs>(
    () => ({
      ...acts,
      spaceId,
      open,
      grab,
      step: stepNow ?? (() => undefined),
      move: (next, down) => {
        if (move(next)) pressed.current = { move: next, down };
      },
    }),
    [acts, spaceId, open, grab, stepNow, move]
  );

  const shown = useMemo(
    () => search(groups, { query: on ? '' : query, notJoined: notJoined && !on }),
    [groups, query, notJoined, on]
  );
  const names = useMemo(
    () => new Map(groups.map((group) => [group.spaceId, group.space.name])),
    [groups]
  );
  if (!space) return null;

  const { name } = space;
  const missing = notJoinedCount(groups);
  const known =
    groups.every(({ counted }) => counted) && groups.every((group) => group.problem === undefined);
  const filtered = notJoined || (known && missing > 0);
  const searching = !on && (query.trim() !== '' || notJoined);
  const findable = roomCount(groups) >= MANY_ROOMS || query !== '';
  // The first heading stays while something is looked for: the filter is there.
  const sections =
    searching && !shown.some(({ group }) => group.top)
      ? [{ group: groups[0], rooms: [] }, ...shown]
      : shown;
  const nothing = searching && shown.length === 0;
  const noRooms = groups.length === 1 && !searching && known;

  const start = () => {
    setQuery('');
    setNotJoined(false);
    arranging.start();
    scroll.current?.scrollTo({ top: 0 });
  };
  const showMembers = () => (desktop ? setMembersBeside(true) : setMembersOver(true));
  const done = (
    <Act tone="Primary" busy={arranging.leaving} onClick={arranging.finish}>
      Done
    </Act>
  );
  const foldOf = (id: string) => makeLobbyCategoryId(spaceId, id);

  return (
    <PageActsProvider value={pageActs}>
      <Page className={rows.Fill} data-testid="browse-rooms">
        <PageHeader className={phone ? css.TopPhone : rows.Top}>
          <div className={frame.Header}>
            {phone ? (
              <IconButton
                variant="Surface"
                fill="None"
                onClick={() => openNav(true)}
                aria-label="Back to the room list"
              >
                <Icon src={Icons.ArrowLeft} />
              </IconButton>
            ) : (
              <Icon className={css.PageIcon} src={BrowseRoomsIcon} size="200" />
            )}
            <div className={css.PageName}>
              <Text as="h1" size={phone ? 'H4' : 'H3'} truncate>
                Browse Rooms
              </Text>
            </div>
            <WhosePage phone={phone} />
            <span
              className={classNames(css.OnlyCompact, css.Reach)}
              data-arrange-act={on || undefined}
            >
              {on
                ? done
                : mayInvite && (
                    <IconButton
                      variant="Surface"
                      fill="None"
                      aria-label="Invite people"
                      onClick={() => setPrompt('invite')}
                    >
                      <Icon src={Icons.UserPlus} />
                    </IconButton>
                  )}
            </span>
            {desktop && (
              <IconButton
                variant="Surface"
                fill={membersBeside ? 'Soft' : 'None'}
                aria-label="Members"
                aria-pressed={membersBeside}
                data-members-toggle
                title={membersBeside ? 'Hide members' : 'Show members'}
                onClick={() => setMembersBeside(!membersBeside)}
              >
                <Icon src={Icons.User} filled={membersBeside} />
              </IconButton>
            )}
            <OptionsButton label="More options" size="large">
              {(then) => (
                <>
                  <OptionGroup>
                    {mayArrange && !on && (
                      <Option icon={Icons.Sort} onClick={then(start)}>
                        Arrange rooms
                      </Option>
                    )}
                    <Option
                      icon={Icons.Setting}
                      onClick={then(() => openSettings({ room: spaceId }))}
                    >
                      Space settings
                    </Option>
                  </OptionGroup>
                  <OptionLine />
                  <OptionGroup>
                    <Option
                      critical
                      icon={Icons.ArrowGoLeft}
                      onClick={then(() => setPrompt('leave'))}
                    >
                      Leave space
                    </Option>
                  </OptionGroup>
                </>
              )}
            </OptionsButton>
          </div>
        </PageHeader>
        <Box grow="Yes" style={{ minHeight: 0, position: 'relative' }}>
          <ScrollTopContainer scrollRef={scroll} anchorRef={top}>
            <IconButton
              onClick={() => scroll.current?.scrollTo({ top: 0 })}
              variant="SurfaceVariant"
              radii="Pill"
              outlined
              size="300"
              aria-label="Back to the top"
            >
              <Icon src={Icons.ChevronTop} size="300" />
            </IconButton>
          </ScrollTopContainer>
          <Scroll
            ref={scroll}
            hideTrack
            visibility="Hover"
            data-page-scroll
            onScroll={(evt) => {
              if (evt.target === evt.currentTarget) {
                scrolledTo.set(entry.current, evt.currentTarget.scrollTop);
              }
            }}
          >
            <div className={css.Body}>
              <div ref={top} />
              <SpaceHead
                space={space}
                phone={phone}
                arranging={on}
                onMembers={showMembers}
                onInvite={mayInvite ? () => setPrompt('invite') : undefined}
              />
              {on ? (
                <div className={classNames(css.Notice, css.Reach)}>
                  <Icon src={Icons.Sort} size="100" />
                  <Text className={rows.NoticeText} size="T300">
                    Everyone in {name} sees the new order.
                  </Text>
                  <span className={css.OnlyRoomy} data-arrange-act>
                    {done}
                  </span>
                </div>
              ) : (
                <div className={classNames(css.Tools, css.Reach)} data-tools={findable}>
                  {findable && <FindField name={name} query={query} onQuery={setQuery} />}
                  <span className={css.OnlyRoomy}>
                    {filtered && (
                      <Segments
                        label="Which rooms show"
                        value={notJoined ? 'not' : 'all'}
                        options={[
                          { value: 'all', label: 'All' },
                          { value: 'not', label: `Not joined ${missing}` },
                        ]}
                        onChange={(value) => setNotJoined(value === 'not')}
                      />
                    )}
                    {!findable && <span className={css.Grow} />}
                    {mayArrange && (
                      <span data-arrange-act>
                        <Act icon={Icons.Sort} onClick={start}>
                          Arrange
                        </Act>
                      </span>
                    )}
                  </span>
                </div>
              )}
              {arranging.problem && (
                <div className={css.NoticeAbove} role="alert" data-move-problem>
                  <Icon src={Icons.Warning} size="100" />
                  <Text className={rows.NoticeText} size="T300">
                    {arranging.problem}
                  </Text>
                </div>
              )}
              <LeftOversOfSpaces spaces={names} />
              <div className={css.Groups}>
                {sections.map((section) => {
                  const { group } = section;
                  const id = group.spaceId;
                  return (
                    <GroupSection
                      key={id}
                      shown={section}
                      arranging={on}
                      phone={phone}
                      folded={!searching && folded.has(foldOf(id))}
                      onFold={() =>
                        setFolded({
                          type: folded.has(foldOf(id)) ? 'DELETE' : 'PUT',
                          categoryId: foldOf(id),
                        })
                      }
                      onRetry={retry}
                      may={may(id)}
                      mayAbove={!group.top && may(group.space.parentId)}
                      held={dragging.held}
                      sidebar={{ has: sidebar.has(id), put: (inside) => sidebar.put(id, inside) }}
                      extra={
                        group.top && filtered ? (
                          <span className={css.OnlyCompact}>
                            <NotJoinedFilter
                              count={missing}
                              on={notJoined}
                              onChange={setNotJoined}
                            />
                          </span>
                        ) : undefined
                      }
                      empty={
                        (nothing && <NothingFound everywhere={notJoined && !query.trim()} />) ||
                        (noRooms && !on && <NoRooms spaceId={id} may={may(id)} />)
                      }
                    />
                  );
                })}
                <div
                  ref={dragging.line}
                  className={css.DropLine}
                  hidden={!dragging.held}
                  data-drop-line
                />
              </div>
              <span className={css.Spoken} role="status" aria-live="polite">
                {on ? said : ''}
              </span>
            </div>
          </Scroll>
        </Box>
      </Page>
      {!desktop && (
        <DrawerOrModal
          open={membersOver}
          scope="room-members"
          label="Members"
          mobilePresentation="fullscreen"
          requestClose={() => setMembersOver(false)}
        >
          <MembersDrawer roomId={spaceId} onClose={() => setMembersOver(false)} fill />
        </DrawerOrModal>
      )}
      {prompt === 'invite' && (
        <InvitePeople roomId={spaceId} requestClose={() => setPrompt(undefined)} />
      )}
      {prompt === 'leave' && (
        <LeavePrompt
          roomId={spaceId}
          onDone={() => setPrompt(undefined)}
          onCancel={() => setPrompt(undefined)}
        />
      )}
    </PageActsProvider>
  );
}

/** The space's members beside its page in a wide window; a list that is open stays from space to space. */
function MembersBeside({ spaceId }: { spaceId: string }) {
  const desktop = useScreenSizeContext() === ScreenSize.Desktop;
  const [open, setOpen] = useSetting('memberColumn');
  const known = useRoomSummary(spaceId) !== undefined;
  if (!desktop || !open || !known) return null;
  const close = () => {
    // The list goes with its button: the focus goes to the one that opens it.
    document.querySelector<HTMLElement>('[data-members-toggle]')?.focus({ preventScroll: true });
    setOpen(false);
  };
  return (
    <>
      <Line variant="Background" direction="Vertical" size="300" />
      <PanelErrorBoundary label="Member list" resetKeys={[spaceId]}>
        <MembersDrawer roomId={spaceId} onClose={close} />
      </PanelErrorBoundary>
    </>
  );
}

/** The page of a space: what it is, and every room in it, joined or not. */
export function BrowseRooms({ spaceId }: { spaceId: string }) {
  const account = useAccount();
  // Another space, or another account, starts anew: nothing looked for, no
  // filter, not arranging.
  return (
    <>
      <BrowseRoomsPage key={`${account} ${spaceId}`} spaceId={spaceId} />
      <MembersBeside key={account} spaceId={spaceId} />
    </>
  );
}
