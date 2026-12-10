import React, { FocusEvent, KeyboardEvent, useEffect, useRef, useState } from 'react';
import {
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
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
  FILTERS_PARAM,
  SIDE_PARAM,
  fullPageSearch,
  sideSearchFits,
  useRoomWidth,
  withoutSideSearch,
} from './sideSearch';

/** The kinds of attachment the bar offers to filter by, as the full filters name them. */
const HAS_NAMES: Record<string, string> = { image: 'picture', file: 'file', url: 'link' };
const HAS_CHOICES: Array<[string, string]> = [
  ['image', 'Has a picture'],
  ['file', 'Has a file'],
  ['url', 'Has a link'],
];

type HeaderSearchBarProps = {
  room: RoomSummary;
  direct: boolean;
  /** Focused when it shows, as when a narrow window opens it from its button. */
  autoFocus?: boolean;
  /** After a search was sent or the bar was left. */
  onDone?: () => void;
};

/**
 * The search bar of a room's header, above the member list: it searches the
 * room it is in by default, shown as a chip that can be taken away to search
 * the whole space (or Home). Focus opens its main filters below it; Enter
 * opens the results in a column beside the room.
 */
export function HeaderSearchBar({ room, direct, autoFocus, onDone }: HeaderSearchBarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const spaceId = useSpaceIdOptionally();
  const space = useRoomSummary(spaceId ?? '');
  const roomStore = useRooms();
  const roomWidth = useRoomWidth();
  const open = params.get(SIDE_PARAM) === '1';
  // A room in a space searches the whole space, as a server is searched;
  // the room is one choice away. A room in no space searches itself.
  const sent = open && params.has('mode');
  const [scope, setScope] = useState<'room' | 'all'>(() => {
    if (sent) return params.get('rooms') ? 'room' : 'all';
    return spaceId ? 'all' : 'room';
  });
  const [text, setText] = useState(open ? params.get('term') ?? '' : '');
  const [has, setHas] = useState<string[]>(
    open && params.get('has') ? decodeSearchParamValueArray(params.get('has') ?? '') : []
  );
  const [mentionsMe, setMentionsMe] = useState(open && params.get('mentionedUser') === 'true');
  const [rank, setRank] = useState(open && params.get('order') === 'rank');
  const [anchor, setAnchor] = useState<RectCords>();
  const barRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const roomName = `${direct ? '@' : '#'}${room.name || room.roomId}`;
  const everywhere = space ? space.name || 'this space' : 'Home';
  // The index searches what this device indexed; the homeserver what it can
  // read. The room's own kind decides while it is the scope.
  // In the room, its own kind picks the search and its filters. Over the
  // whole space both searches run as one list: the filters only the index
  // can apply search the encrypted rooms only, and are named so; ranking
  // is left to the full page, since two searches' ranks do not compare.
  const encrypted = scope === 'room' ? room.encrypted : true;
  const wholeSpace = scope === 'all';

  const showFilters = () => {
    const rect = barRef.current?.getBoundingClientRect();
    if (rect) setAnchor(rect);
  };
  const submit = (withFilters = false) => {
    const next = withoutSideSearch(params);
    next.set(SIDE_PARAM, '1');
    if (text.trim()) next.set('term', text.trim());
    const roomMode = room.encrypted ? 'encrypted' : 'unencrypted';
    next.set('mode', scope === 'room' ? roomMode : params.get('mode') ?? 'unencrypted');
    if (scope === 'room') next.set('rooms', encodeSearchParamValueArray([room.roomId]));
    if (encrypted && has.length > 0) next.set('has', encodeSearchParamValueArray(has));
    if (encrypted && mentionsMe) next.set('mentionedUser', 'true');
    if (rank && scope === 'room') next.set('order', 'rank');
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
    if (withFilters) next.set(FILTERS_PARAM, '1');
    navigate({ pathname: location.pathname, search: `?${next.toString()}` }, { replace: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape') {
      setAnchor(undefined);
      inputRef.current?.blur();
      onDone?.();
    }
  };
  // The filters stay open while the focus is in the bar or in them.
  const onBlur = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (next && (barRef.current?.contains(next) || popRef.current?.contains(next))) return;
    setAnchor(undefined);
  };
  // Opened from a narrow window's button: focused with its filters showing.
  useEffect(() => {
    if (!autoFocus) return;
    inputRef.current?.focus();
    showFilters();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleHas = (kind: string) =>
    setHas((kinds) => (kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind]));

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
    >
      <Text size="B300" truncate style={{ maxWidth: toRem(96) }}>
        {label}
      </Text>
    </Chip>
  );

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
      {scope === 'room' && chip(roomName, () => setScope('all'))}
      {rank && !wholeSpace && chip('by relevance', () => setRank(false))}
      {encrypted && mentionsMe && chip('mentions you', () => setMentionsMe(false))}
      {encrypted &&
        has.map((kind) => chip(`has: ${HAS_NAMES[kind] ?? kind}`, () => toggleHas(kind)))}
      <input
        ref={inputRef}
        aria-label="Search messages"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onFocus={showFilters}
        onKeyDown={onKeyDown}
        placeholder={scope === 'room' ? 'Search' : `Search ${everywhere}`}
        style={{
          flexGrow: 1,
          minWidth: toRem(48),
          border: 'none',
          outline: 'none',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          fontSize: toRem(14),
        }}
      />
      {text && (
        <IconButton
          size="300"
          radii="300"
          variant="SurfaceVariant"
          aria-label="Clear"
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
              top: anchor.y + anchor.height + 6,
              right: Math.max(8, window.innerWidth - (anchor.x + anchor.width)),
              zIndex: 1000,
            }}
          >
            <Menu
              ref={popRef}
              variant="Surface"
              data-testid="header-search-filters"
              style={{ width: toRem(296), padding: config.space.S100 }}
              onMouseDown={(event) => event.preventDefault()}
            >
              <Box direction="Column" gap="100">
                <Box style={{ padding: `${config.space.S200} ${config.space.S200} 0` }}>
                  <Text size="L400" priority="300">
                    Search in
                  </Text>
                </Box>
                <MenuItem
                  size="300"
                  radii="300"
                  variant={scope === 'room' ? 'Secondary' : 'Surface'}
                  aria-pressed={scope === 'room'}
                  onClick={() => setScope('room')}
                  before={<Icon size="100" src={Icons.Hash} />}
                  after={scope === 'room' ? <Icon size="100" src={Icons.Check} /> : undefined}
                >
                  <Text size="T300" truncate style={{ flexGrow: 1 }}>
                    {`This room, ${roomName}`}
                  </Text>
                </MenuItem>
                <MenuItem
                  size="300"
                  radii="300"
                  variant={scope === 'all' ? 'Secondary' : 'Surface'}
                  aria-pressed={scope === 'all'}
                  onClick={() => setScope('all')}
                  before={<Icon size="100" src={space ? Icons.Space : Icons.Home} />}
                  after={scope === 'all' ? <Icon size="100" src={Icons.Check} /> : undefined}
                >
                  <Text size="T300" truncate style={{ flexGrow: 1 }}>
                    {`All of ${everywhere}`}
                  </Text>
                </MenuItem>
                {!wholeSpace && <Line variant="Surface" size="300" />}
                {!wholeSpace && (
                  <Box style={{ padding: `${config.space.S100} ${config.space.S200} 0` }}>
                    <Text size="L400" priority="300">
                      Sort by
                    </Text>
                  </Box>
                )}
                {(wholeSpace ? [] : ([false, true] as const)).map((byRank) => (
                  <MenuItem
                    key={byRank ? 'rank' : 'recent'}
                    size="300"
                    radii="300"
                    variant={rank === byRank ? 'Secondary' : 'Surface'}
                    aria-pressed={rank === byRank}
                    onClick={() => setRank(byRank)}
                    before={<Icon size="100" src={byRank ? Icons.Star : Icons.Clock} />}
                    after={rank === byRank ? <Icon size="100" src={Icons.Check} /> : undefined}
                  >
                    <Text size="T300" style={{ flexGrow: 1 }}>
                      {byRank ? 'Relevance' : 'Newest first'}
                    </Text>
                  </MenuItem>
                ))}
                {encrypted && (
                  <>
                    <Line variant="Surface" size="300" />
                    <Box style={{ padding: `${config.space.S100} ${config.space.S200} 0` }}>
                      <Text size="L400" priority="300">
                        {wholeSpace ? 'Filters, encrypted rooms only' : 'Filters'}
                      </Text>
                    </Box>
                    <MenuItem
                      size="300"
                      radii="300"
                      variant={mentionsMe ? 'Secondary' : 'Surface'}
                      aria-pressed={mentionsMe}
                      onClick={() => setMentionsMe(!mentionsMe)}
                      before={<Icon size="100" src={Icons.Mention} />}
                      after={mentionsMe ? <Icon size="100" src={Icons.Check} /> : undefined}
                    >
                      <Text size="T300" style={{ flexGrow: 1 }}>
                        Mentions you
                      </Text>
                    </MenuItem>
                    {HAS_CHOICES.map(([kind, label]) => (
                      <MenuItem
                        key={kind}
                        size="300"
                        radii="300"
                        variant={has.includes(kind) ? 'Secondary' : 'Surface'}
                        aria-pressed={has.includes(kind)}
                        onClick={() => toggleHas(kind)}
                        before={<Icon size="100" src={Icons.Attachment} />}
                        after={
                          has.includes(kind) ? <Icon size="100" src={Icons.Check} /> : undefined
                        }
                      >
                        <Text size="T300" style={{ flexGrow: 1 }}>
                          {label}
                        </Text>
                      </MenuItem>
                    ))}
                  </>
                )}
                {!wholeSpace && <Line variant="Surface" size="300" />}
                {!wholeSpace && (
                  <MenuItem
                    size="300"
                    radii="300"
                    variant="Surface"
                    onClick={() => submit(true)}
                    before={<Icon size="100" src={Icons.Filter} />}
                  >
                    <Text size="T300">More filters…</Text>
                  </MenuItem>
                )}
              </Box>
            </Menu>
          </div>,
          document.getElementById('portalContainer') ?? document.body
        )}
    </Box>
  );
}
