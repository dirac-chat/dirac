import React, { ReactNode, useEffect, useState } from 'react';
import classNames from 'classnames';
import {
  Icon,
  IconButton,
  Icons,
  ProgressBar,
  Text,
  Tooltip,
  TooltipProvider,
  config,
} from 'folds';
import { useAtom } from 'jotai';
import { useAccount, useSignIn } from '../../../../backend/hooks';
import type { EventItem, UserRef } from '../../../../backend/protocol.gen';
import { Announced } from '../../../components/Announced';
import { ACT, MeantPresses } from '../../../hooks/useMeantPress';
import { senderNameOf, useMember } from '../../../hooks/useMembers';
import { useTimeZone } from '../../../state/preferences';
import { droppedHereAtom, droppedText } from '../../../utils/droppedSends';
import { nameInWords } from '../../../utils/nameInWords';
import { useHeld } from '../../replaced-identity';
import {
  FailedState,
  QUIET_FOR_MS,
  UnsentState,
  failedState,
  failedText,
  sendingText,
  unsentState,
} from './sendStatus';
import { InTimeline, isUploading, useSendActs } from './useSendActs';
import * as css from './styles.css';

type ActProps = {
  onClick: () => void;
  busy?: boolean;
  /** It does something for good at once: see `useMeantPress`. */
  acts?: boolean;
  children: string;
};
function Act({ onClick, busy, acts, children }: ActProps) {
  return (
    <button
      type="button"
      className={css.MessageFailedToSendAction}
      aria-disabled={busy || undefined}
      onClick={() => !busy && onClick()}
      {...(acts ? ACT : undefined)}
    >
      <Text as="span" size="T200">
        {children}
      </Text>
    </button>
  );
}

function Warned({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <span className={css.WithIcon} style={wide ? { gap: config.space.S200 } : undefined}>
      <Icon className={css.IconInLine} size="50" src={Icons.Warning} />
      <Text as="span" size="T200">
        {children}
      </Text>
    </span>
  );
}

/**
 * Whether a message has been on its way for so long that it says why. It
 * changes by itself, though nothing else draws the row again.
 */
const useLate = (since: number | undefined): boolean => {
  // A clock that was set back would have it wait for ever: then it counts from here.
  const [begun, setBegun] = useState(() => ({ since, at: Date.now() }));
  if (begun.since !== since) setBegun({ since, at: Date.now() });
  const end = since === undefined ? Infinity : Math.min(since, begun.at) + QUIET_FOR_MS;
  const [over, setOver] = useState<number>();
  useEffect(() => {
    if (end === Infinity) return undefined;
    const timer = window.setTimeout(setOver, Math.max(0, end - Date.now()), end);
    return () => window.clearTimeout(timer);
  }, [end]);
  return over === end || Date.now() >= end;
};

type SendingProps = {
  state: UnsentState;
  uploading: boolean;
  /** It said something before. */
  shown: boolean;
  onShown: () => void;
  onCancel: () => void;
};
function Sending({ state, uploading, shown, onShown, onCancel }: SendingProps) {
  const late = useLate(state.since);
  const zone = useTimeZone();
  const text = sendingText(state, { late, shown, uploading, zone });
  useEffect(() => {
    if (text) onShown();
  }, [text, onShown]);
  if (!text) return null;
  return (
    <div className={css.Told} style={{ columnGap: config.space.S400 }} data-send-state="sending">
      <Text as="span" size="T200">
        {text}
      </Text>
      {late && !uploading && (
        <span className={css.Acts}>
          <Act onClick={onCancel}>Cancel</Act>
        </span>
      )}
    </div>
  );
}

type FailedProps = {
  roomId: string;
  item: EventItem;
  state: FailedState;
  onRetry: () => void;
  onCancel: () => void;
};
function Failed({ roomId, item, state, onRetry, onCancel }: FailedProps) {
  const held = useHeld(roomId, state.reason);
  // An edit that failed leaves its message, and so does the end of a poll.
  const edit = !!item.eventId;
  const remove = edit || item.body.t === 'pollEnd' ? 'cancel' : 'delete';
  return (
    <div className={classNames(css.Told, css.Critical)} data-send-state="failed">
      <Warned>{held ? held.text : failedText(state.reason, remove, edit)}</Warned>
      <span className={css.Acts}>
        {/* They come where others were, and go where the messages around them push them. */}
        <MeantPresses comes offered={held ? held.userIds : [item.id]}>
          {held ? (
            <Act acts onClick={held.sendAnyway} busy={held.busy}>
              Send Anyway
            </Act>
          ) : (
            <Act onClick={onRetry}>Retry</Act>
          )}
          <Act acts={remove === 'delete'} onClick={onCancel} busy={held?.busy}>
            {remove === 'delete' ? 'Delete' : 'Cancel'}
          </Act>
        </MeantPresses>
      </span>
      {held?.problem && (
        <Text as="span" size="T200" role="alert">
          {held.problem}
        </Text>
      )}
    </div>
  );
}

