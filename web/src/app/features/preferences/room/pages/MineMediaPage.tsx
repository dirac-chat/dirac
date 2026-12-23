import React, { useState } from 'react';
import type { IndexedRoom, RoomPrefetch } from '../../../../../backend/protocol.gen';
import { useCommand, useStreamValue } from '../../../../../backend/hooks';
import { backendRuns } from '../../../../host/ways';
import { useTimeoutToggle } from '../../../../hooks/useTimeoutToggle';
import { hiddenRoomMediaKey } from '../../../../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../../../../state/hooks/hiddenMedia';
import {
  HIDDEN_MEDIA_SYNC_COPY,
  useHiddenMediaSyncController,
} from '../../../../state/hooks/hiddenMediaSync';
import { copyText } from '../../../../utils/dom';
import { indexUnavailableReason } from '../../../message-search/searchIndex';
import { JoinList } from '../../JoinList';
import { Act, Option, Segments } from '../../controls';
import { ForgetIndex, useIndexWords } from '../../indexed';
import { useFollow } from '../../links';
import { LinkRow, Mark, Row, Section, Toggle } from '../../rows';
import { useSetting } from '../../store';
import { Problem, useAct } from '../../useAct';
import { usePrefetch } from '../../usePrefetch';
import { useRoomHere } from '../room';
import { useRoomPrefetch } from '../useRoomPrefetch';

const CHOICES: Option<RoomPrefetch>[] = [
  { value: 'default', label: 'As usual' },
  { value: 'always', label: 'Always' },
  { value: 'never', label: 'Never' },
];
const CHOICE_NOTES: Partial<Record<RoomPrefetch, string>> = {
  default: 'Leaves out muted, low-priority and large public rooms.',
  never: 'What was fetched is deleted.',
};

function FetchAhead() {
  const { room } = useRoomHere();
  const { state } = usePrefetch();
  const { choice, problem, choose } = useRoomPrefetch(room.roomId, true);
  const follow = useFollow();
  return (
    <Section title="Fetch ahead" mark={<Mark kind="device" />}>
      <Row
        title="Fetch pictures as they arrive"
        note={choice && CHOICE_NOTES[choice]}
        under={problem && <Problem>{problem}</Problem>}
        below
      >
        {choice && (
          <Segments
            label="Fetch pictures as they arrive"
            value={choice}
            options={CHOICES}
            onChange={choose}
          />
        )}
      </Row>
      <LinkRow
        title="Your usual setting"
        shown={state && (state.settings.enabled ? 'On' : 'Off')}
        onClick={() => follow({ page: 'storage', at: 'prefetch' })}
      />
    </Section>
  );
}

function SearchIndex() {
  const { room, who } = useRoomHere();
  const { roomId, name } = room;
  const command = useCommand();
  const follow = useFollow();
  const index = useStreamValue('searchIndex', {}, who.account);
  const words = useIndexWords();
  const picking = useAct();
  const [forgetting, setForgetting] = useState(false);
  const [developer] = useSetting('developerTools');
  const [copied, setCopied] = useTimeoutToggle();
  const { account } = who;
  const status: IndexedRoom | undefined = index?.rooms.find((one) => one.roomId === roomId);
  const unavailable = indexUnavailableReason(index?.unavailable, backendRuns() === 'app');
  const pick = (picked: boolean) =>
    picking.run(() => command('search.pickRoom', { roomId, picked }));

  let title = 'Not indexed yet';
  let note: string | undefined = 'Only new messages go in.';
  if (index && !index.enabled) {
    title = 'The search index is off for your account';
    note = undefined;
  } else if (status && status.messages > 0) {
    title = 'Indexed';
    note = words(status);
  }
  const usable = !!index?.enabled && !unavailable;
  const { picked, history } = status ?? { picked: false, history: 'notPicked' };
  return (
    <Section title="Search index" mark={<Mark kind="device" />}>
      {index && (
        <Row
          title={title}
          note={note}
          under={
            (picking.problem ?? unavailable) && <Problem>{picking.problem ?? unavailable}</Problem>
          }
        >
          {usable && !picked && (
            <Act
              busy={picking.busy}
              label="Fetch older messages for the index"
              onClick={() => pick(true)}
            >
              Fetch older
            </Act>
          )}
          {usable && picked && history !== 'complete' && (
            <Act
              busy={picking.busy}
              label="Stop fetching older messages"
              onClick={() => pick(false)}
            >
              Stop fetching
            </Act>
          )}
          {usable && !!status && (
            <Act
              tone="Critical"
              label="Delete the index of this room"
              onClick={() => setForgetting(true)}
            >
              Delete
            </Act>
          )}
        </Row>
      )}
      {developer && status && (
        <Row title="How the index stands">
          <Act
            label="Copy how the index of this room stands"
            onClick={() =>
              copyText(JSON.stringify(status, null, 2)).then((done) => done && setCopied())
            }
          >
            {copied ? 'Copied' : 'Copy'}
          </Act>
        </Row>
      )}
      <LinkRow
        title={index && !index.enabled ? 'Turn on the search index' : 'Search index of all rooms'}
        onClick={() =>
          follow(
            index && !index.enabled
              ? { page: 'storage', at: 'index', account }
              : { page: 'indexedRooms', account }
          )
        }
      />
      {forgetting && (
        <ForgetIndex roomId={roomId} name={name} onClose={() => setForgetting(false)} />
      )}
    </Section>
  );
}

/** How the room's pictures load for the account, and what of it is found by the search. */
export function MineMediaPage() {
  const { room } = useRoomHere();
  const key = hiddenRoomMediaKey(room.roomId);
  const hidden = useIsMediaHidden(key);
  const setHidden = useSetMediaHidden();
  const controller = useHiddenMediaSyncController();
  const { offered } = usePrefetch();
  return (
    <>
      <Section title="Pictures and videos">
        <JoinList controller={controller} copy={HIDDEN_MEDIA_SYNC_COPY} />
        <Toggle
          title="Load media in this room"
          value={!hidden}
          onChange={(load) => setHidden({ type: load ? 'SHOW' : 'HIDE', key })}
        />
      </Section>
      {offered && <FetchAhead />}
      {room.encrypted && <SearchIndex />}
    </>
  );
}
