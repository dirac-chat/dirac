import React, { ReactNode, useMemo, useState } from 'react';
import { Icon, IconSrc, Icons } from 'folds';
import { useAccount, useStreamItems, useStreamValue } from '../../../../backend/hooks';
import type { Member } from '../../../../backend/protocol.gen';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useMembers } from '../../../hooks/useMembers';
import { useRoomList } from '../../../hooks/useRooms';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { FILTER_NAMES, HAS_OPTIONS } from '../filterValues';
import {
  PickField,
  PickFrame,
  PickList,
  PickRows,
  Picker,
  PickerTrigger,
  useChoice,
} from './PickBox';
import { PersonPicture, RoomPicture } from './pictures';
import { Choice, matching, peopleGroups, siteGroups } from './pickOrder';
import { PeopleKind, usePickPeople, useSteadyOrder, useSuggestions } from './usePickPeople';
import * as css from './pick.css';

type Choosing = ReturnType<typeof useChoice>;
type ManyProps = {
  title: string;
  chosen?: string[];
  onChange: (next?: string[]) => void;
  trigger?: PickerTrigger;
  children: (choice: Choosing, close: () => void) => ReactNode;
};
type Many = Omit<ManyProps, 'title' | 'children'>;

/** Whose members a box offers beside what the backend suggests, while it is open. */
export type Beside = { roomId?: string; members: readonly Member[]; complete: boolean };
const NOBODY: Beside = { members: [], complete: false };

function MembersOf({
  roomId,
  children,
}: {
  roomId: string;
  children: (beside: Beside) => ReactNode;
}) {
  const members = useMembers(roomId);
  const details = useStreamValue('room', { roomId }, useAccount());
  return children({ roomId, members, complete: details?.membersLoaded === true });
}
/** The members of the only room searched, or else of the room beside. */
export function WithMembers({
  scope,
  children,
}: {
  scope: string[];
  children: (beside: Beside) => ReactNode;
}) {
  const beside = useSelectedRoom();
  const roomId = scope.length === 1 ? scope[0] : beside;
  return roomId ? <MembersOf roomId={roomId}>{children}</MembersOf> : children(NOBODY);
}

export const peopleRows = (
  people: ReturnType<typeof usePickPeople>,
  kind: PeopleKind,
  asked: string,
  { chosen, top }: Choice,
  onPick: (userId: string) => void
): PickRows[] => {
  // Until it is known who was active, the list would show in another order.
  if (people.waiting && !asked.trim()) return [];
  return peopleGroups({
    asked,
    top: top.map(people.personOf),
    // "Mentions you" is a filter of its own.
    you: kind === 'mentioned' ? undefined : people.you,
    lately: people.lately,
    room: people.room,
    roomName: people.roomName,
    more: people.more,
  }).map(({ heading, items }) => ({
    heading,
    rows: items.map((person) => ({
      key: person.userId,
      title: person.name,
      sub: person.userId,
      picture: <PersonPicture person={person} size={36} />,
      says: person.says,
      picked: chosen.includes(person.userId),
      onPick: () => onPick(person.userId),
    })),
  }));
};

function WithChoice({
  children,
  chosen,
  onChange,
  onCount,
}: {
  chosen: string[];
  onChange: ManyProps['onChange'];
  onCount: (count?: number) => void;
  children: (choice: Choosing) => ReactNode;
}) {
  return children(useChoice(chosen, onChange, onCount));
}
/** A picker of several: what is ticked counts when its box closes. */
function ManyPicker({ title, trigger, chosen = [], onChange, children }: ManyProps) {
  const [count, setCount] = useState<number>();
  return (
    <Picker title={title} trigger={trigger} count={count}>
      {(close) => (
        <WithChoice chosen={chosen} onChange={onChange} onCount={setCount}>
          {(choice) => children(choice, close)}
        </WithChoice>
      )}
    </Picker>
  );
}

type BoxProps = { choice: Choosing; onClose: () => void };

function PeopleBox({
  title,
  kind,
  scope,
  beside,
  choice,
  onClose,
}: BoxProps & { title: string; kind: PeopleKind; scope: string[]; beside: Beside }) {
  const [asked, setAsked] = useState('');
  const people = usePickPeople(kind, scope, asked, beside.roomId, beside.members, beside.complete);
  return (
    <PickFrame
      title={title}
      onClose={onClose}
      fields={
        <PickField
          label={title}
          placeholder="Name or @user:server"
          asked={asked}
          onAsked={setAsked}
          onClose={onClose}
        />
      }
    >
      <PickList
        groups={peopleRows(people, kind, asked, choice, (userId) => {
          choice.pick(userId, !!asked.trim());
          setAsked('');
        })}
        nothing="Nobody found"
        loading={people.waiting || people.looking}
        failed={people.failed ? 'Some people may be missing.' : undefined}
      />
    </PickFrame>
  );
}

const peoplePicker = (title: string, kind: PeopleKind) =>
  function PeoplePicker({ scope, ...many }: Many & { scope: string[] }) {
    return (
      <ManyPicker title={title} {...many}>
        {(choice, close) => (
          <WithMembers scope={scope}>
            {(beside) => <PeopleBox {...{ title, kind, scope, beside, choice }} onClose={close} />}
          </WithMembers>
        )}
      </ManyPicker>
    );
  };
export const FromPicker = peoplePicker(FILTER_NAMES.senders, 'senders');
export const MentionPicker = peoplePicker(FILTER_NAMES.mentions, 'mentioned');

const sign = (icon: IconSrc) => (
  <span className={css.Sign}>
    <Icon size="200" src={icon} />
  </span>
);

