import React, { ReactNode, useEffect, useState } from 'react';
import { Box, IconSrc, Icons, Text } from 'folds';
import { useCommand } from '../../../../backend/hooks';
import type { EventItem } from '../../../../backend/protocol.gen';
import { EventContent, EventDeveloperInfo, Time } from '../../../components/message';
import { nameWithId } from '../../../hooks/useMembers';
import { indefiniteArticle } from '../../../utils/article';
import { parseMembership, parseProfileChange } from '../memberEventParser';
import { Event } from '../message';
import { humanizeEventType } from '../stateEventParser';
import type { TimelineRowContext } from './rowContext';
import { eventTypeOf, fieldsOf, stateKeyOf } from './rowFacts';

type Told = {
  icon: IconSrc;
  body: ReactNode;
  details?: ReactNode;
  /** There is nothing to see of it. */
  hide?: boolean;
  /** Nobody has words for such an event: its type is all there is to say. */
  unknown?: boolean;
};

const tell = (item: EventItem, ctx: TimelineRowContext): Told => {
  const { body, sender } = item;
  const shared = ctx.nameShared(sender, item.senderNameAmbiguous);
  const name = nameWithId(ctx.nameOf(sender, item.senderProfile), sender, shared);
  switch (body.t) {
    case 'membership':
      return parseMembership(body, name, ctx.nameShared(body.userId, false));
    case 'profile':
      return parseProfileChange(body, name, shared);
    case 'callInvite':
    case 'rtcNotification':
      return {
        icon: Icons.Phone,
        body: (
          <>
            <b>{name}</b> started a call
          </>
        ),
      };
    case 'state': {
      const known = ctx.parseState({
        type: body.eventType,
        stateKey: body.stateKey,
        sender,
        content: fieldsOf(body.content),
        prevContent: fieldsOf(body.prevContent),
      });
      return (
        known ?? {
          icon: Icons.Code,
          body: (
            <>
              <b>{name}</b> updated <b>{humanizeEventType(body.eventType)}</b>
            </>
          ),
          unknown: true,
        }
      );
    }
    default: {
      const type = humanizeEventType(eventTypeOf(body));
      return {
        icon: Icons.Code,
        body: (
          <>
            <b>{name}</b>
            {` sent ${indefiniteArticle(type)} `}
            <b>{type}</b> event
          </>
        ),
        unknown: true,
      };
    }
  }
};

/** The state key of an event that the backend could not read, from what the homeserver sent. */
const useStateKeyInSource = (roomId: string, eventId: string | undefined): string | undefined => {
  const command = useCommand();
  const [stateKey, setStateKey] = useState<string>();
  useEffect(() => {
    if (!eventId) return undefined;
    let here = true;
    command('event.raw', { roomId, eventId }).then(
      (source) => {
        const { state_key: found } = fieldsOf(source);
        if (here && typeof found === 'string') setStateKey(found);
      },
      // The line says enough without it.
      () => undefined
    );
    return () => {
      here = false;
    };
  }, [command, roomId, eventId]);
  return stateKey;
};

function DeveloperInfo({ item, ctx }: { item: EventItem; ctx: TimelineRowContext }) {
  const { body, eventId } = item;
  const unread = body.t === 'failedToParse';
  const found = useStateKeyInSource(ctx.roomId, unread ? eventId : undefined);
  return (
    <EventDeveloperInfo
      eventId={ctx.showDeveloperTools ? eventId : undefined}
      eventType={eventTypeOf(body)}
      stateKey={unread ? found : stateKeyOf(body)}
    />
  );
}

/** A line that tells of a change of the room, a call, or an event nobody has words for. */
export function EventLine({
  item,
  highlight,
  canDelete,
  ctx,
}: {
  item: EventItem;
  highlight: boolean;
  canDelete: boolean;
  ctx: TimelineRowContext;
}) {
  const { icon, body, details, hide, unknown } = tell(item, ctx);
  // The room is read past it all the same.
  if (hide) return <div hidden data-empty-row={item.id} />;
  return (
    <Event
      data-item-id={item.id}
      data-message-id={item.eventId}
      roomId={ctx.roomId}
      focus={ctx.focus}
      showHidden={ctx.showHidden}
      item={item}
      highlight={highlight}
      messageSpacing={ctx.messageSpacing}
      canDelete={canDelete}
      hideReadReceipts={ctx.hideActivity}
      showDeveloperTools={ctx.showDeveloperTools}
    >
      <EventContent
        messageLayout={ctx.messageLayout}
        time={
          <Time
            data-copy="skip"
            ts={item.ts}
            compact={ctx.messageLayout === 'compact'}
            hour24Clock={ctx.hour24Clock}
            dateFormatString={ctx.dateFormatString}
          />
        }
        iconSrc={icon}
        content={
          <Box grow="Yes" direction="Column">
            <Text size="T300" priority="300">
              {body}
            </Text>
            {/* What is more than a text brings its own look. */}
            {typeof details === 'string' && details ? (
              <Text size="T200" priority="400">
                {details}
              </Text>
            ) : (
              details
            )}
            {(unknown || ctx.showDeveloperTools) && <DeveloperInfo item={item} ctx={ctx} />}
          </Box>
        }
      />
    </Event>
  );
}
