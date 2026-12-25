import React, { MouseEvent, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Icon, Icons, Input, Spinner } from 'folds';
import type { Member } from '../../../../../backend/protocol.gen';
import { useDepartedMembers } from '../../../../hooks/useDepartedMembers';
import { memberName, useMembers } from '../../../../hooks/useMembers';
import { useSetting } from '../../../../state/preferences';
import { useOpenPersonCard } from '../../../../state/personCard';
import { MEMBER_FILTERS, MEMBER_ORDERS } from '../../../room/memberList';
import { Act, Option, Pick } from '../../controls';
import { PersonFace } from '../../faces';
import { LinkRow, Row, Section } from '../../rows';
import { byRole, firstOf, isMeant } from '../members';
import { useRoomHere } from '../room';
import { useRoles } from '../useRoles';
import * as css from '../room.css';

/** So many rows are there at first, and so many more whenever their end comes near. */
const STEP = 100;

const FILTERS: Option[] = MEMBER_FILTERS.map(({ name }) => ({ value: name, label: name }));
const ORDERS: Option[] = MEMBER_ORDERS.map(({ name }, index) => ({
  value: String(index),
  label: name,
}));

const people = (count: number): string =>
  count === 1 ? '1 person' : `${count.toLocaleString()} people`;

/** Tells when the end of a list comes near what is in view. */
function End({ onNear }: { onNear: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const near = useRef(onNear);
  near.current = onNear;
  useEffect(() => {
    if (!ref.current) return undefined;
    const observer = new IntersectionObserver(
      (seen) => seen.some((one) => one.isIntersecting) && near.current(),
      { rootMargin: '1200px 0px' }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} />;
}

function MemberRow({
  member,
  onOpen,
}: {
  member: Member;
  onOpen: (member: Member, evt: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { userId, avatarUrl } = member;
  const name = memberName(member, userId);
  return (
    <LinkRow
      before={<PersonFace id={userId} name={name} picture={avatarUrl} />}
      title={name}
      note={userId}
      onClick={(evt) => onOpen(member, evt)}
    />
  );
}

/** Everyone in the room by their role, and who was; a press opens their profile. */
export function MembersPage() {
  const { room, who, details, founders, foreign } = useRoomHere();
  const members = useMembers(room.roomId);
  const { role } = useRoles();
  const openCard = useOpenPersonCard();
  const [filterName, setFilterName] = useState(MEMBER_FILTERS[0].name);
  // The same order as in the member column beside a room.
  const [orderIndex, setOrderIndex] = useSetting('memberSort');
  const [typed, setTyped] = useState('');
  const query = useDeferredValue(typed);
  const [count, setCount] = useState(STEP);
  const filter = MEMBER_FILTERS.find(({ name }) => name === filterName) ?? MEMBER_FILTERS[0];
  const order = MEMBER_ORDERS[orderIndex] ?? MEMBER_ORDERS[0];
  const joined = filter === MEMBER_FILTERS[0];

  const found = useMemo(
    () =>
      members
        .filter((member) => filter.matches(member) && isMeant(member, query))
        .sort(order.compare),
    [members, filter, order, query]
  );
  const groups = useMemo(() => {
    if (!joined) return found.length > 0 ? [{ name: filter.name, members: found }] : [];
    const levelOf = (member: Member) =>
      founders.has(member.userId) ? Infinity : member.powerLevel ?? Infinity;
    const nameOf = (level: number) => {
      const { name } = role(level);
      return name === 'Everyone' ? 'Members' : name;
    };
    return byRole(found, levelOf, nameOf);
  }, [found, joined, filter, founders, role]);

  // Another list starts at its top.
  useEffect(() => setCount(STEP), [filterName, orderIndex, query]);
  const open = (member: Member, { currentTarget }: MouseEvent<HTMLButtonElement>) =>
    openCard(
      room.roomId,
      member.userId,
      currentTarget.getBoundingClientRect(),
      'Bottom',
      foreign ? who : undefined
    );

  const departed = useDepartedMembers(room.roomId, !!filter.departed);
  const loading = !details?.membersLoaded || departed.state === 'loading';
  const failed = !loading && departed.state === 'failed';
  const shown = firstOf(groups, count);
  const noteOf = (name: string, index: number): string | undefined => {
    if (!joined || query.trim()) {
      return people(groups.find((group) => group.name === name)?.members.length ?? 0);
    }
    return index === groups.length - 1 ? `${room.joinedCount.toLocaleString()} in all` : undefined;
  };
  return (
    <>
      <div className={css.Tools}>
        <div className={css.Find}>
          <Input
            variant="Secondary"
            size="300"
            radii="400"
            aria-label="Find a member"
            placeholder="Find a member"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            before={<Icon size="50" src={Icons.Search} />}
            onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setTyped(evt.target.value)}
            onKeyDown={(evt) => {
              if (evt.key !== 'Escape' || !typed) return;
              evt.stopPropagation();
              setTyped('');
            }}
          />
        </div>
        <Pick label="Show" value={filter.name} options={FILTERS} onChange={setFilterName} />
        <Pick
          label="Order"
          value={String(MEMBER_ORDERS.indexOf(order))}
          options={ORDERS}
          onChange={(next) => setOrderIndex(Number(next))}
        />
      </div>
      {shown.map((group, index) => (
        <Section key={group.name} title={group.name} note={noteOf(group.name, index)}>
          {group.members.map((member) => (
            <MemberRow key={member.userId} member={member} onOpen={open} />
          ))}
        </Section>
      ))}
      {found.length > count && <End key={count} onNear={() => setCount(count + STEP)} />}
      {failed && (
        <Section title={found.length > 0 ? 'Everyone else' : filter.name}>
          <Row title="Could not load more">
            <Act icon={Icons.Reload} onClick={departed.retry}>
              Try again
            </Act>
          </Row>
        </Section>
      )}
      {(loading || (found.length === 0 && !failed)) && (
        <Section title={loading ? 'Everyone else' : filter.name}>
          <Row
            title={loading ? 'The rest of the list is on its way' : 'Nobody'}
            note={!loading && query.trim() ? 'Nobody is called that.' : undefined}
          >
            {loading && <Spinner size="200" variant="Secondary" />}
          </Row>
        </Section>
      )}
    </>
  );
}
