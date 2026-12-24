import React, {
  ChangeEventHandler,
  FocusEventHandler,
  MouseEventHandler,
  ReactNode,
  RefObject,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, config, Icons, Scroll } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import { atom, PrimitiveAtom, useAtom, useSetAtom } from 'jotai';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { IEmoji } from '../../plugins/emoji';
import { emojiGroups, emojis } from '../../plugins/emoji-catalog';
import { useEmojiGroupLabels } from './useEmojiGroupLabels';
import { useEmojiGroupIcons } from './useEmojiGroupIcons';
import { preventScrollWithArrowKey, stopPropagation } from '../../utils/keyboard';
import { useRelevantPacks } from '../../hooks/usePacks';
import { useRooms } from '../../hooks/useRooms';
import { Rooms } from '../../state/rooms';
import { editableActiveElement, targetFromEvent } from '../../utils/dom';
import { useAsyncSearch, UseAsyncSearchOptions } from '../../hooks/useAsyncSearch';
import { useDebounce } from '../../hooks/useDebounce';
import { useLongPress } from '../../hooks/useLongPress';
import { useThrottle } from '../../hooks/useThrottle';
import { EmojiContext, useRecentEmoji } from '../../hooks/useRecentEmoji';
import { useReplica } from '../../../backend/hooks';
import { schedulePackMediaSweep } from '../../utils/pack-media-sweep';
import { ImagePack, ImageUsage, PackImageReader } from '../../plugins/custom-emoji';
import { getEmoticonSearchStr } from '../../plugins/utils';
import {
  SearchInput,
  EmojiBoardTabs,
  SidebarStack,
  SidebarDivider,
  Sidebar,
  NoStickerPacks,
  createPreviewDataAtom,
  Preview,
  PreviewData,
  EmojiItem,
  StickerItem,
  CustomEmojiItem,
  ImageGroupIcon,
  GroupIcon,
  getEmojiItemInfo,
  EmojiGroup,
  EmojiBoardLayout,
} from './components';
import * as css from './components/styles.css';
import { EmojiBoardTab, EmojiItemInfo, EmojiType } from './types';
import { VirtualTile } from '../virtualizer';
import { useInDrawer } from '../drawer/Drawer';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import { MessageEmojisViewer } from '../../features/room/message/MessageEmojisViewer';

const RECENT_GROUP_ID = 'recent_group';

/** What a pack is called where it has no name of its own. */
const packLabel = (rooms: Rooms, pack: ImagePack): string | undefined =>
  pack.meta.name || (pack.address ? rooms.get(pack.address.roomId)?.name : 'Personal Pack');

const SEARCH_GROUP_ID = 'search_group';

type EmojiGroupItem = {
  id: string;
  name: string;
  items: Array<IEmoji | PackImageReader>;
};
type StickerGroupItem = {
  id: string;
  name: string;
  items: Array<PackImageReader>;
};

const useGroups = (
  tab: EmojiBoardTab,
  imagePacks: ImagePack[],
  suggestionContext: EmojiContext
): [EmojiGroupItem[], StickerGroupItem[]] => {
  const rooms = useRooms();

  const recentEmojis = useRecentEmoji(20, suggestionContext, true);
  const labels = useEmojiGroupLabels();

  const emojiGroupItems = useMemo(() => {
    const g: EmojiGroupItem[] = [];
    if (tab !== EmojiBoardTab.Emoji) return g;

    g.push({
      id: RECENT_GROUP_ID,
      name: 'Recent',
      items: recentEmojis,
    });

    imagePacks.forEach((pack) => {
      g.push({
        id: pack.id,
        name: packLabel(rooms, pack) ?? 'Unknown',
        items: pack
          .getImages(ImageUsage.Emoticon)
          .sort((a, b) => a.shortcode.localeCompare(b.shortcode)),
      });
    });

    emojiGroups.forEach((group) => {
      g.push({
        id: group.id,
        name: labels[group.id],
        items: group.emojis,
      });
    });

    return g;
  }, [rooms, recentEmojis, labels, imagePacks, tab]);

  const stickerGroupItems = useMemo(() => {
    const g: StickerGroupItem[] = [];
    if (tab !== EmojiBoardTab.Sticker) return g;

    imagePacks.forEach((pack) => {
      g.push({
        id: pack.id,
        name: packLabel(rooms, pack) ?? 'Unknown',
        items: pack
          .getImages(ImageUsage.Sticker)
          .sort((a, b) => a.shortcode.localeCompare(b.shortcode)),
      });
    });

    return g;
  }, [rooms, imagePacks, tab]);

  return [emojiGroupItems, stickerGroupItems];
};

