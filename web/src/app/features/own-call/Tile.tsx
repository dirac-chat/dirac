import React, { MouseEvent, ReactNode, useEffect, useReducer } from 'react';
import classNames from 'classnames';
import { Avatar, Icon, Icons, Text } from 'folds';
import type { Member } from '../../../backend/protocol.gen';
import type { Person } from '../../plugins/own-call/engine';
import { UserAvatar } from '../../components/user-avatar';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberName } from '../../hooks/useMembers';
import { millisecondsToMinutesAndSeconds } from '../../utils/common';
import { CallMenu } from '../call/CallMenu';
import { flipCameraIcon } from './icons';
import type { Rect } from './layout';
import { PersonMenu } from './PersonMenu';
import * as css from './ownCall.css';

const nobody = () => <Icon className={css.Nobody} src={Icons.User} filled />;

/** All of a tile but this. */
const around = ({ left, top, width, height }: Rect) => {
  const [right, bottom] = [left + width, top + height];
  return `path(evenodd, "M0 0H9999V9999H0ZM${left} ${top}H${right}V${bottom}H${left}Z")`;
};

/** How long a hand has been up, counted on while it is. */
function WaitTime({ since }: { since: number }) {
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text as="span" size="T200" style={{ color: 'inherit' }}>
      {millisecondsToMinutesAndSeconds(Math.max(0, Date.now() - since))}
    </Text>
  );
}

type TileProps = {
  person: Person;
  member: Member | undefined;
  at: Rect;
  /** Their screen, and not they themselves. */
  share?: boolean;
  /** They are not in the call yet. */
  called?: boolean;
  /** Their device rings. */
  rung?: boolean;
  /** One's own in the corner of a call of two. */
  small?: boolean;
  /** Where the picture of the small tile over this one is, which is under the page too. */
  open?: Rect;
  /** Their picture is there, under the page. */
  live: boolean;
  reaction?: string;
  waitTimes: boolean;
  onFlip: () => void;
  onHear: (heard: boolean, volume: number) => void;
};

/** Somebody in the call, or the screen they share. */
export function Tile(props: TileProps) {
  const { person, member, at, share, called, rung, small, open, live, reaction, waitTimes } = props;
  const { onFlip, onHear } = props;
  const { userId, own, hand } = person;
  const name = memberName(member, userId);
  const mediaUrl = useMediaUrl();
  const muted = person.microphone === false;
  const flips = own && person.camera && !share;
  const said = [
    name,
    rung && 'ringing',
    !share && muted && 'microphone off',
    !share && hand !== undefined && 'hand raised',
    share && 'sharing screen',
  ].filter(Boolean);

  const press = (open?: (evt: MouseEvent<HTMLElement>) => void, expanded?: boolean) =>
    open ? (
      <button
        type="button"
        className={css.Press}
        aria-label={said.join(', ')}
        aria-expanded={expanded}
        onClick={open}
      />
    ) : (
      <span className={css.Press} role="img" aria-label={said.join(', ')} />
    );

  let label: ReactNode = null;
  if (!small) {
    label = (
      <div aria-hidden className={classNames(css.Name, flips && css.NameBeside)}>
        {share && <Icon size="50" src={Icons.ScreenShare} />}
        {!share && muted && <Icon size="50" src={Icons.MicMute} filled />}
        <Text as="span" size="T200" truncate style={{ color: 'inherit' }}>
          {name}
        </Text>
      </div>
    );
  }
  return (
    <div
      data-call-tile={share ? `share:${person.id}` : person.id}
      className={classNames(css.Tile, small && css.Small, !share && person.speaks && css.Speaks)}
      style={at}
    >
      {!live && <div className={css.Covered} style={{ clipPath: open && around(open) }} />}
      {!live && !share && (
        <div className={css.Middle} aria-hidden>
          <Avatar radii="400" className={css.Face}>
            <UserAvatar
              userId={userId}
              src={mediaUrl(member?.avatarUrl, 256)}
              alt={name}
              renderFallback={nobody}
            />
          </Avatar>
          {rung && (
            <Text as="span" size="T300">
              Ringing…
            </Text>
          )}
        </div>
      )}
      {label}
      {own || share || called ? (
        press()
      ) : (
        <CallMenu align="Center" button={(open, onOpen) => press(onOpen, open)}>
          {() => <PersonMenu person={person} name={name} onHear={onHear} />}
        </CallMenu>
      )}
      {!share && hand !== undefined && (
        <div aria-hidden className={css.Hand}>
          <span className={css.Emoji}>✋</span>
          {waitTimes && <WaitTime since={hand} />}
        </div>
      )}
      {!share && reaction && (
        <div aria-hidden className={css.Reaction}>
          {reaction}
        </div>
      )}
      {flips && (
        <button type="button" className={css.Flip} aria-label="Flip Camera" onClick={onFlip}>
          <Icon size="200" src={flipCameraIcon} />
        </button>
      )}
    </div>
  );
}
