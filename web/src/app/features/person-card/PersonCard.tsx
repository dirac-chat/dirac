import React, { RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Avatar, Icon, Icons, Text } from 'folds';
import {
  useAccount,
  useCommand,
  useStreamItems,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { Act } from '../../components/act';
import { BannerBox } from '../../components/banner';
import { UserAvatar } from '../../components/user-avatar';
import { useProfileRoom } from '../../components/user-profile/context';
import { userReportFailure } from '../../components/user-profile/userReport';
import { vouchShown } from '../../components/user-profile/vouch';
import { useBlockedMentionsSet } from '../../hooks/useBlockedMentions';
import { useAccountCapabilities } from '../../hooks/useCapabilities';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useMeantPress } from '../../hooks/useMeantPress';
import { memberName, useMember, useMembersKnown } from '../../hooks/useMembers';
import { useProfile } from '../../hooks/useProfile';
import { readPowerLevel } from '../../hooks/usePowerLevels';
import { getPowerLevelTag, getPowers } from '../../hooks/usePowerLevelTags';
import { useGetPowerTag, usePowerTags } from '../../hooks/usePowerTags';
import { namedCreators, useOwnPermissions } from '../../hooks/useRoomDetails';
import { useRoomList } from '../../hooks/useRooms';
import { profileBadge, useUserPresence } from '../../hooks/useUserPresence';
import { getExploreServerPath, getHomeNewChatPath, withSearchParam } from '../../pages/pathUtils';
import { getMatrixToUser } from '../../plugins/matrix-to';
import { loggedInAccounts } from '../../state/backend';
import { hiddenUserMediaKey } from '../../state/hiddenMedia';
import { useIsMediaHidden, useSetMediaHidden } from '../../state/hooks/hiddenMedia';
import { nameInitials } from '../../utils/common';
import { openExternalUrl } from '../../utils/desktop';
import { copyToClipboard, selectFile } from '../../utils/dom';
import { homeserverStateReader, readToChange } from '../../utils/homeserverState';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { personOf } from '../../utils/profilePerson';
import { pickForNewChat } from '../new-chat/pickedHere';
import { bannerOf, hasProfileFields, maySetBanner } from '../places/profileBanner';
import { hasCamera } from '../verification/qr';
import { MoreMenu } from './CardMenu';
import { MutualRooms } from './MutualRooms';
import { Question } from './Question';
import { RoleChoice, RoleLine } from './RoleLine';
import { BlockedNotice, ReplacedNotice, Standing } from './Standing';
import { useReplacedPeople } from '../replaced-identity';
import { Strip } from './Strip';
import { Who } from './Who';
import { SameName } from './SameName';
import {
  Entry,
  askBeforeRole,
  mayShowBanner,
  menuOf,
  rightsOver,
  rolesToGive,
  standingOf,
  withRole,
} from './rules';
import { useDoing } from './useDoing';
import type { WayOut } from './useWaysOut';
import * as css from './card.css';
import { nameInWords } from '../../utils/nameInWords';
import { PicturesAsked, usePicturesHeld } from '../../state/hooks/picturesHeld';

/** What the lower half of the card asks or says in place of what it has. */
type Asked =
  | { t: 'put out'; ban: boolean }
  | { t: 'report'; sent: boolean }
  | { t: 'role'; choice: RoleChoice; resign: boolean };

/** Which of several accounts the card is looked at with. */
function AccountPlate({ own, held }: { own: AccountSummary; held: boolean }) {
  const { account, displayName } = own;
  const name = displayName ?? getMxIdLocalPart(account) ?? account;
  return (
    <span
      className={css.Plate}
      role="img"
      aria-label={`Account: ${name}`}
      title={displayName ? `${displayName}\n${account}` : account}
    >
      <Avatar className={css.PlateFace} radii="300">
        <UserAvatar
          userId={account}
          src={held ? undefined : own.avatarUrl}
          alt=""
          renderFallback={() => <Text size="T200">{nameInitials(name)}</Text>}
        />
      </Avatar>
    </span>
  );
}