type GroupItemsProps = {
  tab: EmojiBoardTab;
  items: Array<IEmoji | PackImageReader>;
};
function AllItems({ tab, items }: GroupItemsProps) {
  const renderItem = (emoji: IEmoji | PackImageReader, index: number) => {
    if ('unicode' in emoji) {
      return <EmojiItem key={emoji.unicode + index} emoji={emoji} />;
    }
    if (tab === EmojiBoardTab.Sticker) {
      return <StickerItem key={emoji.shortcode + index} image={emoji} />;
    }
    return <CustomEmojiItem key={emoji.shortcode + index} image={emoji} />;
  };
  return <>{items.map(renderItem)}</>;
}
/** The items of a group, which can be thousands: drawn again only when they change. */
const GroupItems = memo(AllItems);

// Sidebar avatars share the same visibility, animation and cache policy as items.
type PackAvatarIconProps = {
  active: boolean;
  id: string;
  label: string;
  avatarMxcUrl?: string;
  onClick: (id: string) => void;
};
function PackAvatarIcon({ active, id, label, avatarMxcUrl, onClick }: PackAvatarIconProps) {
  return (
    <ImageGroupIcon active={active} id={id} label={label} mxc={avatarMxcUrl} onClick={onClick} />
  );
}

type EmojiSidebarProps = {
  activeGroupAtom: PrimitiveAtom<string | undefined>;
  packs: ImagePack[];
  onScrollToGroup: (groupId: string) => void;
};
function EmojiSidebar({ activeGroupAtom, packs, onScrollToGroup }: EmojiSidebarProps) {
  const rooms = useRooms();

  const [activeGroupId, setActiveGroupId] = useAtom(activeGroupAtom);
  const usage = ImageUsage.Emoticon;
  const labels = useEmojiGroupLabels();
  const icons = useEmojiGroupIcons();

  const handleScrollToGroup = (groupId: string) => {
    setActiveGroupId(groupId);
    onScrollToGroup(groupId);
  };

  return (
    <Sidebar>
      <SidebarStack>
        <GroupIcon
          active={activeGroupId === RECENT_GROUP_ID}
          id={RECENT_GROUP_ID}
          label="Recent"
          icon={Icons.RecentClock}
          onClick={handleScrollToGroup}
        />
      </SidebarStack>
      {packs.length > 0 && (
        <SidebarStack>
          <SidebarDivider />
          {packs.map((pack) => (
            <PackAvatarIcon
              key={pack.id}
              active={activeGroupId === pack.id}
              id={pack.id}
              label={packLabel(rooms, pack) ?? 'Unknown Pack'}
              avatarMxcUrl={pack.getAvatarUrl(usage)}
              onClick={handleScrollToGroup}
            />
          ))}
        </SidebarStack>
      )}
      <SidebarStack
        style={{
          position: 'sticky',
          bottom: '-67%',
          zIndex: 1,
        }}
      >
        <SidebarDivider />
        {emojiGroups.map((group) => (
          <GroupIcon
            key={group.id}
            active={activeGroupId === group.id}
            id={group.id}
            label={labels[group.id]}
            icon={icons[group.id]}
            onClick={handleScrollToGroup}
          />
        ))}
      </SidebarStack>
    </Sidebar>
  );
}

type StickerSidebarProps = {
  activeGroupAtom: PrimitiveAtom<string | undefined>;
  packs: ImagePack[];
  onScrollToGroup: (groupId: string) => void;
};
function StickerSidebar({ activeGroupAtom, packs, onScrollToGroup }: StickerSidebarProps) {
  const rooms = useRooms();

  const [activeGroupId, setActiveGroupId] = useAtom(activeGroupAtom);
  const usage = ImageUsage.Sticker;

  const handleScrollToGroup = (groupId: string) => {
    setActiveGroupId(groupId);
    onScrollToGroup(groupId);
  };

  return (
    <Sidebar>
      <SidebarStack>
        {packs.map((pack) => (
          <PackAvatarIcon
            key={pack.id}
            active={activeGroupId === pack.id}
            id={pack.id}
            label={packLabel(rooms, pack) ?? 'Unknown Pack'}
            avatarMxcUrl={pack.getAvatarUrl(usage)}
            onClick={handleScrollToGroup}
          />
        ))}
      </SidebarStack>
    </Sidebar>
  );
}

