import React, {
  ChangeEventHandler,
  createContext,
  useContext,
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Chip,
  Text,
  Icon,
  Icons,
  Line,
  config,
  Menu,
  MenuItem,
  Header,
  toRem,
  Scroll,
  Input,
  Badge,
  RectCords,
  Button,
  Spinner,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { useCommand } from '../../../backend/hooks';
import { useRooms } from '../../hooks/useRooms';
import { useMediaClient } from '../../hooks/useMediaClient';
import { byName } from '../../state/rooms';
import { getRoomIconSrc } from '../../utils/room';
import {
  orderSearchItems,
  SearchItemStrGetter,
  UseAsyncSearchOptions,
  useAsyncSearch,
} from '../../hooks/useAsyncSearch';
import { DebounceOptions, useDebounce } from '../../hooks/useDebounce';
import { VirtualTile } from '../../components/virtualizer';
import { stopPropagation } from '../../utils/keyboard';
import { getEmoticonSearchStr } from '../../plugins/utils';
import { emojis, IEmoji } from '../../plugins/emoji';
import { matchQuery, normalize } from '../../utils/AsyncSearch';
import {
  CustomEmojiAlias,
  ReactionSearchFilter,
  ReactionSearchPredicate,
  customEmojiAlias,
  useStampedState,
} from './searchIndex';

import { SearchOrderBy, SearchOrderOldest } from './useMessageSearch';
import { TimeZone, parseDateTimeLocal, timeDateAndTime } from '../../utils/time';
import { useSetting, useTimeZone } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { PopOut } from '../../components/popout';
import { FILTER_NAMES } from './filterValues';
import { SearchFieldText } from './searchField.css';
import { userIdName } from '../../hooks/useMembers';

/**
 * People the pickers offer besides those this device's index knows: the
 * members of the rooms in view, for rooms the index does not search.
 */
export const SearchPeopleContext = createContext<readonly string[]>([]);
/** What a person is called in the search's filters: the room's name for them where known. */
export const SearchNamesContext = createContext<(userId: string) => string>(userIdName);

const USER_ID = /^@[^\s:]+:[^\s]+$/u;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/u;

/**
 * What a picker lists: what was found, with the people in view who match
 * what is typed, and first what is typed itself where it is a whole user
 * ID (or a site), so that anyone can be picked, also from rooms the index
 * does not search.
 */
export const withTyped = (
  found: readonly string[],
  query: string,
  kind: 'person' | 'domain',
  people: readonly string[] = []
): string[] => {
  const typed = kind === 'domain' ? query.trim().toLowerCase() : query.trim();
  const needle = typed.toLowerCase();
  const shown = [...found];
  if (kind === 'person') {
    people
      .filter((userId) => !needle || userId.toLowerCase().includes(needle))
      .forEach((userId) => {
        if (!shown.includes(userId)) shown.push(userId);
      });
  }
  const whole = kind === 'person' ? USER_ID.test(typed) : DOMAIN.test(typed);
  if (whole && !shown.includes(typed)) shown.unshift(typed);
  return shown;
};

/** What opens a picker: given the handler that opens it. */
export type PickerTrigger = (open: MouseEventHandler<HTMLButtonElement>) => React.ReactNode;

type OrderButtonProps = {
  order?: string;
  onChange: (order?: string) => void;
  allowOldest?: boolean;
  /** What sorting by relevance does here, where it needs saying. */
  rankNote?: string;
  /** What oldest first leaves out here, where it needs saying. */
  oldestNote?: string;
  /** A button like the Filters button beside it, instead of a chip among chips. */
  asButton?: boolean;
};
/**
 * Said in a picker whose latest read failed: what it showed stays, and the
 * next read (a key typed, the index moving on) tries again.
 */
function PickerFailed() {
  return (
    <Text
      size="T200"
      priority="300"
      style={{ padding: config.space.S200 }}
      data-testid="search-picker-failed"
    >
      Some suggestions may be missing.
    </Text>
  );
}

export function OrderButton({
  order,
  onChange,
  allowOldest,
  rankNote,
  oldestNote,
  asButton,
}: OrderButtonProps) {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const rankOrder = order === SearchOrderBy.Rank;
  const oldestOrder = order === SearchOrderOldest;
  let orderLabel = 'Newest';
  if (rankOrder) {
    orderLabel = 'Relevance';
  } else if (oldestOrder) {
    orderLabel = 'Oldest';
  }

  const setOrder = (o?: string) => {
    setMenuAnchor(undefined);
    onChange(o);
  };
  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="End"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface">
            <Header size="300" variant="Surface" style={{ padding: `0 ${config.space.S300}` }}>
              <Text size="L400">Sort by</Text>
            </Header>
            <Line variant="Surface" size="300" />
            <div style={{ padding: config.space.S100 }}>
              <MenuItem
                onClick={() => setOrder()}
                variant="Surface"
                size="300"
                radii="300"
                aria-pressed={!rankOrder && !oldestOrder}
              >
                <Text size="T300">Newest</Text>
              </MenuItem>
              {allowOldest && (
                <MenuItem
                  onClick={() => setOrder(SearchOrderOldest)}
                  variant="Surface"
                  size="300"
                  radii="300"
                  aria-pressed={oldestOrder}
                >
                  <Text size="T300">Oldest</Text>
                </MenuItem>
              )}
              {allowOldest && oldestNote && (
                <Text
                  size="T200"
                  priority="300"
                  style={{
                    padding: `0 ${config.space.S200} ${config.space.S100}`,
                    maxWidth: toRem(240),
                  }}
                >
                  {oldestNote}
                </Text>
              )}
              <MenuItem
                onClick={() => setOrder(SearchOrderBy.Rank)}
                variant="Surface"
                size="300"
                radii="300"
                aria-pressed={rankOrder}
              >
                <Text size="T300">Relevance</Text>
              </MenuItem>
              {rankNote && (
                <Text
                  size="T200"
                  priority="300"
                  style={{
                    padding: `0 ${config.space.S200} ${config.space.S100}`,
                    maxWidth: toRem(240),
                  }}
                >
                  {rankNote}
                </Text>
              )}
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      {asButton ? (
        // Beside the Filters button above results: the same kind of button.
        <Button
          size="300"
          radii="300"
          variant="Secondary"
          fill="Soft"
          before={<Icon size="100" src={Icons.Sort} />}
          onClick={handleOpenMenu}
          aria-pressed={!!menuAnchor}
        >
          <Text size="B300">{orderLabel}</Text>
        </Button>
      ) : (
        <Chip
          variant="SurfaceVariant"
          radii="Pill"
          after={<Icon size="50" src={Icons.Sort} />}
          onClick={handleOpenMenu}
        >
          <Text size="T200">{orderLabel}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

const SEARCH_OPTS: UseAsyncSearchOptions = {
  limit: 20,
  matchOptions: {
    contain: true,
  },
};
const SEARCH_DEBOUNCE_OPTS: DebounceOptions = {
  wait: 200,
};

type ReactionOption = {
  canonicalKey: string;
  reactionKind: 'unicode' | 'custom';
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode: string;
  usageCount?: number;
};

const formatReactionIdLabel = (reactionMxcUrl?: string): string | undefined => {
  if (!reactionMxcUrl) return undefined;
  const slashIndex = reactionMxcUrl.lastIndexOf('/');
  const mediaId = slashIndex >= 0 ? reactionMxcUrl.slice(slashIndex + 1) : reactionMxcUrl;
  return mediaId || reactionMxcUrl;
};

const getReactionPredicateKey = (predicate: ReactionSearchPredicate): string =>
  `${(predicate.reactions ?? [])
    .map((reaction) => reaction.canonicalKey)
    .sort()
    .join(',')}|${predicate.sender ?? ''}`;

const normalizeReactionUnicode = (value: string): string => value.normalize('NFC');

const createUnicodeReactionOption = (emoji: IEmoji): ReactionOption => ({
  canonicalKey: `u:${normalizeReactionUnicode(emoji.unicode)}`,
  reactionKind: 'unicode',
  reactionUnicode: normalizeReactionUnicode(emoji.unicode),
  shortcode: emoji.shortcode,
});

const createCustomReactionOption = (alias: CustomEmojiAlias): ReactionOption => ({
  canonicalKey: `c:${alias.reactionMxcUrl}`,
  reactionKind: 'custom',
  reactionMxcUrl: alias.reactionMxcUrl,
  shortcode: alias.shortcode,
  usageCount: alias.usageCount,
});

const getReactionDisplayLabel = (reaction: {
  reactionKind?: 'unicode' | 'custom';
  reactionUnicode?: string;
  reactionMxcUrl?: string;
  shortcode?: string;
}): string => {
  if (reaction.reactionKind === 'custom') return `:${reaction.shortcode ?? 'custom'}:`;
  if (reaction.shortcode) return `:${reaction.shortcode}:`;
  return reaction.reactionUnicode ?? 'reaction';
};

const describeReactionPredicate = (predicate: ReactionSearchPredicate): string => {
  const reactions = predicate.reactions ?? [];
  const reactionPart =
    reactions.length > 0
      ? reactions.map((reaction) => getReactionDisplayLabel(reaction)).join(' or ')
      : 'any reaction';
  const senderPart = predicate.sender ? `by ${predicate.sender}` : 'by any user';
  return `${reactionPart} ${senderPart}`;
};

export const getReactionChipLabel = (predicate: ReactionSearchPredicate): string => {
  if ((predicate.reactions?.length ?? 0) > 0 && predicate.sender) return `by ${predicate.sender}`;
  if ((predicate.reactions?.length ?? 0) > 0) return 'Any reactor';
  if (predicate.sender) return `Any reaction by ${predicate.sender}`;
  return 'Any reaction';
};

function ReactionGlyph({
  reaction,
}: {
  reaction: {
    reactionKind?: 'unicode' | 'custom';
    reactionUnicode?: string;
    reactionMxcUrl?: string;
    shortcode?: string;
  };
}) {
  const media = useMediaClient();

  if (reaction.reactionKind === 'custom' && reaction.reactionMxcUrl) {
    return (
      <img
        src={media.mxcUrlToHttp(reaction.reactionMxcUrl) ?? reaction.reactionMxcUrl}
        alt={reaction.shortcode ?? reaction.reactionMxcUrl}
        style={{ width: toRem(16), height: toRem(16), objectFit: 'contain' }}
      />
    );
  }

  return <Text size="T200">{reaction.reactionUnicode ?? 'reaction'}</Text>;
}

export const HAS_OPTIONS = [
  { key: 'url', label: 'URL' },
  { key: 'image', label: 'Image Attachment' },
  { key: 'video', label: 'Video Attachment' },
  { key: 'audio', label: 'Audio Attachment' },
  { key: 'file', label: 'File Attachment' },
  { key: 'poll', label: 'Poll' },
  { key: 'sticker', label: 'Sticker' },
  { key: 'location', label: 'Location' },
] as const;

type SelectRoomButtonProps = {
  roomList: string[];
  selectedRooms?: string[];
  onChange: (rooms?: string[]) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function SelectRoomButton({
  roomList,
  selectedRooms,
  onChange,
  trigger,
}: SelectRoomButtonProps) {
  const roomStore = useRooms();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const getRoomNameStr: SearchItemStrGetter<string> = useCallback(
    (rId) => roomStore.get(rId)?.name ?? rId,
    [roomStore]
  );

  const [searchResult, _searchRoom, resetSearch] = useAsyncSearch(
    roomList,
    getRoomNameStr,
    SEARCH_OPTS
  );
  const rooms = Array.from(searchResult?.items ?? roomList).sort(byName(roomStore));

  const virtualizer = useVirtualizer({
    count: rooms.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const searchRoom = useDebounce(_searchRoom, SEARCH_DEBOUNCE_OPTS);
  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    if (!value) {
      resetSearch();
      return;
    }
    searchRoom(value);
  };

  const handleRoomClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const roomId = evt.currentTarget.getAttribute('data-room-id');
    if (!roomId) return;
    if (selectedRooms?.includes(roomId)) {
      const nextRooms = selectedRooms.filter((rId) => rId !== roomId);
      onChange(nextRooms.length > 0 ? nextRooms : undefined);
      return;
    }
    const addedRooms = [...(selectedRooms ?? [])];
    addedRooms.push(roomId);
    onChange(addedRooms);
  };

  useEffect(() => {
    resetSearch();
  }, [menuAnchor, resetSearch]);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(250) }}>
            <Box direction="Column" style={{ maxHeight: toRem(450), maxWidth: toRem(300) }}>
              <Box
                shrink="No"
                direction="Column"
                gap="100"
                style={{ padding: config.space.S200, paddingBottom: 0 }}
              >
                <Input
                  className={SearchFieldText}
                  drawnPlaceholder
                  onChange={handleSearchChange}
                  size="300"
                  radii="300"
                  placeholder={FILTER_NAMES.rooms}
                  after={
                    searchResult && searchResult.items.length > 0 ? (
                      <Badge variant="Secondary" size="400" radii="Pill">
                        <Text size="L400">{searchResult.items.length}</Text>
                      </Badge>
                    ) : null
                  }
                />
              </Box>
              <Scroll ref={scrollRef} size="300" hideTrack>
                <Box
                  direction="Column"
                  gap="100"
                  style={{
                    padding: config.space.S200,
                    paddingRight: 0,
                  }}
                >
                  {searchResult && searchResult.items.length === 0 && (
                    <Text style={{ padding: config.space.S400 }} size="T300" align="Center">
                      No match found!
                    </Text>
                  )}
                  <div
                    style={{
                      position: 'relative',
                      height: virtualizer.getTotalSize(),
                    }}
                  >
                    {vItems.map((vItem) => {
                      const roomId = rooms[vItem.index];
                      const room = roomStore.get(roomId);
                      if (!room) return null;
                      const selected = selectedRooms?.includes(roomId);

                      return (
                        <VirtualTile
                          virtualItem={vItem}
                          style={{ paddingBottom: config.space.S100 }}
                          ref={virtualizer.measureElement}
                          key={vItem.index}
                        >
                          <MenuItem
                            data-room-id={roomId}
                            onClick={handleRoomClick}
                            variant={selected ? 'Success' : 'Surface'}
                            size="300"
                            radii="300"
                            aria-pressed={selected}
                            before={
                              <Icon
                                size="50"
                                src={getRoomIconSrc(Icons, room.roomType, room.joinRule)}
                              />
                            }
                          >
                            <Text truncate size="T300">
                              {room.name}
                            </Text>
                          </MenuItem>
                        </VirtualTile>
                      );
                    })}
                  </div>
                </Box>
              </Scroll>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.rooms}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type SelectAuthorButtonProps = {
  roomScope: string[];
  selectedSenders?: string[];
  onChange: (senders?: string[]) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function SelectAuthorButton({
  roomScope,
  selectedSenders,
  onChange,
  trigger,
}: SelectAuthorButtonProps) {
  const command = useCommand();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [query, setQuery] = useState('');
  const [foundAuthors, setAuthors, stamp, failAuthors, authorsFailed] = useStampedState<string[]>(
    []
  );
  const people = useContext(SearchPeopleContext);
  const authors = useMemo(
    () => withTyped(foundAuthors, query, 'person', people),
    [foundAuthors, query, people]
  );

  useEffect(() => {
    if (!menuAnchor) return undefined;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (roomScope.length === 0) {
        if (!cancelled) setAuthors([]);
        return;
      }

      command('search.suggest', {
        kind: 'senders',
        rooms: roomScope,
        query: query.trim(),
        limit: 50,
      })
        .then((next) => {
          if (!cancelled) setAuthors(next.items, next.stamp);
        })
        .catch(() => {
          if (!cancelled) failAuthors();
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [command, menuAnchor, query, roomScope, setAuthors, failAuthors, stamp]);

  useEffect(() => {
    if (!menuAnchor) {
      setQuery('');
      setAuthors([]);
    }
  }, [menuAnchor, setAuthors]);

  const virtualizer = useVirtualizer({
    count: authors.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const handleAuthorClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const sender = evt.currentTarget.getAttribute('data-sender');
    if (!sender) return;
    if (selectedSenders?.includes(sender)) {
      const nextSenders = selectedSenders.filter((item) => item !== sender);
      onChange(nextSenders.length > 0 ? nextSenders : undefined);
      return;
    }
    onChange([...(selectedSenders ?? []), sender]);
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(280) }}>
            <Box direction="Column" style={{ maxHeight: toRem(450), maxWidth: toRem(320) }}>
              <Box
                shrink="No"
                direction="Column"
                gap="100"
                style={{ padding: config.space.S200, paddingBottom: 0 }}
              >
                <Input
                  className={SearchFieldText}
                  drawnPlaceholder
                  value={query}
                  onChange={(evt) => setQuery(evt.currentTarget.value)}
                  size="300"
                  radii="300"
                  placeholder={FILTER_NAMES.senders}
                />
              </Box>
              <Scroll ref={scrollRef} size="300" hideTrack>
                <Box
                  direction="Column"
                  gap="100"
                  style={{
                    padding: config.space.S200,
                    paddingRight: 0,
                  }}
                >
                  {authorsFailed && <PickerFailed />}
                  {authors.length === 0 && !authorsFailed && (
                    <Text style={{ padding: config.space.S400 }} size="T300" align="Center">
                      No authors found.
                    </Text>
                  )}
                  <div
                    style={{
                      position: 'relative',
                      height: virtualizer.getTotalSize(),
                    }}
                  >
                    {vItems.map((vItem) => {
                      const sender = authors[vItem.index];
                      if (!sender) return null;
                      const selected = selectedSenders?.includes(sender);

                      return (
                        <VirtualTile
                          virtualItem={vItem}
                          style={{ paddingBottom: config.space.S100 }}
                          ref={virtualizer.measureElement}
                          key={sender}
                        >
                          <MenuItem
                            data-sender={sender}
                            onClick={handleAuthorClick}
                            variant={selected ? 'Success' : 'Surface'}
                            size="300"
                            radii="300"
                            aria-pressed={selected}
                            before={<Icon size="50" src={Icons.User} />}
                          >
                            <Text truncate size="T300">
                              {sender}
                            </Text>
                          </MenuItem>
                        </VirtualTile>
                      );
                    })}
                  </div>
                </Box>
              </Scroll>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.senders}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type SelectMentionButtonProps = {
  roomScope: string[];
  selectedMentionedUserIds?: string[];
  onChange: (userIds?: string[]) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function SelectMentionButton({
  roomScope,
  selectedMentionedUserIds,
  onChange,
  trigger,
}: SelectMentionButtonProps) {
  const command = useCommand();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [query, setQuery] = useState('');
  const [foundMentioned, setMentionedUsers, stamp, failMentioned, mentionedFailed] =
    useStampedState<string[]>([]);
  const people = useContext(SearchPeopleContext);
  const mentionedUsers = useMemo(
    () => withTyped(foundMentioned, query, 'person', people),
    [foundMentioned, query, people]
  );

  useEffect(() => {
    if (!menuAnchor) return undefined;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (roomScope.length === 0) {
        if (!cancelled) setMentionedUsers([]);
        return;
      }

      command('search.suggest', {
        kind: 'mentioned',
        rooms: roomScope,
        query: query.trim(),
        limit: 50,
      })
        .then((next) => {
          if (!cancelled) setMentionedUsers(next.items, next.stamp);
        })
        .catch(() => {
          if (!cancelled) failMentioned();
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [command, menuAnchor, query, roomScope, setMentionedUsers, failMentioned, stamp]);

  useEffect(() => {
    if (!menuAnchor) {
      setQuery('');
      setMentionedUsers([]);
    }
  }, [menuAnchor, setMentionedUsers]);

  const virtualizer = useVirtualizer({
    count: mentionedUsers.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const handleMentionClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const userId = evt.currentTarget.getAttribute('data-user-id');
    if (!userId) return;
    if (selectedMentionedUserIds?.includes(userId)) {
      const nextUserIds = selectedMentionedUserIds.filter((item) => item !== userId);
      onChange(nextUserIds.length > 0 ? nextUserIds : undefined);
      return;
    }
    onChange([...(selectedMentionedUserIds ?? []), userId]);
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(280) }}>
            <Box direction="Column" style={{ maxHeight: toRem(450), maxWidth: toRem(320) }}>
              <Box
                shrink="No"
                direction="Column"
                gap="100"
                style={{ padding: config.space.S200, paddingBottom: 0 }}
              >
                <Input
                  className={SearchFieldText}
                  drawnPlaceholder
                  value={query}
                  onChange={(evt) => setQuery(evt.currentTarget.value)}
                  size="300"
                  radii="300"
                  placeholder={FILTER_NAMES.mentions}
                />
              </Box>
              <Scroll ref={scrollRef} size="300" hideTrack>
                <Box
                  direction="Column"
                  gap="100"
                  style={{
                    padding: config.space.S200,
                    paddingRight: 0,
                  }}
                >
                  {mentionedFailed && <PickerFailed />}
                  {mentionedUsers.length === 0 && !mentionedFailed && (
                    <Text style={{ padding: config.space.S400 }} size="T300" align="Center">
                      No mentions found.
                    </Text>
                  )}
                  <div
                    style={{
                      position: 'relative',
                      height: virtualizer.getTotalSize(),
                    }}
                  >
                    {vItems.map((vItem) => {
                      const userId = mentionedUsers[vItem.index];
                      if (!userId) return null;
                      const selected = selectedMentionedUserIds?.includes(userId);

                      return (
                        <VirtualTile
                          virtualItem={vItem}
                          style={{ paddingBottom: config.space.S100 }}
                          ref={virtualizer.measureElement}
                          key={userId}
                        >
                          <MenuItem
                            data-user-id={userId}
                            onClick={handleMentionClick}
                            variant={selected ? 'Success' : 'Surface'}
                            size="300"
                            radii="300"
                            aria-pressed={selected}
                            before={<Icon size="50" src={Icons.User} />}
                          >
                            <Text truncate size="T300">
                              {userId}
                            </Text>
                          </MenuItem>
                        </VirtualTile>
                      );
                    })}
                  </div>
                </Box>
              </Scroll>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.mentions}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type SelectDomainButtonProps = {
  roomScope: string[];
  selectedDomains?: string[];
  onChange: (domains?: string[]) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function SelectDomainButton({
  roomScope,
  selectedDomains,
  onChange,
  trigger,
}: SelectDomainButtonProps) {
  const command = useCommand();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [query, setQuery] = useState('');
  const [foundDomains, setDomains, stamp, failDomains, domainsFailed] = useStampedState<string[]>(
    []
  );
  const domains = useMemo(() => withTyped(foundDomains, query, 'domain'), [foundDomains, query]);

  useEffect(() => {
    if (!menuAnchor) return undefined;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (roomScope.length === 0) {
        if (!cancelled) setDomains([]);
        return;
      }

      try {
        const next = await command('search.suggest', {
          kind: 'domains',
          rooms: roomScope,
          query: query.trim(),
          limit: 50,
        });
        if (!cancelled) setDomains(next.items, next.stamp);
      } catch {
        if (!cancelled) failDomains();
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [command, menuAnchor, query, roomScope, setDomains, failDomains, stamp]);

  useEffect(() => {
    if (!menuAnchor) {
      setQuery('');
      setDomains([]);
    }
  }, [menuAnchor, setDomains]);

  const virtualizer = useVirtualizer({
    count: domains.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const handleDomainClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const domain = evt.currentTarget.getAttribute('data-domain');
    if (!domain) return;
    if (selectedDomains?.includes(domain)) {
      const nextDomains = selectedDomains.filter((item) => item !== domain);
      onChange(nextDomains.length > 0 ? nextDomains : undefined);
      return;
    }
    onChange([...(selectedDomains ?? []), domain]);
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(280) }}>
            <Box direction="Column" style={{ maxHeight: toRem(450), maxWidth: toRem(320) }}>
              <Box
                shrink="No"
                direction="Column"
                gap="100"
                style={{ padding: config.space.S200, paddingBottom: 0 }}
              >
                <Input
                  className={SearchFieldText}
                  drawnPlaceholder
                  value={query}
                  onChange={(evt) => setQuery(evt.currentTarget.value)}
                  size="300"
                  radii="300"
                  placeholder={FILTER_NAMES.domains}
                />
              </Box>
              <Scroll ref={scrollRef} size="300" hideTrack>
                <Box
                  direction="Column"
                  gap="100"
                  style={{ padding: config.space.S200, paddingRight: 0 }}
                >
                  {domainsFailed && <PickerFailed />}
                  {domains.length === 0 && !domainsFailed && (
                    <Text style={{ padding: config.space.S400 }} size="T300" align="Center">
                      No domains found.
                    </Text>
                  )}
                  <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
                    {vItems.map((vItem) => {
                      const domain = domains[vItem.index];
                      if (!domain) return null;
                      const selected = selectedDomains?.includes(domain);

                      return (
                        <VirtualTile
                          virtualItem={vItem}
                          style={{ paddingBottom: config.space.S100 }}
                          ref={virtualizer.measureElement}
                          key={domain}
                        >
                          <MenuItem
                            data-domain={domain}
                            onClick={handleDomainClick}
                            variant={selected ? 'Success' : 'Surface'}
                            size="300"
                            radii="300"
                            aria-pressed={selected}
                            before={<Icon size="50" src={Icons.Link} />}
                          >
                            <Text truncate size="T300">
                              {domain}
                            </Text>
                          </MenuItem>
                        </VirtualTile>
                      );
                    })}
                  </div>
                </Box>
              </Scroll>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.domains}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type ReactionFilterButtonProps = {
  roomScope: string[];
  reactionFilters?: ReactionSearchFilter;
  onChange: (reactions?: ReactionSearchFilter) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function ReactionFilterButton({
  roomScope,
  reactionFilters,
  onChange,
  trigger,
}: ReactionFilterButtonProps) {
  const command = useCommand();
  const media = useMediaClient();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [reactionQuery, setReactionQuery] = useState('');
  const [reactorQuery, setReactorQuery] = useState('');
  const [customReactionOptions, setCustomReactionOptions, stamp, failReactions, reactionsFailed] =
    useStampedState<ReactionOption[]>([]);
  const [customReactionLoading, setCustomReactionLoading] = useState(false);
  const [foundReactors, setReactorOptions, , failReactors, reactorsFailed] = useStampedState<
    string[]
  >([]);
  const people = useContext(SearchPeopleContext);
  const reactorOptions = useMemo(
    () => withTyped(foundReactors, reactorQuery, 'person', people),
    [foundReactors, reactorQuery, people]
  );
  const [reactorLoading, setReactorLoading] = useState(false);
  const [draftReactions, setDraftReactions] = useState<ReactionOption[]>([]);
  const [draftReactor, setDraftReactor] = useState<string>();

  useEffect(() => {
    if (!menuAnchor) return undefined;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (roomScope.length === 0) {
        if (!cancelled) setCustomReactionOptions([]);
        return;
      }

      const trimmedQuery = reactionQuery.trim();
      if (!trimmedQuery) {
        if (!cancelled) {
          setCustomReactionOptions([]);
          setCustomReactionLoading(false);
        }
        return;
      }

      if (!cancelled) setCustomReactionLoading(true);

      try {
        const aliases = await command('search.emoji', {
          rooms: roomScope,
          query: trimmedQuery,
          limit: 12,
        });
        if (!cancelled) {
          setCustomReactionOptions(
            aliases.items.map(customEmojiAlias).map(createCustomReactionOption),
            aliases.stamp
          );
        }
      } catch {
        if (!cancelled) failReactions();
      } finally {
        if (!cancelled) setCustomReactionLoading(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    command,
    menuAnchor,
    reactionQuery,
    roomScope,
    setCustomReactionOptions,
    failReactions,
    stamp,
  ]);

  useEffect(() => {
    if (!menuAnchor) return undefined;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (roomScope.length === 0) {
        if (!cancelled) setReactorOptions([]);
        return;
      }

      if (!cancelled) setReactorLoading(true);

      try {
        const next = await command('search.suggest', {
          kind: 'reactionSenders',
          rooms: roomScope,
          query: reactorQuery.trim(),
          limit: 30,
        });
        if (!cancelled) setReactorOptions(next.items, next.stamp);
      } catch {
        if (!cancelled) failReactors();
      } finally {
        if (!cancelled) setReactorLoading(false);
      }
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [command, menuAnchor, reactorQuery, roomScope, setReactorOptions, failReactors, stamp]);

  useEffect(() => {
    if (!menuAnchor) {
      setReactionQuery('');
      setReactorQuery('');
      setCustomReactionOptions([]);
      setReactorOptions([]);
      setDraftReactions([]);
      setDraftReactor(undefined);
      setCustomReactionLoading(false);
      setReactorLoading(false);
    }
  }, [menuAnchor, setCustomReactionOptions, setReactorOptions]);

  const unicodeReactionOptions = useMemo(() => {
    const trimmedQuery = reactionQuery.trim();
    if (!trimmedQuery) return [];

    const normalizedQuery = normalize(trimmedQuery, SEARCH_OPTS.normalizeOptions);
    const filtered = emojis.filter((emoji) => {
      const targets = getEmoticonSearchStr(emoji, trimmedQuery);
      const list = Array.isArray(targets) ? targets : [targets];
      return list.some((target) =>
        matchQuery(
          normalize(target, SEARCH_OPTS.normalizeOptions),
          normalizedQuery,
          SEARCH_OPTS.matchOptions
        )
      );
    });
    const ordered = orderSearchItems(trimmedQuery, filtered, getEmoticonSearchStr, SEARCH_OPTS);
    return ordered.slice(0, 12).map(createUnicodeReactionOption);
  }, [reactionQuery]);

  const reactionOptions = useMemo(() => {
    const optionMap = new Map<string, ReactionOption>();

    customReactionOptions.forEach((option) => {
      optionMap.set(option.canonicalKey, option);
    });

    unicodeReactionOptions.forEach((option) => {
      if (!optionMap.has(option.canonicalKey)) {
        optionMap.set(option.canonicalKey, option);
      }
    });

    return Array.from(optionMap.values()).sort((a, b) => {
      if (a.reactionKind === 'custom' && b.reactionKind === 'custom') {
        const usageDiff = (b.usageCount ?? 0) - (a.usageCount ?? 0);
        if (usageDiff !== 0) return usageDiff;
      }

      if (a.reactionKind !== b.reactionKind) {
        return a.reactionKind === 'custom' ? -1 : 1;
      }

      return a.shortcode.localeCompare(b.shortcode);
    });
  }, [customReactionOptions, unicodeReactionOptions]);

  const previewPredicate = useMemo<ReactionSearchPredicate>(
    () => ({
      reactions: draftReactions.map((reaction) => ({
        canonicalKey: reaction.canonicalKey,
        reactionKind: reaction.reactionKind,
        reactionUnicode: reaction.reactionUnicode,
        reactionMxcUrl: reaction.reactionMxcUrl,
        shortcode: reaction.shortcode,
      })),
      sender: draftReactor,
    }),
    [draftReactions, draftReactor]
  );

  const canAdd = draftReactions.length > 0 || !!draftReactor;

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleAdd = () => {
    if (!canAdd) return;

    const nextPredicate: ReactionSearchPredicate = {
      reactions:
        draftReactions.length > 0
          ? draftReactions.map((reaction) => ({
              canonicalKey: reaction.canonicalKey,
              reactionKind: reaction.reactionKind,
              reactionUnicode: reaction.reactionUnicode,
              reactionMxcUrl: reaction.reactionMxcUrl,
              shortcode: reaction.shortcode,
            }))
          : undefined,
      sender: draftReactor,
    };

    const nextPredicates = [
      ...(reactionFilters?.predicates ?? []).filter(
        (predicate) => getReactionPredicateKey(predicate) !== getReactionPredicateKey(nextPredicate)
      ),
      nextPredicate,
    ];

    onChange({ predicates: nextPredicates });
    setDraftReactions([]);
    setDraftReactor(undefined);
    setReactionQuery('');
    setReactorQuery('');
  };

  const handleClearDraft = () => {
    setDraftReactions([]);
    setDraftReactor(undefined);
    setReactionQuery('');
    setReactorQuery('');
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(360) }}>
            <Box direction="Column" gap="200" style={{ padding: config.space.S200 }}>
              <Box direction="Column" gap="0">
                <Text size="L400">Add reaction filter</Text>
                <Text size="T200" priority="300">
                  Choose a reaction, a reactor, or both.
                </Text>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="T200">Reaction</Text>
                {draftReactions.length > 0 && (
                  <Box gap="100" wrap="Wrap">
                    {draftReactions.map((reaction) => (
                      <Chip
                        key={reaction.canonicalKey}
                        variant="Secondary"
                        radii="Pill"
                        before={<ReactionGlyph reaction={reaction} />}
                        after={<Icon size="50" src={Icons.Cross} />}
                        onClick={() =>
                          setDraftReactions((current) =>
                            current.filter((item) => item.canonicalKey !== reaction.canonicalKey)
                          )
                        }
                      >
                        <Text size="T200">{getReactionDisplayLabel(reaction)}</Text>
                      </Chip>
                    ))}
                  </Box>
                )}
                <Input
                  className={SearchFieldText}
                  drawnPlaceholder
                  value={reactionQuery}
                  onChange={(evt) => setReactionQuery(evt.currentTarget.value)}
                  size="300"
                  radii="300"
                  placeholder="Search emoji or shortcode"
                />
                <Scroll ref={scrollRef} size="300" hideTrack style={{ maxHeight: toRem(180) }}>
                  <Box direction="Column" gap="100">
                    {customReactionLoading && reactionOptions.length === 0 && (
                      <Box alignItems="Center" gap="100" style={{ padding: config.space.S200 }}>
                        <Spinner size="100" variant="Secondary" />
                        <Text size="T200" priority="300">
                          Searching reactions...
                        </Text>
                      </Box>
                    )}
                    {reactionsFailed && <PickerFailed />}
                    {!customReactionLoading &&
                      !reactionsFailed &&
                      reactionQuery.trim() &&
                      reactionOptions.length === 0 && (
                        <Text size="T200" priority="300" style={{ padding: config.space.S200 }}>
                          No reactions found.
                        </Text>
                      )}
                    {reactionOptions.map((option) => {
                      const selected = draftReactions.some(
                        (reaction) => reaction.canonicalKey === option.canonicalKey
                      );

                      return (
                        <MenuItem
                          key={option.canonicalKey}
                          onClick={() => {
                            setDraftReactions((current) => {
                              if (
                                current.some((item) => item.canonicalKey === option.canonicalKey)
                              ) {
                                return current.filter(
                                  (item) => item.canonicalKey !== option.canonicalKey
                                );
                              }
                              return [...current, option];
                            });
                          }}
                          variant={selected ? 'Success' : 'Surface'}
                          size="300"
                          radii="300"
                          aria-pressed={selected}
                          before={
                            option.reactionKind === 'custom' && option.reactionMxcUrl ? (
                              <img
                                src={
                                  media.mxcUrlToHttp(option.reactionMxcUrl) ?? option.reactionMxcUrl
                                }
                                alt={option.shortcode}
                                style={{
                                  width: toRem(18),
                                  height: toRem(18),
                                  objectFit: 'contain',
                                }}
                              />
                            ) : (
                              <Text size="T300">{option.reactionUnicode}</Text>
                            )
                          }
                        >
                          <Box direction="Column" gap="0" style={{ minWidth: 0 }}>
                            <Text truncate size="T300">
                              {option.reactionKind === 'custom'
                                ? `:${option.shortcode}:`
                                : option.reactionUnicode}
                            </Text>
                            <Text truncate size="T200" priority="300">
                              {option.reactionKind === 'custom'
                                ? `${formatReactionIdLabel(option.reactionMxcUrl)} · ${
                                    option.usageCount ?? 0
                                  } uses`
                                : `:${option.shortcode}:`}
                            </Text>
                          </Box>
                        </MenuItem>
                      );
                    })}
                  </Box>
                </Scroll>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="T200">Reactor</Text>
                {draftReactor && (
                  <Chip
                    variant="Secondary"
                    radii="Pill"
                    before={<Icon size="50" src={Icons.User} />}
                    after={<Icon size="50" src={Icons.Cross} />}
                    onClick={() => setDraftReactor(undefined)}
                  >
                    <Text size="T200">{draftReactor}</Text>
                  </Chip>
                )}
                {!draftReactor && (
                  <>
                    <Input
                      className={SearchFieldText}
                      drawnPlaceholder
                      value={reactorQuery}
                      onChange={(evt) => setReactorQuery(evt.currentTarget.value)}
                      size="300"
                      radii="300"
                      placeholder="Search users"
                    />
                    <Scroll size="300" hideTrack style={{ maxHeight: toRem(160) }}>
                      <Box direction="Column" gap="100">
                        {reactorLoading && reactorOptions.length === 0 && (
                          <Box alignItems="Center" gap="100" style={{ padding: config.space.S200 }}>
                            <Spinner size="100" variant="Secondary" />
                            <Text size="T200" priority="300">
                              Searching reactors...
                            </Text>
                          </Box>
                        )}
                        {reactorsFailed && <PickerFailed />}
                        {!reactorLoading && !reactorsFailed && reactorOptions.length === 0 && (
                          <Text size="T200" priority="300" style={{ padding: config.space.S200 }}>
                            No reactors found.
                          </Text>
                        )}
                        {reactorOptions.map((sender) => (
                          <MenuItem
                            key={sender}
                            onClick={() => {
                              setDraftReactor(sender);
                              setReactorQuery('');
                            }}
                            variant={draftReactor === sender ? 'Success' : 'Surface'}
                            size="300"
                            radii="300"
                            aria-pressed={draftReactor === sender}
                            before={<Icon size="50" src={Icons.User} />}
                          >
                            <Text truncate size="T300">
                              {sender}
                            </Text>
                          </MenuItem>
                        ))}
                      </Box>
                    </Scroll>
                  </>
                )}
              </Box>
              <Box
                direction="Column"
                gap="100"
                style={{
                  padding: config.space.S200,
                  borderRadius: config.radii.R300,
                  background: 'rgba(255, 255, 255, 0.04)',
                }}
              >
                <Text size="T200">Preview</Text>
                <Text size="T200" priority="300">
                  {canAdd
                    ? `Matches messages with ${describeReactionPredicate(previewPredicate)}.`
                    : 'Select at least one field to add a filter.'}
                </Text>
              </Box>
              <Box gap="100" justifyContent="End">
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  onClick={handleClearDraft}
                >
                  <Text size="T200">Clear</Text>
                </Button>
                <Button
                  size="300"
                  variant="Primary"
                  fill="Soft"
                  radii="300"
                  disabled={!canAdd}
                  onClick={handleAdd}
                >
                  <Text size="T200">Add Filter</Text>
                </Button>
              </Box>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.reactions}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type HasButtonProps = {
  selectedHasTypes?: string[];
  onChange: (hasTypes?: string[]) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function HasButton({ selectedHasTypes, onChange, trigger }: HasButtonProps) {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleOptionClick = (key: string) => {
    if (selectedHasTypes?.includes(key)) {
      const next = selectedHasTypes.filter((item) => item !== key);
      onChange(next.length > 0 ? next : undefined);
      return;
    }
    onChange([...(selectedHasTypes ?? []), key]);
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface">
            <Header size="300" variant="Surface" style={{ padding: `0 ${config.space.S300}` }}>
              <Text size="L400">{FILTER_NAMES.has}</Text>
            </Header>
            <Line variant="Surface" size="300" />
            <div style={{ padding: config.space.S100 }}>
              {HAS_OPTIONS.map((option) => {
                const selected = selectedHasTypes?.includes(option.key);
                return (
                  <MenuItem
                    key={option.key}
                    onClick={() => handleOptionClick(option.key)}
                    variant="Surface"
                    size="300"
                    radii="300"
                    aria-pressed={selected}
                  >
                    <Text size="T300">{option.label}</Text>
                  </MenuItem>
                );
              })}
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          onClick={handleOpenMenu}
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
        >
          <Text size="T200">{FILTER_NAMES.has}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

// In the date and time formats and the zone chosen in Settings > General: the
// value is the wall clock the picker gave, in that zone.
const formatDateTimeChipLabel = (
  value: string,
  dateFormatString: string,
  hour24Clock: boolean,
  zone: TimeZone
): string => {
  const ts = parseDateTimeLocal(value, zone);
  if (ts === undefined) return value;
  return timeDateAndTime(ts, dateFormatString, hour24Clock, zone);
};

type DateFilterButtonProps = {
  label: string;
  value?: string;
  min?: string;
  max?: string;
  onChange: (value?: string) => void;
  /** What opens the picker, in place of its chip, as a row of the search bar's menu. */
  trigger?: PickerTrigger;
};
export function DateFilterButton({
  label,
  value,
  min,
  max,
  onChange,
  trigger,
}: DateFilterButtonProps) {
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [draftValue, setDraftValue] = useState(value ?? '');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const timeZone = useTimeZone();

  useEffect(() => {
    if (menuAnchor) {
      setDraftValue(value ?? '');
    }
  }, [menuAnchor, value]);

  if (value && !trigger) {
    return (
      <Chip
        variant="Success"
        radii="Pill"
        onClick={() => onChange(undefined)}
        before={<Icon size="50" src={Icons.RecentClock} />}
        after={<Icon size="50" src={Icons.Cross} />}
      >
        <Text size="T200">{`${label}: ${formatDateTimeChipLabel(
          value,
          dateFormatString,
          hour24Clock,
          timeZone
        )}`}</Text>
      </Chip>
    );
  }

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleSave = () => {
    onChange(draftValue || undefined);
    setMenuAnchor(undefined);
  };

  const handleClear = () => {
    setDraftValue('');
    onChange(undefined);
    setMenuAnchor(undefined);
  };

  return (
    <PopOut
      anchor={menuAnchor}
      align="Center"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setMenuAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface" style={{ width: toRem(280) }}>
            <Box direction="Column" gap="200" style={{ padding: config.space.S200 }}>
              <Text size="L400">{label}</Text>
              <Input
                type="datetime-local"
                size="300"
                variant="Background"
                radii="300"
                value={draftValue}
                min={min}
                max={max}
                onChange={(evt) => setDraftValue(evt.currentTarget.value)}
                before={<Icon size="100" src={Icons.RecentClock} />}
              />
              <Box gap="100" justifyContent="End">
                <Chip variant="Secondary" size="400" radii="Pill" outlined onClick={handleClear}>
                  <Text size="B300">Clear</Text>
                </Chip>
                <Chip variant="Primary" size="400" radii="Pill" outlined onClick={handleSave}>
                  <Text size="B300">Save</Text>
                </Chip>
              </Box>
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger(handleOpenMenu)
      ) : (
        <Chip
          variant="SurfaceVariant"
          radii="Pill"
          before={<Icon size="100" src={Icons.PlusCircle} />}
          onClick={handleOpenMenu}
        >
          <Text size="T200">{label}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

type SearchFiltersProps = {
  defaultRoomsFilterName: string;
  allowGlobal?: boolean;
  roomList: string[];
  selectedRooms?: string[];
  onSelectedRoomsChange: (selectedRooms?: string[]) => void;
  global?: boolean;
  onGlobalChange: (global?: boolean) => void;
  order?: string;
  onOrderChange: (order?: string) => void;
  showOrder?: boolean;
  allowOldest?: boolean;
  rankNote?: string;
  oldestNote?: string;
  encryptedFilters?: boolean;
  selectedSenders?: string[];
  onSelectedSendersChange?: (senders?: string[]) => void;
  selectedMentionedUserIds?: string[];
  onSelectedMentionedUserIdsChange?: (userIds?: string[]) => void;
  selectedDomains?: string[];
  onSelectedDomainsChange?: (domains?: string[]) => void;
  reactionFilters?: ReactionSearchFilter;
  onReactionFiltersChange?: (reactions?: ReactionSearchFilter) => void;
  mentionedUser?: boolean;
  onMentionedUserChange?: (enabled?: boolean) => void;
  mentionedRoom?: boolean;
  onMentionedRoomChange?: (enabled?: boolean) => void;
  selectedHasTypes?: string[];
  onSelectedHasTypesChange?: (hasTypes?: string[]) => void;
  afterDateTime?: string;
  onAfterDateTimeChange?: (value?: string) => void;
  beforeDateTime?: string;
  onBeforeDateTimeChange?: (value?: string) => void;
};
export function SearchFilters({
  defaultRoomsFilterName,
  allowGlobal,
  roomList,
  selectedRooms,
  onSelectedRoomsChange,
  global,
  order,
  onGlobalChange,
  onOrderChange,
  showOrder = true,
  allowOldest,
  rankNote,
  oldestNote,
  encryptedFilters,
  selectedSenders,
  onSelectedSendersChange,
  selectedMentionedUserIds,
  onSelectedMentionedUserIdsChange,
  selectedDomains,
  onSelectedDomainsChange,
  reactionFilters,
  onReactionFiltersChange,
  mentionedUser,
  onMentionedUserChange,
  mentionedRoom,
  onMentionedRoomChange,
  selectedHasTypes,
  onSelectedHasTypesChange,
  afterDateTime,
  onAfterDateTimeChange,
  beforeDateTime,
  onBeforeDateTimeChange,
}: SearchFiltersProps) {
  const roomStore = useRooms();
  const authorScope = selectedRooms ?? roomList;
  const nameOf = useContext(SearchNamesContext);

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Filter</Text>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: config.space.S200,
        }}
      >
        <Box
          grow="Yes"
          gap="200"
          wrap="Wrap"
          style={{
            minWidth: 0,
          }}
        >
          <Chip
            variant={!global ? 'Success' : 'Surface'}
            aria-pressed={!global}
            before={!global && <Icon size="100" src={Icons.Check} />}
            outlined
            onClick={() => onGlobalChange()}
          >
            <Text size="T200">{defaultRoomsFilterName}</Text>
          </Chip>
          {allowGlobal && (
            <Chip
              variant={global ? 'Success' : 'Surface'}
              aria-pressed={global}
              before={global && <Icon size="100" src={Icons.Check} />}
              outlined
              onClick={() => onGlobalChange(true)}
            >
              <Text size="T200">{FILTER_NAMES.global}</Text>
            </Chip>
          )}
          <Line
            style={{ margin: `${config.space.S100} 0` }}
            direction="Vertical"
            variant="Surface"
            size="300"
          />
          {selectedRooms?.map((roomId) => {
            const room = roomStore.get(roomId);
            if (!room) return null;

            return (
              <Chip
                key={roomId}
                variant="Success"
                onClick={() => onSelectedRoomsChange(selectedRooms.filter((rId) => rId !== roomId))}
                radii="Pill"
                before={
                  <Icon size="50" src={getRoomIconSrc(Icons, room.roomType, room.joinRule)} />
                }
                after={<Icon size="50" src={Icons.Cross} />}
              >
                <Text size="T200">{room.name}</Text>
              </Chip>
            );
          })}
          {selectedRooms && selectedRooms.length > 1 && (
            <Chip
              variant="Secondary"
              radii="Pill"
              outlined
              after={<Icon size="50" src={Icons.Cross} />}
              onClick={() => onSelectedRoomsChange(undefined)}
            >
              <Text size="T200">Clear</Text>
            </Chip>
          )}
          <SelectRoomButton
            roomList={roomList}
            selectedRooms={selectedRooms}
            onChange={onSelectedRoomsChange}
          />
          {encryptedFilters && (
            <>
              {selectedSenders?.map((sender) => (
                <Chip
                  key={sender}
                  title={sender}
                  variant="Success"
                  onClick={() =>
                    onSelectedSendersChange?.(
                      selectedSenders.filter((item) => item !== sender).length > 0
                        ? selectedSenders.filter((item) => item !== sender)
                        : undefined
                    )
                  }
                  radii="Pill"
                  before={<Icon size="50" src={Icons.User} />}
                  after={<Icon size="50" src={Icons.Cross} />}
                >
                  <Text size="T200">{nameOf(sender)}</Text>
                </Chip>
              ))}
              <SelectAuthorButton
                roomScope={authorScope}
                selectedSenders={selectedSenders}
                onChange={(next) => onSelectedSendersChange?.(next)}
              />
              {selectedMentionedUserIds?.map((userId) => (
                <Chip
                  key={userId}
                  title={userId}
                  variant="Success"
                  onClick={() =>
                    onSelectedMentionedUserIdsChange?.(
                      selectedMentionedUserIds.filter((item) => item !== userId).length > 0
                        ? selectedMentionedUserIds.filter((item) => item !== userId)
                        : undefined
                    )
                  }
                  radii="Pill"
                  before={<Icon size="50" src={Icons.User} />}
                  after={<Icon size="50" src={Icons.Cross} />}
                >
                  <Text size="T200">{nameOf(userId)}</Text>
                </Chip>
              ))}
              <SelectMentionButton
                roomScope={authorScope}
                selectedMentionedUserIds={selectedMentionedUserIds}
                onChange={(next) => onSelectedMentionedUserIdsChange?.(next)}
              />
              {selectedDomains?.map((domain) => (
                <Chip
                  key={domain}
                  variant="Success"
                  onClick={() =>
                    onSelectedDomainsChange?.(
                      selectedDomains.filter((item) => item !== domain).length > 0
                        ? selectedDomains.filter((item) => item !== domain)
                        : undefined
                    )
                  }
                  radii="Pill"
                  before={<Icon size="50" src={Icons.Link} />}
                  after={<Icon size="50" src={Icons.Cross} />}
                >
                  <Text size="T200">{domain}</Text>
                </Chip>
              ))}
              <SelectDomainButton
                roomScope={authorScope}
                selectedDomains={selectedDomains}
                onChange={(next) => onSelectedDomainsChange?.(next)}
              />
              {reactionFilters?.predicates.map((predicate) => (
                <Chip
                  key={getReactionPredicateKey(predicate)}
                  variant="Success"
                  onClick={() => {
                    const nextPredicates = reactionFilters.predicates.filter(
                      (item) => getReactionPredicateKey(item) !== getReactionPredicateKey(predicate)
                    );
                    onReactionFiltersChange?.(
                      nextPredicates.length > 0 ? { predicates: nextPredicates } : undefined
                    );
                  }}
                  radii="Pill"
                  before={
                    (predicate.reactions?.length ?? 0) > 0 ? (
                      <Box alignItems="Center" gap="0">
                        {(predicate.reactions ?? []).slice(0, 4).map((reaction) => (
                          <ReactionGlyph key={reaction.canonicalKey} reaction={reaction} />
                        ))}
                      </Box>
                    ) : (
                      <Icon size="50" src={Icons.User} />
                    )
                  }
                  after={<Icon size="50" src={Icons.Cross} />}
                >
                  <Text size="T200">{getReactionChipLabel(predicate)}</Text>
                </Chip>
              ))}
              <ReactionFilterButton
                roomScope={authorScope}
                reactionFilters={reactionFilters}
                onChange={(next) => onReactionFiltersChange?.(next)}
              />
              <Chip
                variant={mentionedUser ? 'Success' : 'Surface'}
                aria-pressed={mentionedUser}
                before={mentionedUser && <Icon size="100" src={Icons.Check} />}
                outlined
                onClick={() => onMentionedUserChange?.(mentionedUser ? undefined : true)}
              >
                <Text size="T200">{FILTER_NAMES.mentionedUser}</Text>
              </Chip>
              <Chip
                variant={mentionedRoom ? 'Success' : 'Surface'}
                aria-pressed={mentionedRoom}
                before={mentionedRoom && <Icon size="100" src={Icons.Check} />}
                outlined
                onClick={() => onMentionedRoomChange?.(mentionedRoom ? undefined : true)}
              >
                <Text size="T200">{FILTER_NAMES.mentionedRoom}</Text>
              </Chip>
              {selectedHasTypes?.map((key) => {
                const option = HAS_OPTIONS.find((item) => item.key === key);
                if (!option) return null;
                return (
                  <Chip
                    key={key}
                    variant="Success"
                    onClick={() =>
                      onSelectedHasTypesChange?.(
                        selectedHasTypes.filter((item) => item !== key).length > 0
                          ? selectedHasTypes.filter((item) => item !== key)
                          : undefined
                      )
                    }
                    radii="Pill"
                    after={<Icon size="50" src={Icons.Cross} />}
                  >
                    <Text size="T200">{option.label}</Text>
                  </Chip>
                );
              })}
              <HasButton
                selectedHasTypes={selectedHasTypes}
                onChange={(next) => onSelectedHasTypesChange?.(next)}
              />
              <DateFilterButton
                label={FILTER_NAMES.after}
                value={afterDateTime}
                max={beforeDateTime}
                onChange={(value) => onAfterDateTimeChange?.(value)}
              />
              <DateFilterButton
                label={FILTER_NAMES.before}
                value={beforeDateTime}
                min={afterDateTime}
                onChange={(value) => onBeforeDateTimeChange?.(value)}
              />
            </>
          )}
        </Box>
        {showOrder && (
          <div
            style={{
              flex: '0 0 auto',
              display: 'flex',
              alignSelf: 'flex-start',
            }}
          >
            <OrderButton
              order={order}
              onChange={onOrderChange}
              allowOldest={allowOldest}
              rankNote={rankNote}
              oldestNote={oldestNote}
            />
          </div>
        )}
      </div>
    </Box>
  );
}