/** Changes one's own banner, on the banner itself. */
function BannerPlate({ own, has }: { own: AccountSummary; has: boolean }) {
  const [file, setFile] = useState<File>();
  return (
    <>
      <button
        type="button"
        className={`${css.Plate} ${css.BannerPlate}`}
        onClick={async () => setFile(await selectFile('image/*'))}
      >
        <Icon size="50" src={Icons.Photo} />
        <Text as="span" size="B300">
          {has ? 'Change banner' : 'Add banner'}
        </Text>
      </button>
      {file && <BannerBox account={own} file={file} onClose={() => setFile(undefined)} />}
    </>
  );
}

/** A person, as the room the card was opened in knows them, and what can be done. */
export function PersonCard({
  userId,
  rootRef,
  nameId,
  onLeave,
}: {
  userId: string;
  /** What takes the focus when a question is answered. */
  rootRef: RefObject<HTMLDivElement | null>;
  /** The ID of the name on it, which the dialog is called by. */
  nameId: string;
  /** Closes the card, then goes there. */
  onLeave: (way?: WayOut) => void;
}) {
  const account = useAccount();
  const command = useCommand();
  const own = userId === account;
  const server = getMxIdServer(userId) ?? '';
  const accounts = loggedInAccounts(useStreamItems('accounts', {}, undefined));
  const summary = accounts.find((one) => one.account === account);

  // --- The room, and what may be done in it.
  const { roomId, details, powerLevels, creators } = useProfileRoom();
  const roomName = details?.summary.name ?? 'this room';
  const member = useMember(roomId, userId);
  const standing = standingOf(member);
  // Someone missing is not in the room only once all its members are here, and
  // is not unknown again while they are read anew.
  const allKnown = useMembersKnown(roomId) && !!details?.membersLoaded;
  const wasKnown = useRef(false);
  if (allKnown) wasKnown.current = true;
  const known = !!member || wasKnown.current;
  const permissions = useOwnPermissions(details);
  const powerOf = (id: string) =>
    creators.has(id) ? Infinity : readPowerLevel.user(powerLevels, id);
  const ownPower = powerOf(account);
  const level = powerOf(userId);
  const powers = rightsOver({
    own,
    ownPower,
    theirPower: level,
    can: {
      invite: permissions.action('invite'),
      kick: permissions.action('kick'),
      ban: permissions.action('ban'),
      levels: permissions.stateEvent('m.room.power_levels'),
    },
  });
  const rights = known ? powers : { ...powers, invite: false, ban: false };
  const tags = usePowerTags(roomId, powerLevels);
  const tag = useGetPowerTag(roomId, creators, powerLevels)(userId);
  const choices = useMemo(
    (): RoleChoice[] =>
      rights.role
        ? rolesToGive(getPowers(tags), ownPower).map((one) => ({
            level: one,
            tag: getPowerLevelTag(tags, one),
          }))
        : [],
    [rights.role, tags, ownPower]
  );

  // --- What the account made of the person.
  const blocked = useIgnoredUsers().includes(userId);
  const mentionsBlocked = useBlockedMentionsSet().has(userId);
  const mediaKey = hiddenUserMediaKey(userId);
  const mediaHidden = useIsMediaHidden(mediaKey);
  const setMediaHidden = useSetMediaHidden();
  const vouch = vouchShown(
    useStreamValue('userVerification', { userId }, account),
    useStreamStatus('userVerification', { userId }, account)
  );

  // --- Who it is. The profile is asked for only where something of it shows:
  // the banner, or the name and picture of someone the room does not know.
  const capabilities = useAccountCapabilities();
  const serverHasFields = hasProfileFields(capabilities);
  const bannerAllowed = mayShowBanner({
    own,
    membership: member?.membership,
    blocked,
    mediaHidden,
    serverHasFields,
  });
  const unknown = !member && details !== undefined;
  const { data: profile } = useProfile(userId, unknown || bannerAllowed);
  const person = member ?? { userId, ...personOf(profile) };
  const name = memberName(person, userId);
  const replaced = useReplacedPeople(roomId)?.includes(userId);
  const picture = person.avatarUrl;
  const presence = profileBadge(useUserPresence(userId));

  // --- Its pictures: where none load by themselves, a press shows both until it closes.
  const [shown, setShown] = useState(false);
  const banner = bannerAllowed ? bannerOf(profile) : undefined;
  const held = usePicturesHeld();
  const waits = held && !shown && (!!picture || banner !== undefined);
  const show = () => setShown(true);

  // --- What it does.
  const [asked, setAsked] = useState<Asked>();
  const doing = useDoing();
  const giving = useDoing();
  const rooms = useRoomList();
  const answered = () => {
    setAsked(undefined);
    // The button that was pressed is gone with its question.
    rootRef.current?.focus();
  };

  // What the buttons below do is something else once any of this changes.
  const { invite, kick, ban, unban } = rights;
  const offered = JSON.stringify([standing, asked?.t, blocked, invite, kick, ban, unban]);
  const onlyMeant = useMeantPress(offered);
  const lastOffered = useRef(offered);
  useLayoutEffect(() => {
    if (lastOffered.current === offered) return;
    lastOffered.current = offered;
    // The button that had the focus went with what it did.
    if (document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true });
  }, [offered, rootRef]);

  const message = () => {
    const chats = rooms.filter(
      (room) => room.isDirect && room.membership === 'joined' && room.directTargets.includes(userId)
    );
    const [chat] = chats.sort((a, b) => (b.recencyTs ?? 0) - (a.recencyTs ?? 0));
    if (!chat) pickForNewChat(userId);
    onLeave(
      chat
        ? { to: 'room', roomId: chat.roomId }
        : { to: 'path', path: withSearchParam(getHomeNewChatPath(), { userId }) }
    );
  };

  const unblock = () => command('user.unignore', { userIds: [userId] });
  const setRole = async (to: number) => {
    // The levels as the homeserver has them at this moment: those of the
    // room's details have defaults written into them, and what this device has
    // can be behind, or missing.
    const levels = await readToChange(
      homeserverStateReader(command)(roomId, 'm.room.power_levels', '')
    );
    const content = withRole(levels, userId, to, namedCreators(details));
    await command('room.setState', {
      roomId,
      type: 'm.room.power_levels',
      stateKey: '',
      content: content as Parameters<typeof command<'room.setState'>>[1]['content'],
    });
  };
  const chooseRole = (choice: RoleChoice) => {
    const question = askBeforeRole({ own, from: level, to: choice.level, ownPower });
    if (question) setAsked({ t: 'role', choice, resign: question === 'resign' });
    else giving.run(() => setRole(choice.level));
  };

  const choose = (entry: Entry) => {
    const acts: Record<Entry, () => unknown> = {
      copyLink: () => copyToClipboard(getMatrixToUser(userId)),
      serverRooms: () => onLeave({ to: 'path', path: getExploreServerPath(server) }),
      openServer: () => openExternalUrl(`https://${server}`).catch(() => undefined),
      verify: () =>
        doing
          .run(async () =>
            command('verification.requestUser', { userId, canScan: await hasCamera() })
          )
          .then((sent) => sent && onLeave()),
      hideMedia: () => setMediaHidden({ type: 'HIDE', key: mediaKey }),
      showMedia: () => setMediaHidden({ type: 'SHOW', key: mediaKey }),
      blockMentions: () =>
        doing.run(() => command('notifications.setBlockedMention', { userId, blocked: true })),
      allowMentions: () =>
        doing.run(() => command('notifications.setBlockedMention', { userId, blocked: false })),
      block: () => doing.run(() => command('user.ignore', { userIds: [userId] })),
      unblock: () => doing.run(unblock),
      report: () => setAsked({ t: 'report', sent: false }),
      permissions: () => onLeave({ to: 'permissions', roomId }),
      kick: () => setAsked({ t: 'put out', ban: false }),
      ban: () => setAsked({ t: 'put out', ban: true }),
    };
    acts[entry]();
  };

  const question = () => {
    if (!asked) return null;
    if (asked.t === 'report' && asked.sent) {
      return (
        <div className={css.Question}>
          <Text size="T300" role="status">
            Report sent.
          </Text>
          <div className={css.QuestionActs}>
            <Act onClick={answered}>Close</Act>
          </div>
        </div>
      );
    }
    if (asked.t === 'put out') {
      const words = asked.ban ? 'Ban' : 'Kick';
      return (
        <Question
          title={`${words} ${nameInWords(name)} from ${nameInWords(roomName)}?`}
          reason="optional"
          act={words}
          onAnswer={(reason) =>
            command(asked.ban ? 'room.ban' : 'room.kick', { roomId, userId, reason })
          }
          onClose={answered}
        />
      );
    }
    if (asked.t === 'report') {
      return (
        <Question
          title={`Report ${nameInWords(name)}?`}
          reason="required"
          act="Report"
          why={userReportFailure}
          onAnswer={(reason) =>
            command('raw.request', {
              method: 'POST',
              path: `/_matrix/client/v3/users/${encodeURIComponent(userId)}/report`,
              body: { reason: reason ?? '' },
            })
          }
          onClose={(done) => (done ? setAsked({ t: 'report', sent: true }) : answered())}
        />
      );
    }
    const { choice, resign } = asked;
    return (
      <Question
        title={
          resign
            ? `Become ${nameInWords(choice.tag.name)}?`
            : `Give ${nameInWords(name)} the same permissions as you?`
        }
        act={`${resign ? 'Become' : 'Make'} ${choice.tag.name}`}
        tone={resign ? 'Critical' : 'Primary'}
        onAnswer={() => setRole(choice.level)}
        onClose={answered}
      >
        {resign ? 'You cannot undo this yourself.' : 'You cannot change their role after that.'}
      </Question>
    );
  };

  return (
    <div className={css.Card} onClickCapture={onlyMeant}>
      <PicturesAsked asked={shown}>
        <Strip userId={userId} picture={picture} own={own} banner={waits ? undefined : banner}>
          {/* On one's own card in place of what changes a banner nobody sees yet. */}
          {waits && (
            <button type="button" className={`${css.Plate} ${css.BannerPlate}`} onClick={show}>
              <Icon size="50" src={Icons.Photo} />
              <Text as="span" size="B300">
                Show pictures
              </Text>
            </button>
          )}
          {!waits && own && summary && profile && maySetBanner(capabilities) && (
            <BannerPlate own={summary} has={banner !== undefined} />
          )}
          {!own && summary && accounts.length > 1 && <AccountPlate own={summary} held={held} />}
          <MoreMenu
            name={name}
            server={server}
            roomName={roomName}
            groups={menuOf({
              own,
              verifiable: vouch === 'unverified',
              mediaHidden,
              mentionsBlocked,
              blocked,
              standing,
              rights,
            })}
            onChoose={choose}
          />
        </Strip>
        <Who
          userId={userId}
          name={name}
          picture={picture}
          onShow={waits ? show : undefined}
          presence={presence}
          verified={!own && vouch === 'verified'}
          nameId={nameId}
          sameName={
            member?.sameName && (
              <SameName roomId={roomId} userId={userId} sameName={member.sameName} />
            )
          }
        />
      </PicturesAsked>
      {question() ?? (
        <>
          <div className={css.Main}>
            {own ? (
              <Act
                icon={Icons.Pencil}
                className={css.MainButton}
                onClick={() => onLeave({ to: 'ownProfile' })}
              >
                Edit your profile
              </Act>
            ) : (
              <Act tone="Primary" icon={Icons.Message} className={css.MainButton} onClick={message}>
                Message
              </Act>
            )}
          </div>
          {doing.problem && (
            <Text size="T200" className={css.Problem} role="alert">
              {doing.problem}
            </Text>
          )}
          {replaced && <ReplacedNotice busy={doing.busy} onVerify={() => choose('verify')} />}
          {blocked && <BlockedNotice onUnblock={unblock} />}
          {details && known && (
            <Standing
              roomId={roomId}
              roomName={roomName}
              userId={userId}
              member={member}
              standing={standing}
              rights={rights}
              replaced={replaced === true}
            />
          )}
          <div className={css.Lines}>
            {standing === 'here' && (
              <RoleLine
                roomName={roomName}
                tag={tag}
                level={level}
                choices={choices}
                busy={giving.busy}
                problem={giving.problem}
                onChoose={chooseRole}
              />
            )}
            {!own && (
              <MutualRooms
                userId={userId}
                picture={picture}
                onOpen={(id, isSpace) => onLeave({ to: isSpace ? 'space' : 'room', roomId: id })}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
