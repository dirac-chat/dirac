import { useCallback, useEffect, useRef, useState } from 'react';
import { useCommand } from '../../../../backend/hooks';
import { reasonOf } from '../../../features/explore-rooms/reason';
import { useAlive } from '../../../hooks/useAlive';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { rateLimited } from '../../../utils/rateLimited';
import { Invitation } from './invitations';

/** What an invitation is being answered with, or why that failed. */
export type Answering = { accept?: boolean; decline?: boolean; problem?: string };
export type Answers = ReadonlyMap<string, Answering>;

const NONE: Answers = new Map();

/**
 * Answers invitations. An answered one stays, and cannot be answered twice,
 * until the account's rooms no longer have it.
 */
export const useInviteActs = (invitations: readonly Invitation[]) => {
  const command = useCommand();
  const alive = useAlive();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const [answers, setAnswers] = useState(NONE);
  const latest = useRef(answers);
  useEffect(() => {
    latest.current = answers;
  }, [answers]);

  // One that comes again after it was declined can be answered again.
  const here = new Set(invitations.map(({ roomId }) => roomId));
  if (Array.from(answers.keys()).some((roomId) => !here.has(roomId))) {
    setAnswers(new Map(Array.from(answers).filter(([roomId]) => here.has(roomId))));
  }

  const answer = useCallback((roomIds: readonly string[], answering: Answering) => {
    setAnswers((last) => new Map([...last, ...roomIds.map((id) => [id, answering] as const)]));
  }, []);

  const accept = useCallback(
    async ({ roomId, room }: Invitation) => {
      answer([roomId], { accept: true });
      try {
        await command('room.join', { idOrAlias: roomId, via: [] });
      } catch (error) {
        answer([roomId], { problem: reasonOf(error) });
        return;
      }
      // Whoever went elsewhere meanwhile stays there.
      if (!alive()) return;
      if (room.isSpace) navigateSpace(roomId);
      else navigateRoom(roomId);
    },
    [command, answer, alive, navigateRoom, navigateSpace]
  );

  /** Declines them one after the other; those that failed say why. */
  const decline = useCallback(
    async (some: readonly Invitation[]) => {
      const left = some
        .map(({ roomId }) => roomId)
        .filter((roomId) => {
          const last = latest.current.get(roomId);
          return !last?.accept && !last?.decline;
        });
      answer(left, { decline: true });
      const problems = new Map<string, unknown>();
      await rateLimited(left, async (roomId) => {
        try {
          await command('room.leave', { roomId });
          problems.delete(roomId);
        } catch (error) {
          problems.set(roomId, error);
          throw error;
        }
      });
      problems.forEach((error, roomId) => answer([roomId], { problem: reasonOf(error) }));
    },
    [command, answer]
  );

  return { answers, accept, decline };
};
