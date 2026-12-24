import React from 'react';
import { Text } from 'folds';
import Linkify from 'linkify-react';
import { StateEvent } from '../../../../../types/matrix/room';
import { LINKIFY_OPTS } from '../../../../plugins/react-custom-html-parser';
import { TextValue } from '../../controls';
import { EditableProvider } from '../../editable';
import { RoomFace } from '../../faces';
import { omit } from '../../omit';
import { PictureRow } from '../../PictureRow';
import { Row, Section } from '../../rows';
import { useAct } from '../../useAct';
import type { Content } from '../access/addressList';
import { useChangeState, useRoomHere, useStateContent } from '../room';
import * as css from '../room.css';

const textOf = (content: Content | undefined, key: string): string => {
  const value = content?.[key];
  return typeof value === 'string' ? value : '';
};

function NameRow() {
  const { room, who, can, what } = useRoomHere();
  const change = useChangeState();
  const saving = useAct('Saved');
  const content = useStateContent(StateEvent.RoomName);
  const name = textOf(content, 'name');
  return (
    <EditableProvider value={can.stateEvent(StateEvent.RoomName)}>
      <Row title="Name" below>
        <TextValue
          label={`Name of the ${what}`}
          value={name}
          placeholder={room.name}
          problem={saving.problem}
          busy={saving.busy || !content}
          draft={JSON.stringify(['name', who.account, room.roomId])}
          onSave={(next) =>
            saving.run(() => change(StateEvent.RoomName, (now) => ({ ...now, name: next })))
          }
        />
      </Row>
    </EditableProvider>
  );
}

function TopicRow() {
  const { room, who, can, what } = useRoomHere();
  const change = useChangeState();
  const saving = useAct('Saved');
  const content = useStateContent(StateEvent.RoomTopic);
  const topic = textOf(content, 'topic');
  if (!can.stateEvent(StateEvent.RoomTopic)) {
    return (
      <Row
        title="Topic"
        note={content && !topic ? 'None' : undefined}
        under={
          topic && (
            <Text size="T300" className={css.Topic}>
              <Linkify options={LINKIFY_OPTS}>{topic}</Linkify>
            </Text>
          )
        }
      />
    );
  }
  return (
    <Row
      title="Topic"
      under={
        <TextValue
          label={`Topic of the ${what}`}
          value={topic}
          // Whether there is one is not known before it has loaded.
          placeholder={content && 'What is it about?'}
          lines={4}
          problem={saving.problem}
          busy={saving.busy || !content}
          draft={JSON.stringify(['topic', who.account, room.roomId])}
          onSave={(next) =>
            saving.run(() =>
              // The same text in other forms would still say the old one.
              change(StateEvent.RoomTopic, (now) => ({ ...omit(now, 'm.topic'), topic: next }))
            )
          }
        />
      }
    />
  );
}

/** What people see of a room or a space first. */
export function OverviewPage() {
  const { room, can, what } = useRoomHere();
  const change = useChangeState();
  const picture = textOf(useStateContent(StateEvent.RoomAvatar), 'url');
  return (
    <Section title="Profile">
      <EditableProvider value={can.stateEvent(StateEvent.RoomAvatar)}>
        <PictureRow
          title="Picture"
          of={`the ${what}`}
          face={
            <RoomFace
              id={room.roomId}
              name={room.name}
              picture={room.avatarUrl}
              size={64}
              round={14}
            />
          }
          has={!!picture}
          lasts={{ id: room.roomId, name: room.name }}
          save={(url) =>
            // Its size and kind were those of the picture before.
            change(StateEvent.RoomAvatar, (now) => {
              const others = omit(now, 'url', 'info');
              return url ? { ...others, url } : others;
            })
          }
        />
      </EditableProvider>
      <NameRow />
      <TopicRow />
    </Section>
  );
}
