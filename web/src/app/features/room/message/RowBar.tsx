import React, { RefObject, useEffect, useRef, useState } from 'react';
import { Icon, IconButton, IconSrc, Icons, Menu, RectCords } from 'folds';
import { ItemRights, MenuKind, mayEdit, mayReact, mayReply } from './menuOffers';
import { ToolbarReactions, createFlag } from './ToolbarReactions';
import type { InTimeline } from './useSendActs';
import * as css from './styles.css';

type ButtonProps = {
  label: string;
  icon: IconSrc;
  /** Whether what it opens is open. */
  pressed?: boolean;
  onClick: () => void;
};
function BarButton({ label, icon, pressed, onClick }: ButtonProps) {
  return (
    <IconButton
      variant="SurfaceVariant"
      size="300"
      radii="300"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <Icon src={icon} size="100" />
    </IconButton>
  );
}

type RowBarProps = {
  row: RefObject<HTMLElement | null>;
  place: InTimeline;
  rights: ItemRights;
  kind: MenuKind;
  opened: 'menu' | 'picker' | undefined;
  /** The keyboard has its focus in the row. */
  keyboardIn: boolean;
  onOpen: (what: 'menu' | 'picker', anchor: RectCords) => void;
};

/** The buttons over a row that is pointed at, or has the focus of the keyboard. */
export function RowBar({ row, place, rights, kind, opened, keyboardIn, onOpen }: RowBarProps) {
  const { roomId, item } = place;
  const bar = useRef<HTMLDivElement>(null);
  // Followed by the reactions alone: the row is not drawn for it.
  const [pointerOn] = useState(createFlag);
  useEffect(() => {
    const around = row.current;
    if (!around) return undefined;
    const come = ({ pointerType }: PointerEvent) => pointerOn.set(pointerType !== 'touch');
    const go = () => pointerOn.set(false);
    pointerOn.set(around.matches(':hover'));
    around.addEventListener('pointerenter', come);
    around.addEventListener('pointerleave', go);
    return () => {
      around.removeEventListener('pointerenter', come);
      around.removeEventListener('pointerleave', go);
    };
  }, [row, pointerOn]);
  const open = (what: 'menu' | 'picker') => () => {
    if (bar.current) onOpen(what, bar.current.getBoundingClientRect());
  };
  const message = kind === 'message';
  const reply = message && mayReply(item, rights);
  return (
    <Menu
      ref={bar}
      className={css.MessageOptions}
      variant="SurfaceVariant"
      data-copy="skip"
      data-held={opened ? 'true' : undefined}
    >
      {message && mayReact(item, rights) && (
        <>
          <ToolbarReactions
            roomId={roomId}
            pointerOn={pointerOn}
            held={keyboardIn || !!opened}
            onReaction={(key, shortcode) => rights.onReactionToggle?.(item.id, key, shortcode)}
          />
          <BarButton
            label="Add reaction"
            icon={Icons.SmilePlus}
            pressed={opened === 'picker'}
            onClick={open('picker')}
          />
        </>
      )}
      {reply && (
        <BarButton label="Reply" icon={Icons.ReplyArrow} onClick={() => rights.onReply?.(item)} />
      )}
      {reply && !item.threadRoot && (
        <BarButton
          label="Reply in thread"
          icon={Icons.ThreadPlus}
          onClick={() => rights.onReply?.(item, true)}
        />
      )}
      {message && mayEdit(item, rights) && (
        <BarButton label="Edit message" icon={Icons.Pencil} onClick={() => rights.onEdit?.(item)} />
      )}
      <BarButton
        label={message ? 'Message options' : 'Event options'}
        icon={Icons.VerticalDots}
        pressed={opened === 'menu'}
        onClick={open('menu')}
      />
    </Menu>
  );
}
