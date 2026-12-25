import React, { useCallback, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { atomsOwnerKey } from '../../state/hooks/useBindAtoms';
import { Act } from '../preferences/controls';
import { LeftOver, RepairKind, repair } from './create';
import { leftOversAtom, setLeftOverAtom } from './leftOvers';
import { useCreateIO } from './useCreateIO';
import { Reach } from '../space-rooms/page.css';
import * as css from './create.css';
import { nameInWords } from '../../utils/nameInWords';

/** What is to be done, and why it failed, with the way to try it again. */
function Line({
  words,
  why,
  busy,
  disabled,
  onAgain,
}: {
  words: string;
  why: string;
  busy: boolean;
  disabled: boolean;
  onAgain: () => void;
}) {
  return (
    <div className={css.LeftLine}>
      <Icon src={Icons.Warning} size="100" />
      <div className={css.LeftWords}>
        <Text size="T300">{words}</Text>
        <Text size="T200" priority="300">
          {why}
        </Text>
      </div>
      <Act busy={busy} disabled={disabled} onClick={onAgain}>
        Try again
      </Act>
    </div>
  );
}

/** Says what is still to be done for a room that was made, and does it when asked. */
export function LeftOverNotice({
  left,
  subject = `“${nameInWords(left.name)}”`,
  space,
  className,
}: {
  left: LeftOver;
  /** What the room is called here: its name, where that is not plain. */
  subject?: string;
  /** The name of the space it was made in. */
  space?: string;
  className?: string;
}) {
  const io = useCreateIO();
  const owner = atomsOwnerKey(useAccount(), useSignIn());
  const store = useStore();
  const keep = useSetAtom(setLeftOverAtom);
  const running = useRef(false);
  const [doing, setDoing] = useState<RepairKind>();
  const again = useCallback(
    async (kind: RepairKind) => {
      // One after the other: each writes what the other one reads.
      if (running.current) return;
      running.current = true;
      setDoing(kind);
      const now = store.get(leftOversAtom).find(({ roomId }) => roomId === left.roomId) ?? left;
      const next = await repair(io, now, kind);
      running.current = false;
      setDoing(undefined);
      keep(owner, left.roomId, next);
    },
    [store, io, left, keep, owner]
  );
  const { listing, calls } = left.problems;
  const line = (kind: RepairKind, words: string, why: string) => (
    <Line
      words={words}
      why={why}
      busy={doing === kind}
      disabled={doing !== undefined && doing !== kind}
      onAgain={() => again(kind)}
    />
  );
  return (
    <div className={classNames(css.Left, Reach, className)} role="alert" data-testid="left-over">
      {listing !== undefined &&
        line(
          'listing',
          `${subject} was created but isn’t listed in ${space ?? 'its space'} yet.`,
          listing
        )}
      {calls !== undefined &&
        line('calls', `${subject} was created, but members can’t join calls yet.`, calls)}
    </div>
  );
}

/** Of the rooms made in one of these spaces, those with something left to do. */
export function LeftOversOfSpaces({ spaces }: { spaces: ReadonlyMap<string, string> }) {
  const all = useAtomValue(leftOversAtom).filter(
    ({ parentId }) => parentId !== undefined && spaces.has(parentId)
  );
  if (all.length === 0) return null;
  return (
    <>
      {all.map((left) => (
        <LeftOverNotice
          key={left.roomId}
          left={left}
          space={spaces.get(left.parentId ?? '')}
          className={css.LeftInPage}
        />
      ))}
    </>
  );
}

/** The same for a room of its own, made in no space, in the room itself. */
export function LeftOversOfRoom({ roomId }: { roomId: string }) {
  const left = useAtomValue(leftOversAtom).find(
    (one) => one.roomId === roomId && one.parentId === undefined
  );
  return left ? <LeftOverNotice left={left} subject="The room" className={css.LeftInRoom} /> : null;
}
