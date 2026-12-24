import type { Level, Levels } from '../preferences/store';
import { LEVELS, RoomKind, levelName, usualLevels } from '../preferences/levels';
import { TEXTS } from './texts';

/** What of a room decides what a choice does there. */
export type RoomTraits = { isDirect: boolean; encrypted: boolean };

/** One thing to choose: a level, or none for what the account has set. */
export type NotifyOption = {
  level?: Level;
  name: string;
  /** What it stands for now, where its name does not say it. */
  now?: string;
  does: string;
};

const textsOf = ({ isDirect }: RoomTraits) => TEXTS[isDirect ? 'direct' : 'room'];

/** The names of some levels: "Sound", "Sound or Silent", "Sound, Silent or Nothing". */
const either = (levels: Level[]): string => {
  const names = levels.map(levelName);
  const last = names.pop() ?? '';
  return names.length > 0 ? `${names.join(', ')} or ${last}` : last;
};

/**
 * The choices for a kind of message in a room, and what each does. `atRoom`
 * says whether @room notifies there: where it does not, its level is nothing
 * the room goes by.
 */
export const optionsIn = (
  kind: RoomKind,
  levels: Levels,
  room: RoomTraits,
  atRoom: boolean
): NotifyOption[] => {
  const texts = textsOf(room)[kind];
  return [
    { name: 'Usual', now: either(usualLevels(kind, levels, room, atRoom)), does: texts.usual },
    ...LEVELS.map(({ level, name }) => ({ level, name, does: texts[level] })),
  ];
};

/** What the two switches do. */
export const switchesIn = (room: RoomTraits, hereOnly: boolean) => {
  const { mute, atRoom } = textsOf(room);
  return { mute: hereOnly ? mute.here : mute.synced, atRoom };
};