/** The picture of a pack that was pressed; the emojis of every device are none. */
const itemOf = (target: EventTarget | null): Element | undefined =>
  (target instanceof Element && target.closest('button[data-emoji-data^="mxc://"]')) || undefined;

const isPackItem = (target: Element): boolean => !!itemOf(target);

type EmojiGroupHolderProps = {
  contentScrollRef: RefObject<HTMLDivElement | null>;
  previewAtom: PrimitiveAtom<PreviewData | undefined>;
  children?: ReactNode;
  onGroupItemClick: MouseEventHandler;
  /** A right click, the menu key or a finger held on one; whether it was taken. */
  onGroupItemLook: (item: Element, touch: boolean) => boolean;
};
export function EmojiGroupHolder({
  contentScrollRef,
  previewAtom,
  onGroupItemClick,
  onGroupItemLook,
  children,
}: EmojiGroupHolderProps) {
  const setPreviewData = useSetAtom(previewAtom);

  const handleEmojiPreview = useCallback(
    (element: HTMLButtonElement) => {
      const emojiInfo = getEmojiItemInfo(element);
      if (!emojiInfo) return;

      setPreviewData({
        key: emojiInfo.data,
        shortcode: emojiInfo.shortcode,
      });
    },
    [setPreviewData]
  );

  const throttleEmojiHover = useThrottle(handleEmojiPreview, {
    wait: 200,
    immediate: true,
  });

  const handleEmojiHover: MouseEventHandler = (evt) => {
    const targetEl = targetFromEvent(evt.nativeEvent, 'button') as HTMLButtonElement | undefined;
    if (!targetEl) return;
    throttleEmojiHover(targetEl);
  };

  // Not every browser tells of a finger held as of a right click.
  const hold = useLongPress(
    useCallback(
      ({ x, y }) => {
        const item = itemOf(document.elementFromPoint(x, y));
        if (item) onGroupItemLook(item, true);
      },
      [onGroupItemLook]
    ),
    { ignoreInteractive: false, holds: isPackItem }
  );

  const handleEmojiFocus: FocusEventHandler = (evt) => {
    const targetEl = evt.target as HTMLButtonElement;
    handleEmojiPreview(targetEl);
  };

  return (
    <Scroll ref={contentScrollRef} size="400" onKeyDown={preventScrollWithArrowKey} hideTrack>
      <Box
        onClick={onGroupItemClick}
        {...hold}
        onContextMenu={(evt) => {
          const item = itemOf(evt.target);
          if (item && onGroupItemLook(item, false)) evt.preventDefault();
        }}
        onMouseMove={handleEmojiHover}
        onFocus={handleEmojiFocus}
        direction="Column"
      >
        {children}
      </Box>
    </Scroll>
  );
}

const DefaultEmojiPreview: PreviewData = { key: '🙂', shortcode: 'slight_smile' };

// Without a limit: it would end the search at so many hits in the packs, with
// better ones among the emoji behind them.
const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: {
    contain: true,
  },
};

const VIRTUAL_OVER_SCAN = 2;

/**
 * Notes which items are in sight, before packs change. The answer brings the
 * top one that is still there back to where it stood; at the very top, the
 * board stays at the top.
 */
