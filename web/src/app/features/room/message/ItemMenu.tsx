import React, { useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import { Icons, Line, Menu } from 'folds';
import { useCommand } from '../../../../backend/hooks';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { usePushNotice } from '../../../hooks/useNotice';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { getMatrixToRoomEvent } from '../../../plugins/matrix-to';
import { shownTextOf } from '../../../utils/copyChatLog';
import { copyToClipboard, copyToClipboardWhenReady } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { trimReplyFromBody } from '../../../utils/room';
import { mobileOrTablet } from '../../../utils/user-agent';
import { MessageEmojisItem } from './MessageEmojisItem';
import { MessageStickerItem } from './MessageStickerItem';
import {
  FileItems,
  HideMediaOfItem,
  Item,
  MessageReportItem,
  MessageSourceCodeItem,
  QuickReactionsRow,
  afterMenu,
  useOpenViewer,
} from './MenuItems';
import { ItemRights, MenuOffers, wordsOf } from './menuOffers';
import { InTimeline, useSendActs } from './useSendActs';
import * as css from './styles.css';

type ItemMenuProps = InTimeline & {
  /** What it offers: how the item was when the menu opened. */
  offers: MenuOffers;
  /** What the item and the user's rights are by now: this is what is acted on. */
  latest: () => { item: InTimeline['item']; rights: ItemRights };
  onClose: () => void;
  onAddReaction: () => void;
};

/** What the row of an item says, or else its own words. */
const textOf = (item: InTimeline['item']): string => {
  const words = wordsOf(item);
  return shownTextOf(item.id) ?? (words === undefined ? '' : trimReplyFromBody(words));
};

const useCopies = ({ roomId }: { roomId: string }) => {
  const command = useCommand();
  const pushNotice = usePushNotice();
  return {
    copyText: async (item: InTimeline['item']) => {
      if (!(await copyToClipboard(textOf(item)))) {
        pushNotice('Could not copy the text of the message.', 'error');
      }
    },
    copyLink: async ({ eventId, threadRoot, threadSummary }: InTimeline['item']) => {
      if (!eventId) return;
      // Asked for now, so that people outside the room's own server can follow it.
      const link = command('room.via', { roomId })
        .catch((): string[] => [])
        .then((via) =>
          getMatrixToRoomEvent(roomId, eventId, via, threadRoot ?? (threadSummary && eventId))
        );
      if (!(await copyToClipboardWhenReady(link))) {
        pushNotice('Could not copy the link to the message.', 'error');
      }
    },
  };
};

/**
 * The menu of a message, of one picture among several, or of a line about the
 * room: one list, of which each shows what is offered for it.
 */
export function ItemMenu({ offers, latest, onClose, onAddReaction, ...place }: ItemMenuProps) {
  const { roomId, focus, showHidden, item } = place;
  const { kind } = offers;
  const frame = useRef<HTMLDivElement>(null);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const open = useOpenViewer(onClose);
  const { retry, cancel } = useSendActs(place);
  const { copyText, copyLink } = useCopies(place);
  /** Closes the menu, then does something at once. */
  const at = (act: () => void) => () => {
    onClose();
    act();
  };
  const now = () => latest().item;

  const sending = (offers.resend || offers.cancel) && (
    <>
      {offers.resend && (
        <Item icon={Icons.Send} onClick={at(retry)}>
          Resend
        </Item>
      )}
      {offers.cancel === 'cancel' && (
        <Item icon={Icons.Cross} variant="Secondary" onClick={at(cancel)}>
          Cancel Sending
        </Item>
      )}
      {offers.cancel === 'delete' && (
        <Item icon={Icons.Delete} variant="Critical" onClick={at(cancel)}>
          Delete
        </Item>
      )}
    </>
  );

  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        fallbackFocus: () => frame.current as HTMLElement,
        returnFocusOnDeactivate: false,
        onDeactivate: onClose,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
        isKeyForward: (evt) => isKeyHotkey(['arrowdown', 'tab'], evt),
        isKeyBackward: (evt) => isKeyHotkey(['arrowup', 'shift+tab'], evt),
      }}
    >
      <Menu ref={frame} className={css.Menu} tabIndex={-1}>
        {kind !== 'picture' && sending && (
          <>
            <div className={css.MenuGroup}>{sending}</div>
            <Line size="300" />
          </>
        )}
        {offers.react && (
          <QuickReactionsRow
            roomId={roomId}
            onPick={(key, shortcode) =>
              at(() => latest().rights.onReactionToggle?.(item.id, key, shortcode))()
            }
          />
        )}
        <div className={css.MenuGroup}>
          {kind === 'picture' && sending}
          {offers.react && (
            <Item icon={Icons.SmilePlus} onClick={at(() => afterMenu(onAddReaction))}>
              Add Reaction
            </Item>
          )}
          {offers.reactions && (
            <Item
              icon={Icons.Smile}
              onClick={() => open({ kind: 'reactions', roomId, item: now() })}
            >
              View Reactions
            </Item>
          )}
          {offers.reply && (
            <Item icon={Icons.ReplyArrow} onClick={at(() => latest().rights.onReply?.(now()))}>
              Reply
            </Item>
          )}
          {offers.thread && (
            <Item
              icon={Icons.ThreadPlus}
              onClick={at(() => latest().rights.onReply?.(now(), true))}
            >
              Reply in Thread
            </Item>
          )}
          {offers.edit && (
            <Item
              icon={Icons.Pencil}
              onClick={at(() => afterMenu(() => latest().rights.onEdit?.(now())))}
            >
              Edit Message
            </Item>
          )}
          {offers.earlier && (
            <Item
              icon={offers.earlier === 'show' ? Icons.Eye : Icons.EyeBlind}
              onClick={at(() => {
                const { eventId } = now();
                if (eventId) latest().rights.onToggleHiddenContent?.(eventId);
              })}
            >
              {offers.earlier === 'show' ? 'Show earlier content' : 'Hide earlier content'}
            </Item>
          )}
          {offers.receipts && (
            <Item
              icon={Icons.CheckTwice}
              onClick={() => open({ kind: 'readReceipts', roomId, focus, item: now() })}
            >
              Read Receipts
            </Item>
          )}
          {offers.source && <MessageSourceCodeItem roomId={roomId} item={item} onClose={onClose} />}
          {offers.copyText && (
            <Item icon={Icons.Message} onClick={at(() => copyText(now()))}>
              Copy Text
            </Item>
          )}
          {kind === 'message' && (
            <MessageEmojisItem roomId={roomId} item={offers.item} onClose={onClose} />
          )}
          {kind !== 'event' && (
            <MessageStickerItem roomId={roomId} item={offers.item} onClose={onClose} />
          )}
          {/* A held finger opens this menu, and selects nothing in the row. */}
          {offers.select && (phone || mobileOrTablet()) && (
            <Item
              icon={Icons.Text}
              onClick={() => open({ kind: 'selectText', text: textOf(now()) })}
            >
              Select Text
            </Item>
          )}
          {kind !== 'event' && <FileItems roomId={roomId} item={offers.item} onClose={onClose} />}
          {offers.hideMedia && <HideMediaOfItem senderId={item.sender} onClose={onClose} />}
          {offers.sent && (
            <Item icon={Icons.Link} onClick={at(() => copyLink(now()))}>
              Copy Link
            </Item>
          )}
          {offers.pin && (
            <Item
              icon={Icons.Pin}
              onClick={at(() => {
                const { item: pinning, rights } = latest();
                // Somebody else may have done it meanwhile.
                if (!pinning.eventId || !!rights.pinned !== (offers.pin === 'unpin')) return;
                rights.onPinToggle?.(pinning.eventId);
              })}
            >
              {offers.pin === 'pin' ? 'Pin Message' : 'Unpin Message'}
            </Item>
          )}
        </div>
        {(offers.remove || offers.report) && (
          <>
            <Line size="300" />
            <div className={css.MenuGroup}>
              {offers.remove && (
                <Item
                  icon={Icons.Delete}
                  variant="Critical"
                  onClick={() =>
                    open({ kind: 'delete', roomId, focus, showHidden, itemId: item.id })
                  }
                >
                  Delete
                </Item>
              )}
              {offers.report && <MessageReportItem roomId={roomId} item={item} onClose={onClose} />}
            </div>
          </>
        )}
      </Menu>
    </FocusTrap>
  );
}
