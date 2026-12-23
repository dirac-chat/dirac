import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { useAlive } from '../../hooks/useAlive';
import { atomsOwnerKey } from '../../state/hooks/useBindAtoms';
import { createProblem, createRoom } from './create';
import type { Draft } from './draft';
import { leftOversAtom, setLeftOverAtom } from './leftOvers';
import { useCreateIO } from './useCreateIO';

/**
 * Makes the room of the box. `onDone` hears of it once nothing is left to do
 * and, outside a space, once the room is in the list, where it can be opened;
 * `asked` says that the user wants to see it, with things left to do.
 * Closing the box stops nothing: what is left then is kept for later.
 */
export const useCreating = (
  spaceId: string | undefined,
  onDone: (roomId: string, asked: boolean) => void
) => {
  const io = useCreateIO();
  const account = useAccount();
  const signIn = useSignIn();
  const owner = atomsOwnerKey(account, signIn);
  const keep = useSetAtom(setLeftOverAtom);
  const alive = useAlive();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [made, setMade] = useState<string>();
  const left = useAtomValue(leftOversAtom).find(({ roomId }) => roomId === made);
  const running = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;

  const create = useCallback(
    async (draft: Draft, version: string, picture?: () => Promise<string>) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      setProblem(undefined);
      try {
        const result = await createRoom({ ...io, picture }, draft, { version, spaceId });
        if (result.left) keep(owner, result.roomId, result.left);
        if (alive()) setMade(result.roomId);
      } catch (error) {
        running.current = false;
        if (!alive()) return;
        setProblem(createProblem(error));
        setBusy(false);
      }
    },
    [io, spaceId, keep, owner, alive]
  );

  const finish = useCallback(
    async (roomId: string, asked: boolean) => {
      setBusy(true);
      if (!spaceId || asked) await io.arrived(roomId);
      if (alive()) done.current(roomId, asked);
    },
    [spaceId, io, alive]
  );

  const waits = left !== undefined;
  useEffect(() => {
    if (!made) return;
    if (waits) setBusy(false);
    else finish(made, false);
  }, [made, waits, finish]);
  const open = useCallback((roomId: string) => finish(roomId, true), [finish]);

  const clear = useCallback(() => setProblem(undefined), []);
  return { busy, problem, clear, made, left, create, open };
};