const keepView = (view: HTMLElement): (() => void) => {
  if (view.scrollTop <= 0) {
    return () => {
      view.scrollTo({ top: 0 });
    };
  }
  const edge = view.getBoundingClientRect();
  const seen: [selector: string, top: number][] = [];
  view.querySelectorAll('[data-group-id]').forEach((group) => {
    const box = group.getBoundingClientRect();
    if (box.bottom <= edge.top || box.top >= edge.bottom) return;
    group.querySelectorAll('[data-emoji-data]').forEach((item) => {
      const { top, bottom } = item.getBoundingClientRect();
      if (bottom <= edge.top || top >= edge.bottom) return;
      const is = (element: Element, name: string) =>
        `[${name}="${CSS.escape(element.getAttribute(name) ?? '')}"]`;
      const selector = `${is(item, 'data-emoji-data')}${is(item, 'data-emoji-shortcode')}`;
      seen.push([`${is(group, 'data-group-id')} ${selector}`, top - edge.top]);
    });
  });
  return () => {
    seen.some(([selector, top]) => {
      const item = view.querySelector(selector);
      if (!item) return false;
      const moved = item.getBoundingClientRect().top - view.getBoundingClientRect().top - top;
      if (Math.abs(moved) >= 1) view.scrollBy({ top: moved });
      return true;
    });
  };
};

export type EmojiBoardProps = {
  tab?: EmojiBoardTab;
  onTabChange?: (tab: EmojiBoardTab) => void;
  /** The room whose packs, and whose spaces' packs, are offered. */
  roomId?: string;
  requestClose: () => void;
  returnFocusOnDeactivate?: boolean;
  onEmojiSelect?: (unicode: string, shortcode: string) => void;
  onCustomEmojiSelect?: (mxc: string, shortcode: string) => void;
  /** Return true when the caller owns closing the board. */
  onStickerSelect?: (
    mxc: string,
    shortcode: string,
    label: string,
    image?: PackImageReader
  ) => boolean;
  allowTextCustomEmoji?: boolean;
  /** Which of the emoji the user uses most lead the board. */
  suggestionContext?: EmojiContext;
  /**
   * Render to fill an inline host panel (mobile keyboard-swap) rather than the
   * fixed-size popover/drawer. Disables the focus trap so it never steals focus
   * from the composer (which would re-raise the soft keyboard) and stretches the
   * layout to the panel.
   */
  inline?: boolean;
};

