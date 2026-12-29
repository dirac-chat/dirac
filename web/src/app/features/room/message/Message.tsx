import React, { ComponentProps, MouseEventHandler, ReactNode } from 'react';
import { as, color } from 'folds';
import type { EventItem, Focus } from '../../../../backend/protocol.gen';
import { CompactLayout, MessageBase, ModernLayout } from '../../../components/message';
import type { SenderLook } from '../../../hooks/usePowerTags';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import type { SettingValue } from '../../../state/preferences';
import { droppedPlace } from '../../../utils/droppedSends';
import { mobileOrTablet } from '../../../utils/user-agent';
import { ItemRow } from './ItemRow';
import type { ItemRights } from './menuOffers';
import { MessageEditor } from './MessageEditor';
import { SenderHead, SenderPicture, useSender } from './Sender';
import { failedState } from './sendStatus';
import {
  KeysSharedBy,
  MessageDroppedSends,
  MessageSendStatus,
  MessageUploading,
} from './SendLines';
import { isUploading } from './useSendActs';
import * as css from './styles.css';

export { MessageReportItem, MessageSourceCodeItem } from './MenuItems';

/** Where an item is, and how much room its row keeps above it. */
type RowProps = {
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  item: EventItem;
  highlight: boolean;
  messageSpacing: ComponentProps<typeof MessageBase>['space'];
};

export type MessageProps = RowProps &
  ItemRights & {
    /** It follows another of the same person: without picture, name and time. */
    collapse: boolean;
    edit?: boolean;
    mayEditTakeFocus?: () => boolean;
    messageLayout: SettingValue<'messageLayout'>;
    onUserClick: MouseEventHandler<HTMLButtonElement>;
    onUsernameClick: MouseEventHandler<HTMLButtonElement>;
    reply?: ReactNode;
    reactions?: ReactNode;
    threadSummary?: ReactNode;
    senderLook?: SenderLook;
    hour24Clock: boolean;
    dateFormatString: string;
    /** What it holds says itself how it is on its way. */
    hideSendState?: boolean;
  };

/** A message in the timeline. */
export const Message = as<'div', MessageProps>(
  (
    {
      roomId,
      focus,
      showHidden,
      item,
      collapse,
      highlight,
      edit = false,
      mayEditTakeFocus,
      canDelete,
      canSendReaction,
      canPinEvent,
      pinned,
      messageLayout,
      messageSpacing,
      onUserClick,
      onUsernameClick,
      onReply,
      offersReply,
      onEdit,
      onReactionToggle,
      onPinToggle,
      canToggleHiddenContent,
      hiddenContentVisible,
      onToggleHiddenContent,
      reply,
      reactions,
      threadSummary,
      hideReadReceipts,
      showDeveloperTools,
      senderLook,
      hour24Clock,
      dateFormatString,
      hideSendState = false,
      children,
      ...props
    },
    ref
  ) => {
    const place = { roomId, focus, showHidden, item };
    const rights: ItemRights = {
      canDelete,
      hideReadReceipts,
      showDeveloperTools,
      canSendReaction,
      canPinEvent,
      pinned,
      offersReply,
      canToggleHiddenContent,
      hiddenContentVisible,
      onReactionToggle,
      onReply,
      onEdit,
      onPinToggle,
      onToggleHiddenContent,
    };
    const { eventId, keyForwarder } = item;
    const compact = messageLayout === 'compact';
    const phone = useScreenSizeContext() === ScreenSize.Mobile;
    const sender = useSender(roomId, item, senderLook, !collapse);
    const deleted = item.body.t === 'redacted';
    const lost = !eventId && !!failedState(item);
    const mentions = !item.isOwn && !deleted && !!item.matched?.kinds.length;

    const status = item.isOwn && !hideSendState && <MessageSendStatus {...place} />;
    // In the narrow column of a phone it would be a line of many short ones.
    const statusBelow = compact && phone;

    // On touch it is edited in the composer.
    const editsHere = edit && !mobileOrTablet();

    const content = (
      <div className={editsHere ? undefined : css.Body} data-message-body>
        {reply}
        {editsHere ? (
          <MessageEditor
            data-copy="skip"
            {...place}
            mayTakeFocus={mayEditTakeFocus}
            onCancel={() => onEdit?.(undefined)}
          />
        ) : (
          <div style={{ display: 'contents', color: lost ? color.Critical.Main : undefined }}>
            {children}
          </div>
        )}
        <div className={css.Below} data-copy="skip">
          {!statusBelow && status}
          {keyForwarder && <KeysSharedBy roomId={roomId} by={keyForwarder} />}
          {!hideSendState && isUploading(item) && <MessageUploading {...place} />}
          {reactions}
          {!hideSendState && <MessageDroppedSends eventId={eventId} />}
          {threadSummary}
        </div>
      </div>
    );
    const head = !collapse && (
      <SenderHead
        sender={sender}
        look={senderLook}
        compact={compact}
        time={{ ts: item.ts, hour24Clock, dateFormatString }}
        onUserClick={onUserClick}
        onUsernameClick={onUsernameClick}
      />
    );

    return (
      <ItemRow
        {...props}
        {...(!hideSendState && droppedPlace(eventId, deleted))}
        place={place}
        rights={rights}
        kind="message"
        editing={edit}
        space={messageSpacing}
        collapse={collapse}
        highlight={highlight}
        mention={mentions}
        ref={ref}
      >
        {compact ? (
          <CompactLayout before={head}>{content}</CompactLayout>
        ) : (
          <ModernLayout
            before={!collapse && <SenderPicture sender={sender} onClick={onUserClick} />}
          >
            {head}
            {content}
          </ModernLayout>
        )}
        {statusBelow && status && <div data-copy="skip">{status}</div>}
      </ItemRow>
    );
  }
);

export type EventProps = RowProps &
  Pick<ItemRights, 'canDelete' | 'hideReadReceipts' | 'showDeveloperTools'>;

/** A line that tells of something in the room. */
export const Event = as<'div', EventProps>(
  (
    {
      roomId,
      focus,
      showHidden,
      item,
      highlight,
      canDelete,
      messageSpacing,
      hideReadReceipts,
      showDeveloperTools,
      ...props
    },
    ref
  ) => (
    <ItemRow
      {...props}
      place={{ roomId, focus, showHidden, item }}
      rights={{ canDelete, hideReadReceipts, showDeveloperTools }}
      kind="event"
      space={messageSpacing}
      autoCollapse
      highlight={highlight}
      ref={ref}
    />
  )
);
