import React, { ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RectCords } from 'folds';
import { EmojiBoard } from '../../../components/emoji-board';
import { PopOut } from '../../../components/popout';
import { useHeldWhile } from '../../../hooks/useHeldWhile';
import { ItemMenu } from './ItemMenu';
import { ItemRights, MenuKind, MenuOffers, offersOf } from './menuOffers';
import type { InTimeline } from './useSendActs';

/** What opened it: decides where it hangs, and whether the row's bar gives way to it. */
type OpenedBy = 'bar' | 'button' | 'point' | 'finger';
type Opened = {
  what: 'menu' | 'picker';
  anchor: RectCords;
  by: OpenedBy;
  itemId: string;
  /** The item was deleted then already. */
  deleted: boolean;
};

const CLOSED = {} as MenuOffers;

/** The menu of an item and the picker for a reaction to it: only one of them is open. */
export const useItemMenu = (place: InTimeline, rights: ItemRights, kind: MenuKind) => {
  const { roomId, item } = place;
  const [opened, setOpened] = useState<Opened>();
  const deleted = item.body.t === 'redacted';
  if (opened && opened.itemId !== item.id) setOpened(undefined);
  else if (opened?.what === 'menu' && deleted && !opened.deleted) setOpened(undefined);

  const latestRef = useRef({ item, rights });
  useLayoutEffect(() => {
    latestRef.current = { item, rights };
  });
  const latest = useCallback(() => latestRef.current, []);

  const menuOpen = opened?.what === 'menu';
  const offers = useHeldWhile(menuOpen, menuOpen ? offersOf(item, rights, kind) : CLOSED);

  const open = (what: Opened['what'], anchor: RectCords, by: OpenedBy) =>
    setOpened({ what, anchor, by, itemId: item.id, deleted });
  // The one closes as it goes, when the other may be there already.
  const close = useCallback(
    (what: Opened['what']) => setOpened((now) => (now?.what === what ? undefined : now)),
    []
  );
  const closeMenu = useCallback(() => close('menu'), [close]);

  let content: ReactNode;
  if (opened?.what === 'menu') {
    content = (
      <ItemMenu
        {...place}
        offers={offers}
        latest={latest}
        onClose={closeMenu}
        onAddReaction={() => open('picker', opened.anchor, opened.by)}
      />
    );
  } else if (opened) {
    const react = (key: string, shortcode: string) =>
      latest().rights.onReactionToggle?.(item.id, key, shortcode);
    content = (
      <EmojiBoard
        roomId={roomId}
        suggestionContext="reaction"
        allowTextCustomEmoji
        returnFocusOnDeactivate={false}
        onEmojiSelect={react}
        onCustomEmojiSelect={react}
        requestClose={() => close('picker')}
      />
    );
  }

  const node = opened && (
    <PopOut
      key={opened.what}
      anchor={opened.anchor}
      position="Bottom"
      align={opened.by === 'bar' ? 'End' : 'Start'}
      offset={opened.by === 'point' || opened.by === 'finger' ? 0 : undefined}
      wideSheet={opened.what === 'picker'}
      content={content}
    >
      {null}
    </PopOut>
  );
  return { opened, open, node };
};