export function EmojiBoard({
  tab = EmojiBoardTab.Emoji,
  onTabChange,
  roomId,
  requestClose,
  returnFocusOnDeactivate,
  onEmojiSelect,
  onCustomEmojiSelect,
  onStickerSelect,
  allowTextCustomEmoji,
  suggestionContext = 'message',
  inline = false,
}: EmojiBoardProps) {
  const inDrawer = useInDrawer();

  const emojiTab = tab === EmojiBoardTab.Emoji;
  const usage = emojiTab ? ImageUsage.Emoticon : ImageUsage.Sticker;

  const previewAtom = useMemo(
    () => createPreviewDataAtom(emojiTab ? DefaultEmojiPreview : undefined),
    [emojiTab]
  );
  const activeGroupIdAtom = useMemo(() => atom<string | undefined>(undefined), []);
  const setActiveGroupId = useSetAtom(activeGroupIdAtom);
  const imagePacks = useRelevantPacks(usage, roomId);
  const [emojiGroupItems, stickerGroupItems] = useGroups(tab, imagePacks, suggestionContext);

  // Pictures of packs that no account refers to any more are cleared from
  // the device in an idle moment after the board opens.
  const replica = useReplica();
  useEffect(() => {
    schedulePackMediaSweep(replica);
  }, [replica]);
  const groups = emojiTab ? emojiGroupItems : stickerGroupItems;

  const searchList = useMemo(() => {
    let list: Array<PackImageReader | IEmoji> = [];
    list = list.concat(imagePacks.flatMap((pack) => pack.getImages(usage)));
    if (emojiTab) list = list.concat(emojis);
    return list;
  }, [emojiTab, usage, imagePacks]);

  const [result, search, resetSearch] = useAsyncSearch(
    searchList,
    getEmoticonSearchStr,
    SEARCH_OPTIONS
  );

  const searchedItems = result?.items.slice(0, 100);
  // A popup's search box is new on each tab (keyed by it), so a tab switch,
  // the user's act, clears the query with it. Inline keeps the box and its
  // query, and the hook searches the new tab's list for it.
  useEffect(() => {
    if (!inline) resetSearch();
  }, [tab, inline, resetSearch]);

  const handleOnChange: ChangeEventHandler<HTMLInputElement> = useDebounce(
    useCallback(
      (evt) => {
        // The box of a tab that was left meanwhile: its text went with it.
        if (!evt.target.isConnected) return;
        const term = evt.target.value;
        if (term) search(term);
        else resetSearch();
      },
      [search, resetSearch]
    ),
    { wait: 200 }
  );

  const contentScrollRef = useRef<HTMLDivElement>(null);
  const virtualBaseRef = useRef<HTMLDivElement>(null);
  // How far down the groups start: below what a search found.
  const [groupsTop, setGroupsTop] = useState(0);
  const virtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => contentScrollRef.current,
    estimateSize: () => 40,
    overscan: VIRTUAL_OVER_SCAN,
    scrollMargin: groupsTop,
    // A group keeps its size and its elements when packs above it come or go.
    getItemKey: useCallback((index: number) => `${tab} ${groups[index].id}`, [tab, groups]),
  });
  const vItems = virtualizer.getVirtualItems();
  useLayoutEffect(() => {
    const scrollElement = contentScrollRef.current;
    const base = virtualBaseRef.current;
    if (!scrollElement || !base) return;
    const { top } = scrollElement.getBoundingClientRect();
    setGroupsTop(Math.round(base.getBoundingClientRect().top - top + scrollElement.scrollTop));
  }, [result, vItems]);

  // Packs that change leave the board where the user has scrolled to. Only
  // the user's own act, another query or another tab, takes it to the top.
  const drawn = useRef({ groups, result });
  const kept = useRef<() => void>(undefined);
  const changed =
    (drawn.current.groups !== groups || drawn.current.result !== result) &&
    drawn.current.result?.query === result?.query;
  const keep = changed && contentScrollRef.current ? keepView(contentScrollRef.current) : undefined;
  useLayoutEffect(() => {
    drawn.current = { groups, result };
    if (keep) {
      kept.current = keep;
      // The groups are measured, and moved for it, by the next frame.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (kept.current === keep) kept.current = undefined;
        })
      );
    }
    kept.current?.();
  });

  const handleGroupItemClick: MouseEventHandler = (evt) => {
    const targetEl = targetFromEvent(evt.nativeEvent, 'button');
    const emojiInfo = targetEl && getEmojiItemInfo(targetEl);
    if (!emojiInfo) return;

    if (emojiInfo.type === EmojiType.Emoji) {
      onEmojiSelect?.(emojiInfo.data, emojiInfo.shortcode);
    }
    if (emojiInfo.type === EmojiType.CustomEmoji) {
      onCustomEmojiSelect?.(emojiInfo.data, emojiInfo.shortcode);
    }
    if (emojiInfo.type === EmojiType.Sticker) {
      const image = imagePacks
        .flatMap((pack) => pack.getImages(ImageUsage.Sticker))
        .find((entry) => entry.url === emojiInfo.data && entry.shortcode === emojiInfo.shortcode);
      if (onStickerSelect?.(emojiInfo.data, emojiInfo.shortcode, emojiInfo.label, image)) return;
    }
    // Inline (mobile keyboard-swap) keeps the board open after picking an emoji
    // so you can add several without it collapsing and dropping the composer.
    // Stickers send immediately, so they still close. Desktop closes on any pick.
    const keepOpen = inline && emojiInfo.type !== EmojiType.Sticker;
    if (!evt.altKey && !evt.shiftKey && !keepOpen) requestClose();
  };

  // The picture of a pack that is looked at by itself, over the board.
  const [looked, setLooked] = useState<EmojiItemInfo & { touch: boolean }>();
  const handleGroupItemLook = useCallback((item: Element, touch: boolean): boolean => {
    const info = getEmojiItemInfo(item);
    if (info) setLooked({ ...info, touch });
    return !!info;
  }, []);
  const closeLooked = () => setLooked(undefined);

  const handleTextCustomEmojiSelect = (textEmoji: string) => {
    onCustomEmojiSelect?.(textEmoji, textEmoji);
    requestClose();
  };

  const handleScrollToGroup = (groupId: string) => {
    const groupIndex = groups.findIndex((group) => group.id === groupId);
    virtualizer.scrollToIndex(groupIndex, { align: 'start' });
  };

  // sync active sidebar tab with scroll
  useEffect(() => {
    const scrollElement = contentScrollRef.current;
    if (scrollElement) {
      const { scrollTop } = scrollElement;
      const inViewVItem = vItems.find((vItem) => scrollTop < vItem.end);

      const group = inViewVItem ? groups[inViewVItem?.index] : undefined;
      setActiveGroupId(group?.id);
    }
  }, [vItems, groups, setActiveGroupId, result?.query]);

  // reset scroll position on search
  useEffect(() => {
    const scrollElement = contentScrollRef.current;
    if (scrollElement) {
      scrollElement.scrollTo({ top: 0 });
    }
  }, [result?.query]);

  // reset scroll position on tab change
  useEffect(() => {
    virtualizer.scrollToOffset(0);
  }, [tab, virtualizer]);

  return (
    <FocusTrap
      active={!inline}
      paused={inDrawer}
      focusTrapOptions={{
        returnFocusOnDeactivate,
        initialFocus: false,
        onDeactivate: requestClose,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        isKeyForward: (evt: KeyboardEvent) =>
          !editableActiveElement() && isKeyHotkey(['arrowdown', 'arrowright'], evt),
        isKeyBackward: (evt: KeyboardEvent) =>
          !editableActiveElement() && isKeyHotkey(['arrowup', 'arrowleft'], evt),
        escapeDeactivates: stopPropagation,
      }}
    >
      <EmojiBoardLayout
        className={inline ? css.BaseInline : undefined}
        header={
          <Box direction="Column" gap="200">
            {onTabChange && <EmojiBoardTabs tab={tab} onTabChange={onTabChange} />}
            <SearchInput
              // Remount per tab on desktop to clear the box when switching. On
              // the inline mobile board, keep it mounted across tab switches so
              // it doesn't lose focus and dismiss the soft keyboard; the search
              // is re-run for the new tab by the effect below instead.
              key={inline ? 'search' : tab}
              query={result?.query}
              onChange={handleOnChange}
              allowTextCustomEmoji={allowTextCustomEmoji}
              onTextCustomEmojiSelect={handleTextCustomEmojiSelect}
            />
          </Box>
        }
        sidebar={
          emojiTab ? (
            <EmojiSidebar
              activeGroupAtom={activeGroupIdAtom}
              packs={imagePacks}
              onScrollToGroup={handleScrollToGroup}
            />
          ) : (
            <StickerSidebar
              activeGroupAtom={activeGroupIdAtom}
              packs={imagePacks}
              onScrollToGroup={handleScrollToGroup}
            />
          )
        }
      >
        <Box grow="Yes">
          <EmojiGroupHolder
            key={tab}
            contentScrollRef={contentScrollRef}
            previewAtom={previewAtom}
            onGroupItemClick={handleGroupItemClick}
            onGroupItemLook={handleGroupItemLook}
          >
            {searchedItems && (
              <EmojiGroup
                id={SEARCH_GROUP_ID}
                label={searchedItems.length ? 'Search Results' : 'No Results found'}
              >
                <GroupItems tab={tab} items={searchedItems} />
              </EmojiGroup>
            )}
            <div
              ref={virtualBaseRef}
              style={{
                position: 'relative',
                height: virtualizer.getTotalSize(),
              }}
            >
              {vItems.map((vItem) => {
                const group = groups[vItem.index];

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    style={{ top: vItem.start - groupsTop, paddingTop: config.space.S200 }}
                    ref={virtualizer.measureElement}
                    key={vItem.key}
                  >
                    <EmojiGroup key={group.id} id={group.id} label={group.name}>
                      <GroupItems tab={tab} items={group.items} />
                    </EmojiGroup>
                  </VirtualTile>
                );
              })}
            </div>
            {tab === EmojiBoardTab.Sticker && groups.length === 0 && <NoStickerPacks />}
          </EmojiGroupHolder>
        </Box>
        <Preview previewAtom={previewAtom} />
        {looked && (
          <DrawerOrModal
            open
            requestClose={closeLooked}
            scope="board-emoji"
            label={looked.type === EmojiType.Sticker ? 'Sticker' : 'Emoji'}
            forceDrawer={looked.touch}
            drawerMaxWidth={480}
            modalFlexHeight
          >
            <MessageEmojisViewer
              emojis={[{ mxc: looked.data, shortcode: looked.shortcode, body: looked.label }]}
              sticker={looked.type === EmojiType.Sticker}
              requestClose={closeLooked}
            />
          </DrawerOrModal>
        )}
      </EmojiBoardLayout>
    </FocusTrap>
  );
}
