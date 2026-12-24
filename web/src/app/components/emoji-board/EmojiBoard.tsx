import React, {
  FocusEventHandler,
  MouseEventHandler,
  ReactNode,
  RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react';
import { PrimitiveAtom, useSetAtom } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import classNames from 'classnames';
import { Icons, Scroll, toRem } from 'folds';
import { useAccount, useReplica, useStreamItemsByKey } from '../../../backend/hooks';
import { ImagePack, ImageUsage, PackImageReader } from '../../plugins/custom-emoji';
import { emojiGroups, emojis } from '../../plugins/emoji-catalog';
import { getEmoticonSearchStr } from '../../plugins/utils';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../hooks/useAsyncSearch';
import { useDebounce } from '../../hooks/useDebounce';
import { useRelevantPacks } from '../../hooks/usePacks';
import { EmojiContext, RecentEmojiList, useRecentEmoji } from '../../hooks/useRecentEmoji';
import { useThrottle } from '../../hooks/useThrottle';
import { editableActiveElement } from '../../utils/dom';
import { preventScrollWithArrowKey, stopPropagation } from '../../utils/keyboard';
import { schedulePackMediaSweep } from '../../utils/pack-media-sweep';
import { useInDrawer } from '../drawer/Drawer';
import {
  BoardGroup,
  BoardItem,
  BoardLayout,
  DrawnGroup,
  EMOJI_SIZE,
  STICKER_SIZE,
  itemKeys,
} from './boardLayout';
import {
  CustomEmojiItem,
  EmojiBoardLayout,
  EmojiBoardTabs,
  EmojiGroup,
  EmojiItem,
  GroupButton,
  GroupName,
  NoStickerPacks,
  Preview,
  PreviewData,
  SearchInput,
  Sidebar,
  SidebarDivider,
  SidebarKinds,
  StickerItem,
  createPreviewDataAtom,
  getEmojiItemInfo,
} from './components';
import { EmojiBoardTab, EmojiItemInfo, EmojiType } from './types';
import { useBoardView } from './useBoardView';
import { useEmojiGroupIcons } from './useEmojiGroupIcons';
import { useEmojiGroupLabels } from './useEmojiGroupLabels';
import * as css from './components/styles.css';

const RECENT_GROUP = 'recent_group';
const SEARCH_GROUP = 'search_group';
const RECENT_LIMIT = 20;
const RESULT_LIMIT = 100;
const SEARCH_DELAY_MS = 200;
const PREVIEW_DELAY_MS = 200;

const SEARCH_OPTIONS: UseAsyncSearchOptions = { matchOptions: { contain: true } };

type EmojiGroupHolderProps = {
  contentScrollRef: RefObject<HTMLDivElement | null>;
  previewAtom: PrimitiveAtom<PreviewData | undefined>;
  children?: ReactNode;
  onGroupItemClick: MouseEventHandler;
};
/** What scrolls in the board. It tells the line at the bottom which item is pointed at. */
export function EmojiGroupHolder({
  contentScrollRef,
  previewAtom,
  children,
  onGroupItemClick,
}: EmojiGroupHolderProps) {
  const setPreview = useSetAtom(previewAtom);
  const show = useCallback(
    ({ type, data, shortcode }: EmojiItemInfo) =>
      setPreview((shown) =>
        shown?.data === data && shown.shortcode === shortcode ? shown : { type, data, shortcode }
      ),
    [setPreview]
  );
  const showSoon = useThrottle(show, { wait: PREVIEW_DELAY_MS });

  const itemOf = (target: EventTarget) => {
    const button = target instanceof Element && target.closest('button');
    return button ? getEmojiItemInfo(button) : undefined;
  };
  const onMouseMove: MouseEventHandler = (evt) => {
    const item = itemOf(evt.target);
    if (item) showSoon(item);
  };
  const onFocus: FocusEventHandler = (evt) => {
    const item = itemOf(evt.target);
    if (item) show(item);
  };

  return (
    <Scroll
      ref={contentScrollRef}
      className={css.Groups}
      size="400"
      hideTrack
      onKeyDown={preventScrollWithArrowKey}
      onMouseMove={onMouseMove}
      onFocus={onFocus}
      onClick={onGroupItemClick}
    >
      {children}
    </Scroll>
  );
}

type DrawnItemsProps = { drawn: DrawnGroup; layout: BoardLayout; sticker: boolean };
function DrawnItems({ drawn, layout, sticker }: DrawnItemsProps) {
  const { place, rowsBefore, items, held } = drawn;
  const { itemSize, perRow } = layout;
  const { group, boxTop, rows } = place;

  /** Where an item stands that is not among the drawn rows; a last row is in the middle. */
  const heldStyle = (index: number) => {
    const row = Math.floor(index / perRow);
    const inRow = Math.min(perRow, group.items.length - row * perRow);
    const left = (index % perRow) + (perRow - inRow) / 2;
    return {
      position: 'absolute',
      top: toRem(row * itemSize),
      left: toRem(left * itemSize),
    } as const;
  };
  const drawItem = (item: BoardItem, index: number) => {
    const key = group.keys[index];
    const style = index === held ? heldStyle(index) : undefined;
    if (!('url' in item)) return <EmojiItem key={key} emoji={item} style={style} />;
    const ImageItem = sticker ? StickerItem : CustomEmojiItem;
    return <ImageItem key={key} image={item} style={style} />;
  };

  return (
    <EmojiGroup
      id={group.id}
      label={group.name}
      className={css.PlacedGroup}
      style={{ top: toRem(boxTop) }}
      itemsStyle={{
        width: toRem(perRow * itemSize),
        height: toRem(rows * itemSize),
        paddingTop: toRem(rowsBefore * itemSize),
      }}
    >
      {items.map((index) => drawItem(group.items[index], index))}
    </EmojiGroup>
  );
}

/** What each pack is called: by its own name, else by its room's; null for a room not known. */
const usePackNames = (packs: ImagePack[]): (string | null)[] => {
  const roomIds = packs.flatMap(({ address }) => address?.roomId ?? []);
  const rooms = useStreamItemsByKey('rooms', {}, useAccount(), roomIds);
  const names = new Map(rooms.map((room) => [room?.roomId, room?.name]));
  return packs.map(({ meta, address }) => {
    if (meta.name) return meta.name;
    return address ? names.get(address.roomId) ?? null : 'Personal Pack';
  });
};

const byShortcode = new Intl.Collator();

/** The packs with anything for this tab. */
const usePackGroups = (usage: ImageUsage, roomId: string | undefined) => {
  const packs = useRelevantPacks(usage, roomId);
  const contents = useMemo(
    () =>
      packs.map((pack) => {
        const items = [...pack.getImages(usage)].sort((a, b) =>
          byShortcode.compare(a.shortcode, b.shortcode)
        );
        // Without a picture of its own it is known by the item it begins with here.
        const picture = pack.meta.avatar || items[0]?.url;
        return { id: pack.id, items, keys: itemKeys(items), picture };
      }),
    [packs, usage]
  );
  // The names as one text: a room that changes in anything else changes nothing here.
  const names = JSON.stringify(usePackNames(packs));
  return useMemo(() => {
    const nameOf: (string | null)[] = JSON.parse(names);
    return contents.map((content, index) => ({
      ...content,
      name: nameOf[index] ?? 'Unknown',
      buttonName: nameOf[index] ?? 'Unknown Pack',
    }));
  }, [contents, names]);
};

const useKindGroups = () => {
  const labels = useEmojiGroupLabels();
  const icons = useEmojiGroupIcons();
  return useMemo(
    () =>
      emojiGroups.map((group) => ({
        id: group.id,
        name: labels[group.id],
        items: group.emojis,
        keys: itemKeys(group.emojis),
        icon: icons[group.id],
      })),
    [labels, icons]
  );
};

const SLIGHT_SMILE: PreviewData = {
  type: EmojiType.Emoji,
  data: '🙂',
  shortcode: 'slight_smile',
};

export type EmojiBoardProps = {
  tab?: EmojiBoardTab;
  /** Offers the tabs. */
  onTabChange?: (tab: EmojiBoardTab) => void;
  /** Offers the packs of this room and of the spaces it is in, too. */
  roomId?: string;
  requestClose: () => void;
  returnFocusOnDeactivate?: boolean;
  onEmojiSelect?: (unicode: string, shortcode: string) => void;
  onCustomEmojiSelect?: (mxc: string, shortcode: string) => void;
  /** Says true to close the board itself, or to keep it. */
  onStickerSelect?: (
    mxc: string,
    shortcode: string,
    label: string,
    image?: PackImageReader
  ) => boolean;
  /** What is typed can be sent as a reaction, through `onCustomEmojiSelect`. */
  allowTextCustomEmoji?: boolean;
  suggestionContext?: EmojiContext;
  /** The board is a part of the page and fills its place, instead of standing over it. */
  inline?: boolean;
};

type ContentsProps = Omit<EmojiBoardProps, 'returnFocusOnDeactivate' | 'suggestionContext'> & {
  tab: EmojiBoardTab;
  recent: RecentEmojiList;
};
function Contents({
  tab,
  onTabChange,
  roomId,
  requestClose,
  onEmojiSelect,
  onCustomEmojiSelect,
  onStickerSelect,
  allowTextCustomEmoji,
  inline,
  recent,
}: ContentsProps) {
  const sticker = tab === EmojiBoardTab.Sticker;
  const packs = usePackGroups(sticker ? ImageUsage.Sticker : ImageUsage.Emoticon, roomId);
  const kinds = useKindGroups();

  const searched = useMemo(() => {
    const images: BoardItem[] = packs.flatMap(({ items }) => items);
    return sticker ? images : images.concat(emojis);
  }, [packs, sticker]);
  const [result, search] = useAsyncSearch(searched, getEmoticonSearchStr, SEARCH_OPTIONS, tab);
  const searchSoon = useDebounce(search, { wait: SEARCH_DELAY_MS });

  const groups = useMemo(() => {
    const all: BoardGroup[] = [];
    if (result) {
      const items = result.items.slice(0, RESULT_LIMIT);
      const name = items.length > 0 ? 'Search Results' : 'No Results found';
      all.push({ id: SEARCH_GROUP, name, items, keys: itemKeys(items), first: true });
    }
    if (sticker) return all.concat(packs);
    all.push({ id: RECENT_GROUP, name: 'Recent', items: recent, keys: itemKeys(recent) });
    return all.concat(packs, kinds);
  }, [result, sticker, recent, packs, kinds]);

  const { scrollRef, listRef, gaugeRef, layout, drawn, standsAt, goTo } = useBoardView(
    groups,
    sticker ? STICKER_SIZE : EMOJI_SIZE,
    `${tab} ${result?.query ?? ''}`
  );
  const previewAtom = useMemo(
    () => createPreviewDataAtom(sticker ? undefined : SLIGHT_SMILE),
    [sticker]
  );

  const imageOf = ({ data, shortcode }: EmojiItemInfo) =>
    searched.find(
      (item): item is PackImageReader =>
        'url' in item && item.url === data && item.shortcode === shortcode
    );
  const onItemClick: MouseEventHandler = (evt) => {
    const button = evt.target instanceof Element && evt.target.closest('button');
    const item = button ? getEmojiItemInfo(button) : undefined;
    if (!item) return;
    // Some hosts close a board themselves once a sticker is on its way.
    let stays = evt.shiftKey || evt.altKey;
    if (item.type === EmojiType.Sticker) {
      const taken = onStickerSelect?.(item.data, item.shortcode, item.label, imageOf(item));
      stays ||= taken === true;
    } else {
      const select = item.type === EmojiType.Emoji ? onEmojiSelect : onCustomEmojiSelect;
      select?.(item.data, item.shortcode);
      stays ||= !!inline;
    }
    if (!stays) requestClose();
  };
  const onTextReaction = (text: string) => {
    onCustomEmojiSelect?.(text, text);
    requestClose();
  };

  const packButtons = packs.map(({ id, buttonName, picture }) => (
    <GroupButton
      key={id}
      id={id}
      label={buttonName}
      image={picture}
      active={standsAt === id}
      onSelect={goTo}
    />
  ));
  return (
    <EmojiBoardLayout
      header={
        <>
          {onTabChange && <EmojiBoardTabs tab={tab} onTabChange={onTabChange} />}
          <SearchInput
            query={result?.query}
            allowTextCustomEmoji={allowTextCustomEmoji}
            onChange={(evt) => searchSoon(evt.target.value)}
            onTextReactionSelect={onTextReaction}
          />
        </>
      }
      sidebar={
        sticker ? (
          <Sidebar>{packButtons}</Sidebar>
        ) : (
          <Sidebar>
            <GroupButton
              id={RECENT_GROUP}
              label="Recent"
              image={Icons.RecentClock}
              active={standsAt === RECENT_GROUP}
              onSelect={goTo}
            />
            {packs.length > 0 && <SidebarDivider />}
            {packButtons}
            <SidebarKinds>
              <SidebarDivider />
              {kinds.map(({ id, name, icon }) => (
                <GroupButton
                  key={id}
                  id={id}
                  label={name}
                  image={icon}
                  active={standsAt === id}
                  onSelect={goTo}
                />
              ))}
            </SidebarKinds>
          </Sidebar>
        )
      }
    >
      <EmojiGroupHolder
        contentScrollRef={scrollRef}
        previewAtom={previewAtom}
        onGroupItemClick={onItemClick}
      >
        <div ref={listRef} style={{ position: 'relative', height: toRem(layout.height) }}>
          <GroupName ref={gaugeRef} className={css.NameGauge} />
          {drawn.map((group) => (
            <DrawnItems
              key={group.place.group.id}
              drawn={group}
              layout={layout}
              sticker={sticker}
            />
          ))}
        </div>
        {sticker && packs.length === 0 && <NoStickerPacks />}
      </EmojiGroupHolder>
      <Preview previewAtom={previewAtom} />
    </EmojiBoardLayout>
  );
}

const arrows = (keys: string[]) => (evt: KeyboardEvent) =>
  !editableActiveElement() && isKeyHotkey(keys, evt);
const isForward = arrows(['arrowdown', 'arrowright']);
const isBackward = arrows(['arrowup', 'arrowleft']);

/** Offers the emoji and the stickers the user can send, to pick one. */
export function EmojiBoard({
  tab = EmojiBoardTab.Emoji,
  requestClose,
  returnFocusOnDeactivate,
  suggestionContext = 'message',
  inline = false,
  ...props
}: EmojiBoardProps) {
  const replica = useReplica();
  // Held here, so that it is the same after a look at the stickers.
  const recent = useRecentEmoji(RECENT_LIMIT, suggestionContext, true);
  // The focus trap keeps the options it was made with.
  const close = useRef(requestClose);
  close.current = requestClose;
  // A sheet has the keys, the focus and its backdrop itself.
  const inSheet = useInDrawer() && !inline;

  useEffect(() => schedulePackMediaSweep(replica), [replica]);
  useEffect(() => (inSheet ? () => close.current() : undefined), [inSheet]);

  const board = (
    <div className={classNames(css.Base, inline && css.BaseInline)}>
      <Contents
        // Over the page each tab starts anew; in it, what is typed stays.
        key={inline ? undefined : tab}
        {...props}
        tab={tab}
        requestClose={requestClose}
        inline={inline}
        recent={recent}
      />
    </div>
  );
  if (inline || inSheet) return board;
  return (
    <FocusTrap
      focusTrapOptions={{
        // The search box takes the focus by itself where it should.
        initialFocus: false,
        returnFocusOnDeactivate: !!returnFocusOnDeactivate,
        onDeactivate: () => close.current(),
        clickOutsideDeactivates: true,
        allowOutsideClick: true,
        escapeDeactivates: stopPropagation,
        isKeyForward: isForward,
        isKeyBackward: isBackward,
      }}
    >
      {board}
    </FocusTrap>
  );
}
