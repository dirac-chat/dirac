import React, { ReactNode } from 'react';
import { Badge, Box, Chip, Icon, Icons, MenuItem, Scroll, Text, config, toRem } from 'folds';
import { StackedAvatar } from '../../components/stacked-avatar';
import { IdBeside } from '../../components/user-id';
import { memberName, memberNameWithId, useMembersOf } from '../../hooks/useMembers';
import { CallMenu } from '../call/CallMenu';
import { PersonAvatar, PersonPicture, useOpenProfile } from '../call/person';
import type { CallEntry } from './entries';
import * as css from './styles.css';

type PeopleProps = {
  roomId: string;
  entries: CallEntry[];
};

/** The people behind `entries` with what the room knows of them. */
const usePeople = (roomId: string, entries: CallEntry[]) => {
  const lookup = useMembersOf(
    roomId,
    entries.map(({ userId }) => userId)
  );
  return entries.map((entry) => {
    const member = lookup(entry.userId);
    return { ...entry, member, name: memberName(member, entry.userId) };
  });
};

/** As many as there are may be in a call: the list scrolls rather than leave the window. */
const LIST_SIZE = { display: 'flex', maxWidth: toRem(300), maxHeight: '75vh' };
const scrolling = (items: ReactNode) => (
  <Box grow="Yes">
    <Scroll visibility="Hover" size="0" hideTrack>
      {items}
    </Scroll>
  </Box>
);

/** How many devices are in the call; a press lists them, each leading to the person's profile. */
export function LiveCount({ roomId, entries }: PeopleProps) {
  // Followed also while the list is closed, so that it opens with its names.
  const people = usePeople(roomId, entries);
  const openProfile = useOpenProfile(roomId, 'Right');
  return (
    <CallMenu
      align="Start"
      style={LIST_SIZE}
      scroll={scrolling}
      button={(open, press) => (
        <Chip
          as="button"
          type="button"
          aria-expanded={open}
          onClick={press}
          radii="Pill"
          fill="Soft"
          variant="Surface"
          before={<Badge fill="Solid" size="200" variant="Critical" />}
          after={<Icon src={open ? Icons.ChevronBottom : Icons.ChevronTop} size="50" />}
        >
          <Text className={css.LiveChipText} truncate size="L400" as="span">
            {entries.length} Live
          </Text>
        </Chip>
      )}
    >
      {() =>
        people.map(({ key, userId, member, name }) => (
          <MenuItem
            key={key}
            type="button"
            onClick={openProfile(userId)}
            before={<PersonAvatar userId={userId} member={member} />}
            size="400"
            radii="300"
            variant="Surface"
            style={{ paddingLeft: config.space.S200 }}
          >
            <Box direction="Column" style={{ minWidth: 0 }}>
              <Text truncate size="T300">
                {name}
              </Text>
              {member?.nameAmbiguous && <IdBeside userId={userId} />}
            </Box>
          </MenuItem>
        ))
      }
    </CallMenu>
  );
}

const PICTURES = 6;

type PicturesProps = PeopleProps & {
  /** The keys of the entries of those who speak now. */
  speaking: ReadonlySet<string>;
};
/** The first few in the call, with a ring around who speaks; a press opens their profile. */
export function PeoplePictures({ roomId, entries, speaking }: PicturesProps) {
  const people = usePeople(roomId, entries.slice(0, PICTURES));
  const openProfile = useOpenProfile(roomId, 'Top');
  const unseen = entries.length - people.length;
  return (
    <Box alignItems="Center">
      {people.map(({ key, userId, member }) => (
        <StackedAvatar
          key={key}
          as="button"
          type="button"
          title={memberNameWithId(member, userId)}
          onClick={openProfile(userId)}
          className={speaking.has(key) ? css.SpeakerAvatarOutline : undefined}
          radii="Pill"
          size="200"
          variant="Background"
        >
          <PersonPicture userId={userId} member={member} />
        </StackedAvatar>
      ))}
      {unseen > 0 && (
        <Text style={{ paddingLeft: config.space.S100 }} size="L400">
          +{unseen}
        </Text>
      )}
    </Box>
  );
}
