import React, { ReactNode, useEffect, useState } from 'react';
import classNames from 'classnames';
import { Avatar, Icon, Icons, Text, Tooltip, TooltipProvider } from 'folds';
import { PresenceDot } from '../../components/presence-dot';
import { AvatarViewer } from '../../components/avatar/AvatarViewer';
import { UserAvatar } from '../../components/user-avatar';
import { useNameColor } from '../../hooks/useNameColor';
import { UserPresence } from '../../hooks/useUserPresence';
import { nameInitials } from '../../utils/common';
import { copyToClipboard } from '../../utils/dom';
import { OwnDirection } from '../../styles/Text.css';
import * as css from './card.css';

/** How long "Copied" stands in place of what was copied. */
const COPIED_MS = 1500;

function Address({ userId }: { userId: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className={css.Address}
      title={`Copy user ID: ${userId}`}
      onClick={async () => setCopied(await copyToClipboard(userId))}
    >
      <span aria-live="polite">{copied ? 'Copied' : userId}</span>
    </button>
  );
}

function VerifiedShield() {
  return (
    <TooltipProvider
      position="Top"
      offset={4}
      tooltip={
        <Tooltip>
          <Text size="T200">Verified</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <span ref={triggerRef} role="img" aria-label="Verified" className={css.Shield}>
          <Icon size="100" src={Icons.ShieldUser} filled />
        </span>
      )}
    </TooltipProvider>
  );
}

/** A person's picture, name and address, and whether they are there. */
export function Who({
  userId,
  name,
  picture,
  presence,
  verified,
  nameId,
  sameName,
  onShow,
}: {
  userId: string;
  name: string;
  picture: string | undefined;
  presence: UserPresence | undefined;
  verified: boolean;
  /** Names the card by the name on it. */
  nameId: string;
  /** Who else here has the name. */
  sameName?: ReactNode;
  /** Loads the picture, where it is held back. */
  onShow?: () => void;
}) {
  const [viewed, setViewed] = useState(false);
  const color = useNameColor(undefined, picture);
  const face = (
    <Avatar style={{ width: '100%', height: '100%', borderRadius: 'inherit' }}>
      <UserAvatar
        userId={userId}
        src={picture}
        alt=""
        renderFallback={() => <span className={css.Initial}>{nameInitials(name)}</span>}
      />
    </Avatar>
  );
  return (
    <div className={css.Who}>
      <div className={css.Face}>
        {picture ? (
          <button
            type="button"
            className={css.Picture}
            aria-label={onShow ? 'Show pictures' : `Picture of ${name}, larger`}
            onClick={onShow ?? (() => setViewed(true))}
          >
            {face}
          </button>
        ) : (
          <span className={css.Picture}>{face}</span>
        )}
        {presence && <PresenceDot presence={presence.presence} size="Large" behind="Surface" />}
        <span className={css.UserAvatarContainer} />
        {picture && viewed && (
          <AvatarViewer source={picture} alt={name} requestClose={() => setViewed(false)} />
        )}
      </div>
      <div className={css.Words}>
        <h2 className={css.Name} title={name} style={{ color }}>
          <bdi id={nameId}>{name}</bdi>
          {verified && <VerifiedShield />}
        </h2>
        <Address userId={userId} />
        {sameName}
        {presence?.status && (
          <p dir="auto" className={classNames(css.Status, OwnDirection)}>
            {presence.status}
          </p>
        )}
      </div>
    </div>
  );
}
