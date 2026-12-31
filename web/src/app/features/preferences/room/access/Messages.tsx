import React, { useState } from 'react';
import { Icon, Icons } from 'folds';
import { StateEvent } from '../../../../../types/matrix/room';
import { useCommand } from '../../../../../backend/hooks';
import { Option, Pick, PlainValue } from '../../controls';
import { EditableProvider } from '../../editable';
import { Question } from '../../Question';
import { Row, Section, Toggle } from '../../rows';
import { Problem, useAct } from '../../useAct';
import { useChangeState, useChosenValue, useRoomHere, useStateContent } from '../room';

type History = 'shared' | 'invited' | 'joined' | 'world_readable';
const HISTORY: Option<History>[] = [
  { value: 'shared', label: 'All members' },
  { value: 'invited', label: 'Members, since invitation' },
  { value: 'joined', label: 'Members, since joining' },
  { value: 'world_readable', label: 'Anyone', note: 'Without joining' },
];

function HistoryRow() {
  const { can } = useRoomHere();
  const change = useChangeState();
  const content = useStateContent(StateEvent.RoomHistoryVisibility);
  const stored = content?.history_visibility;
  const now = content && (typeof stored === 'string' ? stored : 'shared');
  const { value, choose, busy, problem } = useChosenValue(now, (next) =>
    change(StateEvent.RoomHistoryVisibility, (stored) => ({
      ...stored,
      history_visibility: next ?? 'shared',
    }))
  );
  const known = HISTORY.some((one) => one.value === value);
  return (
    <EditableProvider value={can.stateEvent(StateEvent.RoomHistoryVisibility)}>
      <Row
        title="Who can read older messages"
        note="Changes apply only to messages sent from now on."
        under={problem && <Problem>{problem}</Problem>}
        below
      >
        {value && (
          <Pick
            label="Who can read older messages"
            value={value}
            shown={known ? undefined : 'Unsupported history setting'}
            options={HISTORY as Option[]}
            disabled={busy}
            onChange={(next) => next !== value && choose(next)}
          />
        )}
      </Row>
    </EditableProvider>
  );
}

function EncryptionRow() {
  const { room, can } = useRoomHere();
  const { roomId } = room;
  const command = useCommand();
  const doing = useAct();
  const [asking, setAsking] = useState(false);
  const [on, setOn] = useState(false);
  if (room.encrypted || on) {
    return (
      <Row title="Encryption" note="It cannot be turned off.">
        <Icon src={Icons.ShieldLock} size="100" />
        <PlainValue>On</PlainValue>
      </Row>
    );
  }
  if (!room.encryptionKnown) return <Row title="Encryption" />;
  const turnOn = () =>
    doing.run(async () => {
      await command('room.setState', {
        roomId,
        type: StateEvent.RoomEncryption,
        stateKey: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      });
      setOn(true);
      setAsking(false);
    });
  return (
    <EditableProvider value={can.stateEvent(StateEvent.RoomEncryption)}>
      <Toggle
        title="Encryption"
        note="Once on, it cannot be turned off."
        value={false}
        onChange={() => {
          doing.clear();
          setAsking(true);
        }}
      />
      {asking && (
        <Question
          title="Turn on encryption?"
          act="Turn on encryption"
          tone="Primary"
          doing={doing}
          onAct={turnOn}
          onClose={() => setAsking(false)}
        >
          It cannot be turned off again. Bots and bridges without encryption stop working here.
        </Question>
      )}
    </EditableProvider>
  );
}

export function Messages() {
  return (
    <Section title="Messages">
      <HistoryRow />
      <EncryptionRow />
    </Section>
  );
}
