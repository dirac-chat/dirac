import React, { ReactNode, useState } from 'react';
import classNames from 'classnames';
import { Box, Header, Icon, IconButton, Icons, Scroll, Spinner, Text, as } from 'folds';
import type { EventItem, Focus } from '../../../backend/protocol.gen';
import { useAccount } from '../../../backend/hooks';
import { Announced } from '../Announced';
import { PeopleList } from '../PeopleList';
import { ReadersHead } from '../viewerHead.css';
import { useEventReaders } from './readers';
import * as css from './EventReaders.css';

type ReadersProps = { roomId: string; eventId: string; focus: Focus };

function Readers({ roomId, eventId, focus }: ReadersProps) {
  const { userIds, reading, failed } = useEventReaders(roomId, eventId, focus);
  // Those of the message before this one stay until the readers of this one are known.
  const [last, setLast] = useState<{ eventId: string; userIds: string[] }>();
  if (!reading && !failed && last?.userIds !== userIds) setLast({ eventId, userIds });

  let said: ReactNode;
  if (failed) {
    said = (
      <Text size="T300" className={css.Said}>
        {last && last.eventId !== eventId
          ? 'Couldn’t check who has read the latest message. This list is for an earlier message.'
          : 'Could not find out who has read this message.'}
      </Text>
    );
  } else if (!last) {
    said = (
      <Box justifyContent="Center" className={css.Said}>
        <Spinner variant="Secondary" role="img" aria-label="Checking who has read this message…" />
      </Box>
    );
  }
  return (
    <>
      <Announced>{said}</Announced>
      {last && <PeopleList roomId={roomId} userIds={last.userIds} />}
    </>
  );
}

type EventReadersProps = {
  roomId: string;
  item: EventItem;
  focus: Focus;
  requestClose: () => void;
};

/** Everybody who has read a message, or anything after it. */
export const EventReaders = as<'div', EventReadersProps>(
  ({ roomId, item, focus, requestClose, className, ...props }, ref) => {
    const account = useAccount();
    return (
      <Box direction="Column" className={classNames(css.Window, className)} {...props} ref={ref}>
        <Header variant="Surface" size="600" className={ReadersHead}>
          <Box grow="Yes">
            <Text size="H3">Seen by</Text>
          </Box>
          <IconButton size="300" aria-label="Close" onClick={requestClose}>
            <Icon src={Icons.Cross} />
          </IconButton>
        </Header>
        <Box grow="Yes">
          <Scroll visibility="Hover" hideTrack size="300">
            <Box direction="Column" className={css.Body}>
              {item.eventId ? (
                <Readers roomId={roomId} eventId={item.eventId} focus={focus} />
              ) : (
                // Nobody else can have it before it is sent.
                <PeopleList roomId={roomId} userIds={[account]} />
              )}
            </Box>
          </Scroll>
        </Box>
      </Box>
    );
  }
);
