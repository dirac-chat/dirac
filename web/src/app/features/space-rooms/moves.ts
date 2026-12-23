import type { SpaceGroup } from './spaceTree';
import { Move, OrderChange, arranged, isInPlace, isShown, orderedGroups } from './arrange';

/*
 * The moves made while the rooms are arranged. Each shows at once and is
 * written after the ones before it; one that fails is taken back.
 */

/** Writes one move, whose orders are worked out right before. */
export type WriteMove = (move: Move, changes: OrderChange[]) => Promise<void>;

type Made = {
  move: Move;
  /** What was, or is being, written; absent while it waits. */
  changes?: OrderChange[];
  done?: boolean;
};

export type MovesView = {
  /** Moves not saved yet. */
  saving: boolean;
  /** Why the last move failed, until the next one. */
  problem?: string;
};

/** How long a saved move shows by itself when the rooms do not come to say it. */
const TRUSTED_MS = 30_000;

export const createMoves = ({
  write,
  may,
  changed,
  later = (run, ms) => {
    setTimeout(run, ms);
  },
}: {
  write: WriteMove;
  may: (spaceId: string) => boolean;
  /** Called whenever what `shown` or `view` answer is different. */
  changed: () => void;
  later?: (run: () => void, ms: number) => void;
}) => {
  let groups: readonly SpaceGroup[] = [];
  let made: Made[] = [];
  let running = false;
  let problem: string | undefined;
  let idle: Array<(clean: boolean) => void> = [];

  /** The rooms as the backend has them, with these moves on top. */
  const after = (moves: readonly Made[]): readonly SpaceGroup[] =>
    moves.reduce<readonly SpaceGroup[]>((now, { move, changes }) => {
      const next = isInPlace(now, move) ? now : arranged(now, move, may)?.groups ?? now;
      return changes ? orderedGroups(next, changes) : next;
    }, groups);

  const settle = () => {
    if (made.some(({ done }) => !done)) return;
    const waiting = idle;
    idle = [];
    waiting.forEach((done) => done(problem === undefined));
  };

  const run = async () => {
    if (running) return;
    const next = made.find(({ done }) => !done);
    if (!next) {
      settle();
      return;
    }
    running = true;
    const before = after(made.filter(({ done }) => done));
    const plan = isInPlace(before, next.move) ? undefined : arranged(before, next.move, may);
    try {
      if (plan) {
        next.changes = plan.changes;
        await write(next.move, plan.changes);
      }
      next.done = true;
      if (!plan) made = made.filter((one) => one !== next);
      else {
        later(() => {
          if (!made.includes(next)) return;
          made = made.filter((one) => one !== next);
          changed();
        }, TRUSTED_MS);
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      // Those that wait were made from what is not so: they go with it.
      made = made.filter(({ done }) => done);
    }
    running = false;
    changed();
    await run();
  };

  return {
    /** Takes what the backend has now; a move it shows already is over. */
    see(now: readonly SpaceGroup[]) {
      groups = now;
      // What was written before it is in there too, though a later move may
      // have changed it again.
      const shown = made.map(
        ({ move, changes, done }) => !!done && isShown(now, move, changes ?? [])
      );
      made = made.slice(shown.lastIndexOf(true) + 1);
    },
    shown: (): readonly SpaceGroup[] => after(made),
    view: (): MovesView => ({ saving: made.some(({ done }) => !done), problem }),
    /** Makes a move; `false` when it leads nowhere. */
    add(move: Move): boolean {
      const now = after(made);
      if (isInPlace(now, move) || !arranged(now, move, may)) return false;
      problem = undefined;
      // Two steps in a row of one room are one move, as long as the first
      // has not been started.
      const last = made[made.length - 1];
      const joins =
        last && !last.done && !last.changes && last.move.roomId === move.roomId
          ? last.move.group === move.group && last.move.to === move.from
          : false;
      made = joins
        ? [...made.slice(0, -1), { move: { ...move, from: last.move.from } }]
        : [...made, { move }];
      changed();
      run();
      return true;
    },
    /** Settles once every move is saved: to whether the last ones all were. */
    whenSaved: (): Promise<boolean> =>
      new Promise((resolve) => {
        if (made.every(({ done }) => done)) resolve(true);
        else idle.push(resolve);
      }),
  };
};
export type Moves = ReturnType<typeof createMoves>;
