import React, { MouseEvent, ReactNode } from 'react';
import { Avatar, Icon, Icons, Text, color } from 'folds';
import type { EventItem } from '../../../../backend/protocol.gen';
import { TimelineEventErrorBoundary } from '../../../components/error-boundary';
import {
  AvatarBase,
  EmbeddedReply,
  ModernLayout,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import * as mediaCss from '../../../components/message/content/style.css';
import { NotificationTextProvider } from '../../../components/NotificationText';
import { PowerIcon } from '../../../components/power';
import * as previewCss from '../../../components/url-preview/UrlPreview.css';
import { UserAvatar } from '../../../components/user-avatar';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { senderNameOf, useMember } from '../../../hooks/useMembers';
import { useNameColor } from '../../../hooks/useNameColor';
import { useLastKnownPortrait } from '../../../utils/currentPortraits';
import { namePictureUrl } from '../../../utils/nameHue';
import { RoomEventSummaryRenderer, renderContent } from '../room-event-summary/RoomEventSummary';
import { BlankRow, RowButton } from './parts';
import * as css from './beside.css';

/** The class of a style of its own that builds on others. */
const ownClass = (classes: string) => `.${classes.split(' ')[0]}`;

/** What in a message has a click of its own: links, controls, pictures and videos. */
const OWN_CLICK = [
  'a, button, input, select, textarea, label, summary, video, audio',
  '[role="button"], [tabindex]',
  ownClass(mediaCss.RelativeBase),
  ownClass(previewCss.FilterGate),
].join(', ');

const hasOwnClick = (row: HTMLElement, target: Element): boolean => {
  const own = target.closest(OWN_CLICK);
  return !!own && own !== row && row.contains(own);
};

/** Whether the click ended the marking of text in the row. */
const marksText = (row: HTMLElement): boolean => {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && row.contains(selection.anchorNode);
};

type SaidProps = { item: EventItem; name: string; renderer: RoomEventSummaryRenderer };
/** What the message says; apart, so that one that cannot be drawn leaves its row. */
function Said({ item, name, renderer }: SaidProps) {
  return renderContent(item, name, renderer);
}

export type MessageRowProps = {
  eventId: string;
  /** The message, `undefined` while it is read, `null` when it could not be. */
  item: EventItem | null | undefined;
  renderer: RoomEventSummaryRenderer;
  /** Names of the user marked in the text besides those that notify. */
  names?: readonly string[];
  /** The one the room is open at. */
  current?: boolean;
  unread?: boolean;
  /** The message is pinned, and the user may unpin it. */
  onUnpin?: () => void;
  onOpen: (threadRootId?: string) => void;
  rowRef?: (element: HTMLElement | null) => void;
};

/**
 * One message of the room in a list beside it: who, when, and what it says as
 * in the timeline. All of the row opens the message; what has a click of its
 * own in it keeps it.
 */
export function MessageRow({
  eventId,
  item,
  renderer,
  names,
  current,
  unread,
  onUnpin,
  onOpen,
  rowRef,
}: MessageRowProps) {
  const { roomId } = renderer;
  const mediaUrl = useMediaUrl();
  const sender = item?.sender ?? '';
  // The member list can arrive after the message: the row takes the name and
  // the picture from it then.
  const member = useMember(roomId, sender);
  const portrait = useLastKnownPortrait(roomId, item?.sender, member, item?.ts);
  const look = item ? renderer.senderLook(sender) : undefined;
  const nameColor = useNameColor(
    look,
    namePictureUrl(member, item?.senderProfile, portrait),
    !!item
  );

  // A message in a thread opens in it; so does the one a thread starts at.
  const open = () => onOpen(item?.threadRoot ?? (item?.threadSummary ? eventId : undefined));
  const handleClick = (evt: MouseEvent<HTMLElement>) => {
    const row = evt.currentTarget;
    const target = evt.target as Element;
    // Not one in a viewer that a picture of the row opened.
    if (!row.contains(target) || hasOwnClick(row, target) || marksText(row)) return;
    open();
  };

  const name = item ? senderNameOf(member, item.senderProfile, sender) : '';
  const message = name ? `the message of ${name}` : 'the message';
  const end = (
    <span className={css.RowEnd}>
      {onUnpin && (
        <RowButton icon={Icons.Cross} title="Unpin" label={`Unpin ${message}`} onClick={onUnpin} />
      )}
      <RowButton opens icon={Icons.ArrowRight} label={`Go to ${message}`} onClick={open} />
    </span>
  );

  let content: ReactNode;
  if (item === undefined) content = <BlankRow />;
  else if (item === null) {
    content = (
      <div className={css.RowHead}>
        <span className={css.RowWho}>
          <Text as="span" size="T300" style={{ color: color.Critical.Main }}>
            This message could not be loaded.
          </Text>
        </span>
        {end}
      </div>
    );
  } else {
    content = (
      <ModernLayout
        before={
          <AvatarBase>
            <Avatar size="300">
              <UserAvatar
                userId={sender}
                src={mediaUrl(item.senderProfile?.avatarUrl ?? member?.avatarUrl, 48)}
                alt={name}
                renderFallback={() => <Icon size="200" src={Icons.User} filled />}
              />
            </Avatar>
          </AvatarBase>
        }
      >
        <div className={css.RowHead}>
          <span className={css.RowWho}>
            <Username style={{ color: nameColor }} data-user-id={sender}>
              <Text as="span" truncate>
                <UsernameBold>{name}</UsernameBold>
              </Text>
            </Username>
            {look?.tagIcon && <PowerIcon size="100" iconSrc={look.tagIcon} name={look.tagName} />}
            <Time
              ts={item.ts}
              hour24Clock={renderer.hour24Clock}
              dateFormatString={renderer.dateFormatString}
            />
            {unread && <span className={css.Unread} role="img" aria-label="Unread" />}
          </span>
          {end}
        </div>
        <TimelineEventErrorBoundary
          eventType={'eventType' in item.body ? item.body.eventType : item.body.t}
          inset="0"
        >
          {item.inReplyTo && (
            <EmbeddedReply
              roomId={roomId}
              reply={item.inReplyTo}
              threadRootId={item.threadRoot}
              onClick={open}
              senderLook={renderer.senderLook}
            />
          )}
          <NotificationTextProvider roomId={roomId} senderId={sender} names={names}>
            <Said item={item} name={name} renderer={renderer} />
          </NotificationTextProvider>
        </TimelineEventErrorBoundary>
      </ModernLayout>
    );
  }
  return (
    // Its arrow does the same for the keyboard and for screen readers.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <article
      ref={rowRef}
      className={css.Row}
      data-beside-row={eventId}
      aria-current={current || undefined}
      aria-label={name || undefined}
      // The arrow keys come by here too before it is read.
      tabIndex={item === undefined ? -1 : undefined}
      onClick={item === undefined ? undefined : handleClick}
    >
      {content}
    </article>
  );
}
