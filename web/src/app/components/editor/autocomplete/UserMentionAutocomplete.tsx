import React, { useCallback, useMemo, useState } from 'react';
import { Avatar, Icon, Icons } from 'folds';
import { useAccount, useStreamValue } from '../../../../backend/hooks';
import type { Member } from '../../../../backend/protocol.gen';
import { SearchItemStrGetter, UseAsyncSearchOptions } from '../../../hooks/useAsyncSearch';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { memberName, useMembers } from '../../../hooks/useMembers';
import { useRoomSummary } from '../../../hooks/useRooms';
import { getMxIdLocalPart, getMxIdServer } from '../../../utils/matrix';
import { UserAvatar } from '../../user-avatar';
import { createMentionElement } from '../utils';
import { MentionRecency, mentionRecency, orderMentions } from './mentionOrder';
import {
  MOST_OFFERED,
  Suggestion,
  SuggestionList,
  SuggestionsProps,
  idFromText,
  useSuggested,
  useTake,
} from './suggestions';

const SEARCH: UseAsyncSearchOptions = { limit: 1000, matchOptions: { contain: true } };

/** The word that offers everyone at once. */
const EVERYONE = 'room';

const MENTIONABLE: ReadonlySet<Member['membership']> = new Set(['joined', 'invited', 'knocked']);

const nameOf = (member: Member): string => memberName(member, member.userId);
const userNameOf = ({ userId }: Member): string => getMxIdLocalPart(userId) ?? userId;
const namesOf = (member: Member): string[] => [nameOf(member), userNameOf(member)];

/** The whole ID too once the text looks like one, though a name may look so as well. */
const textsOf: SearchItemStrGetter<Member> = (member, query) =>
  query.startsWith('@') || query.includes(':')
    ? [...namesOf(member), member.userId]
    : namesOf(member);

/**
 * Who was active lately, as of when the list opened or the text last changed:
 * a message that comes in moves nobody from under the pointer.
 */
const useRecencyFor = (roomId: string, text: string): MentionRecency => {
  const users = useStreamValue('mentionRecency', { roomId }, useAccount());
  const [held, hold] = useState({ text, users });
  const now = held.text === text ? held : { text, users };
  if (now !== held) hold(now);
  return useMemo(() => mentionRecency(now.users), [now.users]);
};

function PersonPicture({ userId, src, alt }: { userId: string; src?: string; alt?: string }) {
  return (
    <Avatar size="200" aria-hidden>
      <UserAvatar
        userId={userId}
        src={src}
        alt={alt}
        renderFallback={() => <Icon size="50" src={Icons.User} filled />}
      />
    </Avatar>
  );
}

/** The people that `@` and what follows it may mean. */
export function UserMentionAutocomplete(props: SuggestionsProps) {
  const {
    roomId,
    query: { text },
    requestClose,
  } = props;
  const account = useAccount();
  const mediaUrl = useMediaUrl();
  const room = useRoomSummary(roomId);
  const members = useMembers(roomId);
  const recency = useRecencyFor(roomId, text);
  const take = useTake(props);

  const people = useMemo(
    () => members.filter(({ membership }) => MENTIONABLE.has(membership)),
    [members]
  );
  const { found, findNow } = useSuggested(people, textsOf, text, SEARCH);
  const inOrder = useCallback(
    (matching: Member[] | undefined) =>
      orderMentions(matching ?? people, text, recency, ({ userId }) => userId, namesOf).slice(
        0,
        MOST_OFFERED
      ),
    [people, text, recency]
  );
  const offered = useMemo(() => inOrder(found), [inOrder, found]);

  const mention = (id: string, name: string, highlight: boolean) =>
    take(createMentionElement(id, name.startsWith('@') ? name : `@${name}`, highlight));

  const isEveryone = text === EVERYONE;
  const roomAddress = room?.canonicalAlias || roomId;
  const takeEveryone = () => mention(roomAddress, EVERYONE, true);
  const takeMember = (member: Member) =>
    mention(member.userId, nameOf(member), member.userId === account);
  const unknownId = idFromText('@', text, getMxIdServer(account) ?? '');
  const takeUnknown = () => mention(unknownId, unknownId, unknownId === account);

  const takeFirst = () => {
    if (isEveryone) {
      takeEveryone();
      return;
    }
    const [first] = inOrder(findNow());
    if (first) takeMember(first);
    else takeUnknown();
  };

  return (
    <SuggestionList heading="Mentions" requestClose={requestClose} onTab={takeFirst}>
      {isEveryone && (
        <Suggestion onTake={takeEveryone} before={<PersonPicture userId={roomAddress} />}>
          {`@${EVERYONE}`}
        </Suggestion>
      )}
      {offered.map((member) => (
        <Suggestion
          key={member.userId}
          onTake={() => takeMember(member)}
          before={
            <PersonPicture
              userId={member.userId}
              src={mediaUrl(member.avatarUrl, 32)}
              alt={nameOf(member)}
            />
          }
          detail={member.userId}
        >
          {nameOf(member)}
        </Suggestion>
      ))}
      {offered.length === 0 && (
        <Suggestion onTake={takeUnknown} before={<PersonPicture userId={unknownId} />}>
          {unknownId}
        </Suggestion>
      )}
    </SuggestionList>
  );
}
