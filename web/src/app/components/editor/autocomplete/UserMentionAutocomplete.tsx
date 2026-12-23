import React, { useEffect, useMemo, useState, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Editor } from 'slate';
import { Avatar, Icon, Icons, MenuItem, Text } from 'folds';

import { AutocompleteQuery } from './autocompleteQuery';
import { AutocompleteMenu } from './AutocompleteMenu';
import { memberName, useMembers } from '../../../hooks/useMembers';
import { useRoomSummary } from '../../../hooks/useRooms';
import { useMediaUrl } from '../../../hooks/useMediaClient';
import { useAccount, useStreamValue } from '../../../../backend/hooks';
import { Member } from '../../../../backend/protocol.gen';
import {
  SearchItemStrGetter,
  UseAsyncSearchOptions,
  useAsyncSearch,
} from '../../../hooks/useAsyncSearch';
import { onTabPress } from '../../../utils/keyboard';
import { createMentionElement, moveCursor, replaceWithElement } from '../utils';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../../utils/matrix';
import { UserAvatar } from '../../user-avatar';
import { MentionRecency, mentionRecency, orderMentions } from './mentionOrder';

type MentionAutoCompleteHandler = (userId: string, name: string) => void;

const userIdFromQueryText = (ownUserId: string, text: string) =>
  isUserId(`@${text}`)
    ? `@${text}`
    : `@${text}${text.endsWith(':') ? '' : ':'}${getMxIdServer(ownUserId)}`;

function UnknownMentionItem({
  userId,
  name,
  handleAutocomplete,
}: {
  userId: string;
  name: string;
  handleAutocomplete: MentionAutoCompleteHandler;
}) {
  return (
    <MenuItem
      as="button"
      radii="300"
      onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
        onTabPress(evt, () => handleAutocomplete(userId, name))
      }
      onClick={() => handleAutocomplete(userId, name)}
      before={
        <Avatar size="200">
          <UserAvatar
            userId={userId}
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </Avatar>
      }
    >
      <Text style={{ flexGrow: 1 }} size="B400">
        {name}
      </Text>
    </MenuItem>
  );
}

type UserMentionAutocompleteProps = {
  roomId: string;
  editor: Editor;
  query: AutocompleteQuery<string>;
  requestClose: () => void;
};

const withAllowedMembership = (member: Member): boolean =>
  member.membership === 'joined' ||
  member.membership === 'invited' ||
  member.membership === 'knocked';

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  limit: 1000,
  matchOptions: {
    contain: true,
  },
};

const mxIdToName = (mxId: string) => getMxIdLocalPart(mxId) ?? mxId;
const getRoomMemberStr: SearchItemStrGetter<Member> = (member, query) => [
  member.displayName || mxIdToName(member.userId),
  query.startsWith('@') || query.indexOf(':') > -1 ? member.userId : mxIdToName(member.userId),
];

export function UserMentionAutocomplete({
  roomId,
  editor,
  query,
  requestClose,
}: UserMentionAutocompleteProps) {
  const ownUserId = useAccount();
  const mediaUrl = useMediaUrl();
  const roomAliasOrId = useRoomSummary(roomId)?.canonicalAlias || roomId;
  const allMembers = useMembers(roomId);
  const members = useMemo(() => [...allMembers], [allMembers]);

  const [result, search, resetSearch] = useAsyncSearch(members, getRoomMemberStr, SEARCH_OPTIONS);

  // Who spoke lately and whom the account mentioned, as the list was when
  // it opened or the text last changed: a message that arrives meanwhile
  // does not move the suggestions under the pointer.
  const recencyNow = useStreamValue('mentionRecency', { roomId }, ownUserId);
  const [taken, setTaken] = useState<{ text: string; recency: MentionRecency }>(() => ({
    text: query.text,
    recency: mentionRecency(recencyNow),
  }));
  if (taken.text !== query.text) {
    setTaken({ text: query.text, recency: mentionRecency(recencyNow) });
  }
  const autoCompleteMembers = useMemo(
    () =>
      orderMentions(
        (result ? result.items : members).filter(withAllowedMembership),
        result ? result.query : '',
        taken.recency,
        (member) => member.userId,
        (member) => [
          member.displayName || mxIdToName(member.userId),
          mxIdToName(member.userId),
          member.userId,
        ]
      ).slice(0, 20),
    [result, members, taken.recency]
  );

  useEffect(() => {
    if (query.text) search(query.text);
    else resetSearch();
  }, [query.text, search, resetSearch]);

  const getName = (member: Member) => memberName(member, member.userId);

  const handleAutocomplete: MentionAutoCompleteHandler = (uId, name) => {
    const mentionEl = createMentionElement(
      uId,
      name.startsWith('@') ? name : `@${name}`,
      ownUserId === uId || roomAliasOrId === uId
    );
    replaceWithElement(editor, query.range, mentionEl);
    moveCursor(editor, true);
    requestClose();
  };

  useKeyDown(window, (evt: KeyboardEvent) => {
    onTabPress(evt, () => {
      if (query.text === 'room') {
        handleAutocomplete(roomAliasOrId, '@room');
        return;
      }
      if (autoCompleteMembers.length === 0) {
        const userId = userIdFromQueryText(ownUserId, query.text);
        handleAutocomplete(userId, userId);
        return;
      }
      const roomMember = autoCompleteMembers[0];
      handleAutocomplete(roomMember.userId, getName(roomMember));
    });
  });

  return (
    <AutocompleteMenu headerContent={<Text size="L400">Mentions</Text>} requestClose={requestClose}>
      {query.text === 'room' && (
        <UnknownMentionItem
          userId={roomAliasOrId}
          name="@room"
          handleAutocomplete={handleAutocomplete}
        />
      )}
      {autoCompleteMembers.length === 0 ? (
        <UnknownMentionItem
          userId={userIdFromQueryText(ownUserId, query.text)}
          name={userIdFromQueryText(ownUserId, query.text)}
          handleAutocomplete={handleAutocomplete}
        />
      ) : (
        autoCompleteMembers.map((roomMember) => {
          const avatarUrl = mediaUrl(roomMember.avatarUrl, 32);
          return (
            <MenuItem
              key={roomMember.userId}
              as="button"
              radii="300"
              onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
                onTabPress(evt, () => handleAutocomplete(roomMember.userId, getName(roomMember)))
              }
              onClick={() => handleAutocomplete(roomMember.userId, getName(roomMember))}
              after={
                <Text size="T200" priority="300" truncate>
                  {roomMember.userId}
                </Text>
              }
              before={
                <Avatar size="200" aria-hidden>
                  <UserAvatar
                    userId={roomMember.userId}
                    src={avatarUrl ?? undefined}
                    alt={getName(roomMember)}
                    renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                  />
                </Avatar>
              }
            >
              <Text style={{ flexGrow: 1 }} size="B400" truncate>
                {getName(roomMember)}
              </Text>
            </MenuItem>
          );
        })
      )}
    </AutocompleteMenu>
  );
}
