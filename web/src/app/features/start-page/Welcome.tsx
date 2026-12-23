import React, { useLayoutEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { Icon, IconSrc, Icons, Text } from 'folds';
import { useNavigate } from 'react-router-dom';
import { useAccount } from '../../../backend/hooks';
import { DiracMark } from '../../components/dirac-mark';
import {
  getExplorePath,
  getHomeInvitesPath,
  getHomeNewChatPath,
  getHomeRoomPath,
} from '../../pages/pathUtils';
import { useOpenCreateBox } from '../../state/createBox';
import { allInvitesAtom } from '../../state/room-list/inviteList';
import { waysToBeginAtom } from '../../state/waysToBegin';
import { WinterLogo } from '../../styles/christmas.css';
import { useCopyUserLink } from '../new-chat/useCopyUserLink';
import { useOpenSettings } from '../preferences/useSettingsPlace';
import { useJoinAddressPrompt } from '../room-nav';
import * as css from './start.css';

function Way({
  icon,
  title,
  note,
  leads = true,
  onClick,
}: {
  icon: IconSrc;
  title: string;
  note?: string;
  /** Whether it leads to another page. */
  leads?: boolean;
  onClick: () => void;
}) {
  return (
    <li className={css.Line}>
      <button type="button" className={css.Way} onClick={onClick}>
        <Icon src={icon} size="300" className={css.WayIcon} />
        <span className={css.LineWords}>
          <Text as="span" className={css.WayName} aria-live={leads ? undefined : 'polite'}>
            {title}
          </Text>
          {note && (
            <Text as="span" size="T300" priority="300" truncate>
              {note}
            </Text>
          )}
        </span>
        {leads && <Icon src={Icons.ChevronRight} size="100" />}
      </button>
    </li>
  );
}

/** The ways to begin, for an account that is in no room. */
export function Welcome() {
  const own = useAccount();
  const navigate = useNavigate();
  const invites = useAtomValue(allInvitesAtom).length;
  const [join, joinPrompt] = useJoinAddressPrompt(getHomeRoomPath);
  const create = useOpenCreateBox();
  const openSettings = useOpenSettings();
  const [copied, copy] = useCopyUserLink();

  const tell = useSetAtom(waysToBeginAtom);
  // Before the paint: the list beside it never shows the same ways as well.
  useLayoutEffect(() => {
    tell(true);
    return () => tell(false);
  }, [tell]);

  return (
    <>
      <div className={css.Welcome}>
        <span className={WinterLogo}>
          <DiracMark size={56} label="Dirac" />
        </span>
        <Text as="h2" size="H3" className={css.WelcomeWords}>
          Welcome to Dirac
        </Text>
      </div>
      <ul className={css.List}>
        {invites > 0 && (
          <Way
            icon={Icons.Mail}
            title={`${invites} ${invites === 1 ? 'invitation' : 'invitations'}`}
            onClick={() => navigate(getHomeInvitesPath())}
          />
        )}
        <Way
          icon={Icons.Mention}
          title="Direct message"
          onClick={() => navigate(getHomeNewChatPath())}
        />
        <Way
          icon={Icons.Explore}
          title="Explore Rooms"
          onClick={() => navigate(getExplorePath())}
        />
        <Way icon={Icons.Plus} title="Create a room" onClick={() => create({ kind: 'room' })} />
        <Way icon={Icons.Link} title="Join with an address" onClick={join} />
        <Way
          icon={Icons.User}
          title="Set your name and picture"
          onClick={() => openSettings({ page: 'account' })}
        />
        <Way
          icon={copied ? Icons.Check : Icons.Send}
          title={copied ? 'Copied' : 'Copy user link'}
          note={own}
          leads={false}
          onClick={copy}
        />
      </ul>
      {joinPrompt}
    </>
  );
}
