import React, { useLayoutEffect, useRef, useState } from 'react';
import { Avatar, Badge, Button, Dialog, Icon, Icons, Spinner, Text } from 'folds';
import { Announced } from '../../components/Announced';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { RoomAvatar } from '../../components/room-avatar';
import { RoomTopicViewer } from '../../components/room-topic-viewer';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { millify } from '../../plugins/millify';
import { nameInitials } from '../../utils/common';
import { DIALOG_START } from '../../utils/dialogFocus';
import { onEnterOrSpace } from '../../utils/keyboard';
import * as css from './joinPage.css';

const OUTSIDE = {
  clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
  allowOutsideClick: drawerAwareAllowOutsideClick,
};

/** Three lines of the topic, which open all of it. */
function CardTopic({ name, topic }: { name: string; topic: string }) {
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const close = () => setOpen(false);
  return (
    <>
      <Text
        size="T200"
        priority="400"
        dir="auto"
        className={css.Topic}
        tabIndex={0}
        onClick={show}
        onKeyDown={onEnterOrSpace(show)}
      >
        {topic}
      </Text>
      <DrawerOrModal
        open={open}
        desktopContent
        scope="room-topic"
        label={name}
        requestClose={close}
        focusTrapOptions={OUTSIDE}
      >
        <RoomTopicViewer name={name} topic={topic} requestClose={close} />
      </DrawerOrModal>
    </>
  );
}

/** Why the room could not be joined, in the homeserver's words. */
function JoinError({ reason, onClose }: { reason: string; onClose: () => void }) {
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="room-card-error"
      label="Join Error"
      requestClose={onClose}
      focusTrapOptions={OUTSIDE}
    >
      <Dialog
        className={css.ErrorBox}
        variant="Surface"
        role="dialog"
        aria-modal
        aria-label="Join Error"
      >
        <Text>Join Error</Text>
        <Text size="T300" priority="400" className={css.Reason}>
          {reason || 'Failed to join. Unknown Error.'}
        </Text>
        <Button {...DIALOG_START} type="button" variant="Secondary" fill="Soft" onClick={onClose}>
          <Text size="B400">Cancel</Text>
        </Button>
      </Dialog>
    </DrawerOrModal>
  );
}

/** Where the account stands with the room. */
export type Joining =
  | { step: 'out' }
  | { step: 'joining' }
  | { step: 'refused'; reason: string }
  | { step: 'in' };

const LOOKS = {
  out: { words: 'Join', variant: 'Secondary', fill: 'Solid' },
  joining: { words: 'Joining', variant: 'Secondary', fill: 'Solid' },
  refused: { words: 'Retry', variant: 'Critical', fill: 'Solid' },
  in: { words: 'View', variant: 'Secondary', fill: 'Soft' },
} as const;

/**
 * The way into the room. It is one button all along, so that it keeps the
 * focus whatever becomes of joining.
 */
function Acts({
  joining,
  onJoin,
  onView,
}: {
  joining: Joining;
  onJoin: () => void;
  onView: () => void;
}) {
  const [reasonOpen, setReasonOpen] = useState(false);
  const mainRef = useRef<HTMLButtonElement>(null);
  const reasonRef = useRef<HTMLButtonElement>(null);
  const { step } = joining;
  const busy = step === 'joining';
  const { words, variant, fill } = LOOKS[step];

  // "View Error" goes with the refusal, and hands the focus on as it does.
  const refused = step === 'refused';
  useLayoutEffect(() => {
    if (!refused) return undefined;
    const button = reasonRef.current;
    const main = mainRef.current;
    let focused = false;
    const note = () => {
      focused = document.activeElement === button;
    };
    document.addEventListener('focusin', note);
    note();
    return () => {
      document.removeEventListener('focusin', note);
      setReasonOpen(false);
      if (focused && document.activeElement === document.body) main?.focus();
    };
  }, [refused]);

  const press = () => {
    if (step === 'in') onView();
    else if (!busy) onJoin();
  };
  return (
    <div className={css.Acts}>
      <Button
        ref={mainRef}
        type="button"
        size="300"
        variant={variant}
        fill={fill}
        aria-disabled={busy || undefined}
        before={busy ? <Spinner size="50" variant="Secondary" fill="Solid" /> : undefined}
        onClick={press}
      >
        <Text size="B300">{words}</Text>
      </Button>
      <Announced>
        {refused && (
          <Button
            ref={reasonRef}
            type="button"
            size="300"
            variant="Critical"
            fill="Soft"
            outlined
            onClick={() => setReasonOpen(true)}
          >
            <Text size="B300">View Error</Text>
          </Button>
        )}
      </Announced>
      {refused && reasonOpen && (
        <JoinError reason={joining.reason} onClose={() => setReasonOpen(false)} />
      )}
    </div>
  );
}

type JoinCardProps = {
  roomIdOrAlias: string;
  name: string;
  topic: string;
  avatarMxc: string | undefined;
  memberCount: number | undefined;
  isSpace: boolean;
  joining: Joining;
  onJoin: () => void;
  onView: () => void;
};

/** What is known of a room, and the way into it. All of its words are the room's own. */
export function JoinCard({
  roomIdOrAlias,
  name,
  topic,
  avatarMxc,
  memberCount,
  isSpace,
  joining,
  onJoin,
  onView,
}: JoinCardProps) {
  const mediaUrl = useMediaUrl();
  const members = memberCount === 1 ? 'Member' : 'Members';
  return (
    <div className={css.Card} data-testid="room-card">
      <div className={css.Top}>
        <Avatar size="500">
          <RoomAvatar
            roomId={roomIdOrAlias}
            src={mediaUrl(avatarMxc, 96)}
            alt={name}
            renderFallback={() => <Text size="H3">{nameInitials(name)}</Text>}
          />
        </Avatar>
        {isSpace && (
          <Badge variant="Secondary" fill="Soft" radii="300" outlined>
            <Text size="L400">Space</Text>
          </Badge>
        )}
      </div>
      <div className={css.Words}>
        <Text as="h6" size="H6" dir="auto" truncate>
          {name}
        </Text>
        <CardTopic name={name} topic={topic} />
      </div>
      {memberCount !== undefined && (
        <Text size="T200" className={css.Members}>
          <Icon size="50" src={Icons.User} />
          {`${millify(memberCount)} ${members}`}
        </Text>
      )}
      <Acts joining={joining} onJoin={onJoin} onView={onView} />
    </div>
  );
}