function SiteBox({ scope, choice, onClose }: BoxProps & { scope: string[] }) {
  const [asked, setAsked] = useState('');
  const all = useSuggestions('domains', scope, '');
  const typed = useSuggestions('domains', scope, asked);
  const known = all.answer?.items;
  const more = typed.answer?.items;
  const sites = useSteadyOrder(
    useMemo(() => [...new Set([...(known ?? []), ...(more ?? [])])], [known, more]),
    (site) => site
  );
  const looking = !!asked.trim() && (typed.words !== asked.trim() || !typed.ready);
  return (
    <PickFrame
      title={FILTER_NAMES.domains}
      onClose={onClose}
      fields={
        <PickField
          label={FILTER_NAMES.domains}
          placeholder="Site, like example.org"
          asked={asked}
          onAsked={setAsked}
          onClose={onClose}
        />
      }
    >
      <PickList
        groups={siteGroups(asked, all.waiting ? [] : sites, choice.top).map(
          ({ heading, items }) => ({
            heading,
            rows: items.map((site) => ({
              key: site,
              title: site,
              picture: sign(Icons.Link),
              short: true,
              picked: choice.chosen.includes(site),
              onPick: () => {
                choice.pick(site, !!asked.trim());
                setAsked('');
              },
            })),
          })
        )}
        nothing={asked.trim() ? 'No site found' : 'No links yet'}
        loading={all.waiting || looking}
        failed={all.failed || typed.failed ? 'Some sites may be missing.' : undefined}
      />
    </PickFrame>
  );
}

export function SitePicker({ scope, ...many }: Many & { scope: string[] }) {
  return (
    <ManyPicker title={FILTER_NAMES.domains} {...many}>
      {(choice, close) => <SiteBox {...{ scope, choice }} onClose={close} />}
    </ManyPicker>
  );
}

/** The space each room is in; of those in the space in view, nothing. */
const useSpaceNames = () => {
  const here = useSpaceIdOptionally();
  const rooms = useRoomList();
  const spaces = useStreamItems('spaces', {}, useAccount());
  return useMemo(() => {
    const names = new Map<string, string | undefined>();
    spaces.forEach((space) => {
      const name = rooms.find((room) => room.roomId === space.roomId)?.name;
      space.children.forEach((child) => {
        if (space.roomId === here) names.set(child.roomId, undefined);
        else if (!names.has(child.roomId)) names.set(child.roomId, name);
      });
    });
    return names;
  }, [spaces, rooms, here]);
};

function RoomsBox({ offered, choice, onClose }: BoxProps & { offered: string[] }) {
  const [asked, setAsked] = useState('');
  const beside = useSelectedRoom();
  const all = useRoomList();
  const spaces = useSpaceNames();
  // The room beside first, then the rooms by their latest message.
  const latest = useMemo(() => {
    const wanted = new Set(offered);
    return all
      .filter((room) => wanted.has(room.roomId))
      .sort(
        (a, b) =>
          Number(b.roomId === beside) - Number(a.roomId === beside) ||
          (b.recencyTs ?? 0) - (a.recencyTs ?? 0)
      );
  }, [all, offered, beside]);
  const steady = useSteadyOrder(latest, (room) => room.roomId);
  const isTop = (roomId: string) => choice.top.includes(roomId);
  const rooms = [
    ...steady.filter((room) => isTop(room.roomId)),
    ...steady.filter((room) => !isTop(room.roomId)),
  ];
  return (
    <PickFrame
      title={FILTER_NAMES.rooms}
      onClose={onClose}
      fields={
        <PickField
          label={FILTER_NAMES.rooms}
          placeholder="Room"
          asked={asked}
          onAsked={setAsked}
          onClose={onClose}
        />
      }
    >
      <PickList
        groups={[
          {
            rows: matching(rooms, asked, (room) => [room.name, room.canonicalAlias]).map(
              (room) => ({
                key: room.roomId,
                title: room.name,
                sub: spaces.get(room.roomId),
                picture: <RoomPicture room={room} size={36} />,
                picked: choice.chosen.includes(room.roomId),
                onPick: () => {
                  choice.pick(room.roomId, !!asked.trim());
                  setAsked('');
                },
              })
            ),
          },
        ]}
        nothing="No room found"
      />
    </PickFrame>
  );
}

export function RoomsPicker({ offered, ...many }: Many & { offered: string[] }) {
  return (
    <ManyPicker title={FILTER_NAMES.rooms} {...many}>
      {(choice, close) => <RoomsBox {...{ offered, choice }} onClose={close} />}
    </ManyPicker>
  );
}

const KIND_SIGNS: Record<(typeof HAS_OPTIONS)[number]['key'], IconSrc> = {
  image: Icons.Photo,
  video: Icons.VideoCamera,
  audio: Icons.Headphone,
  file: Icons.File,
  url: Icons.Link,
  poll: Icons.OrderList,
  sticker: Icons.Sticker,
  location: Icons.Pin,
};

export function KindPicker(many: Many) {
  return (
    <ManyPicker title={FILTER_NAMES.has} {...many}>
      {(choice, close) => (
        <PickFrame title={FILTER_NAMES.has} onClose={close}>
          <PickList
            groups={[
              {
                rows: HAS_OPTIONS.map(({ key, label }) => ({
                  key,
                  title: label,
                  picture: sign(KIND_SIGNS[key]),
                  short: true,
                  picked: choice.chosen.includes(key),
                  onPick: () => choice.pick(key, false),
                })),
              },
            ]}
          />
        </PickFrame>
      )}
    </ManyPicker>
  );
}