/**
 * How a message of the user's own is on its way, or why it was not sent. It
 * stands there for each of them, so that a failure is said as it happens;
 * one that is older than the row is not said again.
 */
export function MessageSendStatus(place: InTimeline) {
  const { roomId, item } = place;
  const { retry, cancel } = useSendActs(place);
  const unsent = unsentState(item);
  const failed = failedState(item);

  const [old, setOld] = useState(!!failed);
  if (old && !failed) setOld(false);
  /** What was said once stays until the message is sent, so that nothing flickers between two tries. */
  const [shown, setShown] = useState(!!failed);
  const [say] = useState(() => () => setShown(true));
  if (shown && !unsent && !failed) setShown(false);
  if (!shown && failed) setShown(true);

  return (
    <>
      {unsent && (
        <Sending
          state={unsent}
          uploading={isUploading(item)}
          shown={shown}
          onShown={say}
          onCancel={cancel}
        />
      )}
      <Announced role={old ? undefined : 'status'}>
        {failed && (
          <Failed roomId={roomId} item={item} state={failed} onRetry={retry} onCancel={cancel} />
        )}
      </Announced>
    </>
  );
}

/** How far the file of a message has come, and what stops it. */
export function MessageUploading(place: InTimeline) {
  const { item } = place;
  const { cancel } = useSendActs(place);
  const state = unsentState(item);
  const { current = 0, total = 0 } = (state?.t === 'pending' && state.progress) || {};
  const done = total > 0 && current >= total;
  let text = total > 0 ? `Uploading ${Math.floor((current / total) * 100)}%` : 'Waiting to upload';
  if (done) text = 'Sending';
  return (
    <div className={css.Upload} data-upload-state={done ? 'sending' : 'uploading'}>
      <Text as="span" size="T200" priority="300">
        {text}
      </Text>
      <div className={css.UploadBar}>
        <ProgressBar
          style={{ flexGrow: 1 }}
          variant="Secondary"
          size="300"
          min={0}
          max={Math.max(total, 1)}
          value={current}
        />
        <TooltipProvider
          position="Top"
          tooltip={
            <Tooltip>
              <Text>Cancel upload</Text>
            </Tooltip>
          }
        >
          {(ref) => (
            <IconButton
              ref={ref}
              variant="SurfaceVariant"
              fill="None"
              size="300"
              radii="Pill"
              aria-label="Cancel upload"
              onClick={cancel}
            >
              <Icon size="200" src={Icons.Cross} />
            </IconButton>
          )}
        </TooltipProvider>
      </div>
    </div>
  );
}

/** What this sign-in did to an event and could not be sent, until it is dismissed. */
export function MessageDroppedSends({ eventId }: { eventId: string | undefined }) {
  const account = useAccount();
  const owner = useSignIn() ?? account;
  const [all, setAll] = useAtom(droppedHereAtom);
  const here = eventId
    ? all.filter((send) => send.eventId === eventId && send.signIn === owner)
    : [];
  // The same is said once, however often it happened, and put away as one.
  const said = new Map<string, typeof here>();
  here.forEach((send) => {
    const text = droppedText(send, true);
    said.set(text, [...(said.get(text) ?? []), send]);
  });
  return (
    <Announced>
      {Array.from(said, ([text, sends]) => (
        <div key={text} className={classNames(css.Told, css.Critical)} data-dropped-sends>
          <Warned wide>{text}</Warned>
          <span className={css.Acts}>
            <Act onClick={() => setAll((now) => now.filter((one) => !sends.includes(one)))}>
              Dismiss
            </Act>
          </span>
        </div>
      ))}
    </Announced>
  );
}

/** Who let the user read a message by an invitation: what it says rests on them. */
export function KeysSharedBy({ roomId, by }: { roomId: string; by: UserRef }) {
  const member = useMember(roomId, by.userId);
  const name = senderNameOf(member, by, by.userId);
  const doubt = `${by.userId} shared the keys to this message when they invited you. Its authenticity can't be verified.`;
  return (
    <div
      className={css.KeysFrom}
      role="note"
      title={doubt}
      aria-label={`Keys shared by ${nameInWords(name)}. ${doubt}`}
    >
      <Icon className={css.IconInLine} size="50" src={Icons.ShieldUser} />
      <Text as="span" size="T200" priority="300" truncate>
        Keys shared by <bdi>{name}</bdi>
      </Text>
    </div>
  );
}
